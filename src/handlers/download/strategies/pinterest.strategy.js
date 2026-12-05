const BaseStrategy = require('./base.strategy');
const videoService = require('../../../services/video.service');
const queueService = require('../../../services/queue.service');
const logger = require('../../../utils/logger');
const { isPinterestUrl, renderProgressBar } = require('../../../utils/helpers');
const { getSenderInfo, buildCaption, sendMediaToTelegram, cleanupMessages } = require('../common/telegram-sender');
const { tryServeFromCache, cacheSentMedia } = require('../common/cache-helper');

class PinterestStrategy extends BaseStrategy {
  constructor() {
    super('Pinterest');
  }

  canHandle(url) {
    return isPinterestUrl(url);
  }

  /**
   * Main entry point for Pinterest download processing.
   * @param {object} ctx - Telegraf context
   * @param {object} options - { url, userInfo, originalMessageId, statusMessage }
   */
  async handle(ctx, options) {
    const { url, userInfo, originalMessageId } = options;
    const statusMessage = options.statusMessage || await ctx.reply('⏳ Processing your request...');

    let filePath = null;
    let thumbnailPath = null;
    const filesToCleanup = [];

    try {
      if (await tryServeFromCache(ctx, url, statusMessage.message_id, originalMessageId, userInfo)) {
        return;
      }

      await queueService.enqueue(async ({ signal }) => {
        const progressReporter = queueService.createProgressReporter(ctx, statusMessage.message_id);
        const onProgress = ({ percent, speed, eta }) => {
          progressReporter.update(renderProgressBar(percent, speed, eta));
        };

        try {
          logger.info('Detected Pinterest URL, extracting via Pinterest service');

          await ctx.telegram.editMessageText(
            ctx.chat.id,
            statusMessage.message_id,
            null,
            '⬇️ Downloading from Pinterest...'
          );

          let result;
          let cacheTargetUrl = url;

          try {
            result = await videoService.downloadPinterestPost(url, { signal }, onProgress);
            progressReporter.stop();

            if (result?.resolvedUrl && result.resolvedUrl !== url) {
              cacheTargetUrl = result.resolvedUrl;
              // Check cache for resolved canonical URL (e.g. pin.it -> pinterest.com/pin/...)
              if (await tryServeFromCache(ctx, cacheTargetUrl, statusMessage.message_id, originalMessageId, userInfo)) {
                if (result.filePath) filesToCleanup.push(result.filePath);
                if (result.thumbnailPath) filesToCleanup.push(result.thumbnailPath);
                if (result.imagePaths) filesToCleanup.push(...result.imagePaths);
                if (Array.isArray(result.media)) {
                  for (const m of result.media) {
                    if (m.path) filesToCleanup.push(m.path);
                    if (m.thumbnailPath) filesToCleanup.push(m.thumbnailPath);
                  }
                }
                return;
              }
            }

            if (result?.shouldFallback) {
              throw new Error('Pinterest service requested yt-dlp fallback');
            }
          } catch (apiError) {
            if (signal?.aborted || apiError.message === 'DOWNLOAD_CANCELLED') {
              throw new Error('DOWNLOAD_CANCELLED');
            }

            logger.info(`Pinterest service failed/fallback requested, trying yt-dlp: ${apiError.message}`);
            await this.cleanupFiles(filesToCleanup);
            filesToCleanup.length = 0;
            filePath = null;
            thumbnailPath = null;

            await ctx.telegram.editMessageText(
              ctx.chat.id,
              statusMessage.message_id,
              null,
              '⬇️ Trying fallback download method...'
            );

            const targetUrl = result?.fallbackUrl || result?.resolvedUrl || url;
            result = await videoService.download(targetUrl, { signal }, onProgress);
            progressReporter.stop();
          }

          if (result.type === 'video' || result.filePath) {
            filePath = result.filePath;
            thumbnailPath = result.thumbnailPath;
            if (filePath) filesToCleanup.push(filePath);
            if (thumbnailPath) filesToCleanup.push(thumbnailPath);

            await ctx.telegram.editMessageText(
              ctx.chat.id,
              statusMessage.message_id,
              null,
              '📤 Uploading to Telegram...'
            );

            const sender = getSenderInfo(ctx);
            const caption = buildCaption(sender, cacheTargetUrl, result.info);

            const sent = await sendMediaToTelegram(
              ctx,
              [{ type: 'video', path: filePath, thumbnailPath: thumbnailPath || undefined }],
              caption,
              { width: result.width, height: result.height, duration: result.duration }
            );
            cacheSentMedia(url, sent, result.info, result);
            if (cacheTargetUrl !== url) {
              cacheSentMedia(cacheTargetUrl, sent, result.info, result);
            }

            await cleanupMessages(ctx, statusMessage.message_id, originalMessageId);
            logger.info(`Pinterest video sent successfully to ${userInfo}`);
            return;
          }

          if (result.type === 'slideshow' || result.type === 'image') {
            if (result.imagePaths) filesToCleanup.push(...result.imagePaths);
            const mediaItems = [];

            if (Array.isArray(result.media) && result.media.length > 0) {
              for (const m of result.media) {
                mediaItems.push({ type: m.type, path: m.path, thumbnailPath: m.thumbnailPath });
                if (m.path) filesToCleanup.push(m.path);
                if (m.thumbnailPath) filesToCleanup.push(m.thumbnailPath);
              }
            } else if (Array.isArray(result.imagePaths)) {
              for (const p of result.imagePaths) {
                mediaItems.push({ type: 'photo', path: p });
              }
            }

            logger.info(`Pinterest media ready: ${mediaItems.length} item(s)`);

            await ctx.telegram.editMessageText(
              ctx.chat.id,
              statusMessage.message_id,
              null,
              mediaItems.length > 1 ? '📤 Uploading album to Telegram...' : '📤 Uploading photo to Telegram...'
            );

            const sender = getSenderInfo(ctx);
            const caption = buildCaption(sender, cacheTargetUrl, result.info || {});
            const sent = await sendMediaToTelegram(ctx, mediaItems, caption);
            cacheSentMedia(url, sent, result.info, result);
            if (cacheTargetUrl !== url) {
              cacheSentMedia(cacheTargetUrl, sent, result.info, result);
            }

            await cleanupMessages(ctx, statusMessage.message_id, originalMessageId);
            logger.info(`Pinterest media sent successfully to ${userInfo}`);
            return;
          }
        } finally {
          progressReporter.stop();
        }
      }, { ctx, statusMessageId: statusMessage.message_id });
    } catch (error) {
      await this.sendErrorMessage(ctx, statusMessage.message_id, error, userInfo, false);
    } finally {
      await this.cleanupFiles(filesToCleanup);
    }
  }
}

module.exports = PinterestStrategy;
