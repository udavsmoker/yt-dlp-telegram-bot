const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const lineStickerService = require('../services/line-sticker.service');
const { downloadLimiter } = require('../middleware/rate-limit.middleware');
const {
  escapeHtml,
  extractUrl,
  isLineEmojiUrl,
  isLineStickerUrl
} = require('../utils/helpers');
const logger = require('../utils/logger');

const importsInProgress = new Set();
const TELEGRAM_API_TIMEOUT_MS = 45_000;

function createStickerSetName(packageId, botUsername, prefix = 'line') {
  const username = botUsername.replace(/^@/, '').toLowerCase();
  const suffix = `_by_${username}`;
  const randomPart = `_${crypto.randomBytes(3).toString('hex')}`;
  const prefixLimit = 64 - suffix.length - randomPart.length;
  const packPrefix = `${prefix}${packageId}`.slice(0, prefixLimit);
  return `${packPrefix}${randomPart}${suffix}`;
}

async function callTelegramApi(ctx, method, payload, timeoutMs = TELEGRAM_API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await ctx.telegram.callApi(method, payload, { signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        `Telegram API request ${method} timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`,
        { cause: error }
      );
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function uploadStickerFile(ctx, userId, stickerPath, stickerNumber) {
  const file = await fs.readFile(stickerPath);
  const formData = new FormData();
  formData.append('user_id', String(userId));
  formData.append('sticker_format', 'static');
  formData.append('sticker', new Blob([file], { type: 'image/png' }), path.basename(stickerPath));

  const telegramOptions = ctx.telegram.options;
  const apiUrl = new URL(
    `./${telegramOptions.apiMode}${ctx.telegram.token}${telegramOptions.testEnv ? '/test' : ''}/uploadStickerFile`,
    telegramOptions.apiRoot
  );
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TELEGRAM_API_TIMEOUT_MS);

  try {
    const response = await fetch(apiUrl, {
      method: 'POST',
      body: formData,
      signal: controller.signal
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      const error = new Error(result.description || `Telegram API returned HTTP ${response.status}.`);
      error.description = result.description;
      throw error;
    }
    return result.result;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(
        `Telegram API request to upload sticker ${stickerNumber} timed out after ${Math.ceil(TELEGRAM_API_TIMEOUT_MS / 1000)} seconds.`,
        { cause: error }
      );
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function updateStatus(ctx, statusMessage, text) {
  await callTelegramApi(ctx, 'editMessageText', {
    chat_id: ctx.chat.id,
    message_id: statusMessage.message_id,
    inline_message_id: null,
    text,
    parse_mode: 'HTML'
  }, 15_000);
}

async function importStickerPack(ctx, userId, statusMessage, url, importAs = 'sticker') {
  let pack;
  let createdSetName = null;
  let addedCount = 0;
  const isEmojiPack = isLineEmojiUrl(url);
  const isCustomEmoji = importAs === 'custom_emoji';

  try {
    const onProgress = async (completed, total) => {
      if (completed === total || completed % 10 === 0) {
        await updateStatus(
          ctx,
          statusMessage,
          `🛠 Preparing LINE ${isEmojiPack ? 'emoji' : 'stickers'}: ${completed}/${total}`
        );
      }
    };
    pack = isEmojiPack
      ? await lineStickerService.downloadEmojiAndConvert(url, {
        outputSize: isCustomEmoji ? 100 : 512,
        onProgress
      })
      : await lineStickerService.downloadAndConvert(url, onProgress);

    const botInfo = ctx.botInfo || await ctx.telegram.getMe();
    const stickerSetName = createStickerSetName(
      pack.packageId,
      botInfo.username,
      isEmojiPack ? 'lineemoji' : 'line'
    );
    const stickers = [];

    for (const [index, stickerPath] of pack.stickerPaths.entries()) {
      if (index % 10 === 0) {
        const contentName = isEmojiPack ? 'emoji' : 'sticker';
        logger.info(`Uploading LINE ${contentName} pack ${pack.packageId}: ${index + 1}/${pack.stickerPaths.length}`);
        await updateStatus(
          ctx,
          statusMessage,
          `📤 Uploading LINE ${isEmojiPack ? 'emoji' : 'stickers'} to Telegram: ${index + 1}/${pack.stickerPaths.length}`
        );
      }

      const uploadedSticker = await uploadStickerFile(ctx, userId, stickerPath, index + 1);
      if (!uploadedSticker?.file_id) {
        throw new Error(`Telegram did not return a file ID for sticker ${index + 1}.`);
      }
      stickers.push({
        sticker: uploadedSticker.file_id,
        format: 'static',
        emoji_list: ['🙂']
      });
    }

    await updateStatus(ctx, statusMessage, '🧩 Creating your Telegram sticker set...');
    await callTelegramApi(ctx, 'createNewStickerSet', {
      user_id: userId,
      name: stickerSetName,
      title: pack.title,
      stickers: stickers.slice(0, 50),
      sticker_type: isCustomEmoji ? 'custom_emoji' : 'regular'
    });
    createdSetName = stickerSetName;
    addedCount = Math.min(stickers.length, 50);

    for (const sticker of stickers.slice(50)) {
      await callTelegramApi(ctx, 'addStickerToSet', {
        user_id: userId,
        name: stickerSetName,
        ...sticker
      });
      addedCount++;
    }

    const stickerUrl = `https://t.me/addstickers/${stickerSetName}`;
    const setType = isCustomEmoji ? 'custom emoji' : 'sticker';
    await updateStatus(
      ctx,
      statusMessage,
      `✅ Imported <b>${escapeHtml(pack.title)}</b> (${addedCount} ${setType}s).\n${stickerUrl}`
    );
    logger.info(`Imported LINE ${isEmojiPack ? 'emoji' : 'sticker'} pack ${pack.packageId} for user ${userId} as ${isCustomEmoji ? 'custom emoji' : 'stickers'}: ${addedCount} items`);
  } catch (error) {
    logger.error(`LINE ${isEmojiPack ? 'emoji' : 'sticker'} import failed for user ${userId}:`, error);
    const partialMessage = createdSetName
      ? ` The partially imported set is available at https://t.me/addstickers/${createdSetName} (${addedCount}/${pack?.stickerPaths.length || 0} stickers).`
      : '';
    const reason = escapeHtml(error.description || error.message || 'Unknown error');
    try {
      await updateStatus(ctx, statusMessage, `❌ Could not import LINE ${isEmojiPack ? 'emoji' : 'stickers'}: ${reason}.${partialMessage}`);
    } catch (statusError) {
      logger.error(`Failed to report LINE sticker import failure for user ${userId}:`, statusError);
    }
  } finally {
    if (pack?.cleanup) await pack.cleanup();
  }
}

function startStickerImport(ctx, userId, statusMessage, url, importAs) {
  const userKey = String(userId);
  void importStickerPack(ctx, userId, statusMessage, url, importAs)
    .catch(error => {
      logger.error(`Unexpected LINE sticker import failure for user ${userId}:`, error);
    })
    .finally(() => importsInProgress.delete(userKey));
}

async function handleLineStickerImport(ctx, options = {}) {
  const messageText = ctx.message?.text || ctx.message?.caption || '';
  const url = options.url || extractUrl(messageText);
  const isEmojiPack = url && isLineEmojiUrl(url);
  if (!url || (!isLineStickerUrl(url) && !isEmojiPack)) {
    return ctx.reply('Send a LINE sticker or emoji product URL, or use /importline <url>.');
  }

  const userId = ctx.from?.id;
  if (!userId) {
    return ctx.reply('A Telegram user must send the LINE link to create a sticker set.');
  }

  const userKey = String(userId);
  if (importsInProgress.has(userKey)) {
    return ctx.reply('⏳ A LINE sticker import is already in progress. Please wait for it to finish.');
  }

  const rateLimit = downloadLimiter.check(userKey);
  if (rateLimit.limited) {
    return ctx.reply('⏱ Please wait a moment before importing another sticker pack.');
  }

  if (isEmojiPack) {
    const packageId = lineStickerService.extractEmojiPackageId(url);
    return ctx.reply(
      'Choose how to import this LINE emoji pack. Telegram custom emoji can only be used by Premium users; sticker packs work for everyone.',
      {
        reply_markup: {
          inline_keyboard: [[
            {
              text: '🧩 As sticker pack',
              callback_data: `lineemoji:sticker:${packageId}:${userKey}`
            },
            {
              text: '✨ As custom emoji (Premium)',
              callback_data: `lineemoji:custom:${packageId}:${userKey}`
            }
          ]]
        }
      }
    );
  }

  importsInProgress.add(userKey);
  try {
    const statusMessage = await ctx.reply('⏳ Fetching LINE sticker pack...');
    startStickerImport(ctx, userId, statusMessage, url, 'sticker');
  } catch (error) {
    importsInProgress.delete(userKey);
    throw error;
  }
}

async function handleLineEmojiImportChoice(ctx) {
  const match = ctx.callbackQuery?.data?.match(/^lineemoji:(sticker|custom):([a-f0-9]{24}):(\d{1,20})$/i);
  if (!match) {
    return ctx.answerCbQuery('This import option is invalid or has expired.', { show_alert: true });
  }

  const [, choice, packageId, ownerId] = match;
  if (String(ctx.from?.id) !== ownerId) {
    return ctx.answerCbQuery('Only the person who sent the LINE link can choose the import type.', {
      show_alert: true
    });
  }

  const userKey = String(ctx.from.id);
  if (importsInProgress.has(userKey)) {
    return ctx.answerCbQuery('A sticker import is already in progress.', { show_alert: true });
  }

  const statusMessage = ctx.callbackQuery.message;
  if (!statusMessage || !ctx.chat) {
    return ctx.answerCbQuery('This import option has expired.', { show_alert: true });
  }

  importsInProgress.add(userKey);
  const importAs = choice === 'custom' ? 'custom_emoji' : 'sticker';
  const url = `https://store.line.me/emojishop/product/${packageId}/en`;
  try {
    await ctx.answerCbQuery(choice === 'custom' ? 'Creating custom emoji...' : 'Creating sticker pack...');
    await updateStatus(ctx, statusMessage, '⏳ Fetching LINE emoji pack...');
    startStickerImport(ctx, ctx.from.id, statusMessage, url, importAs);
  } catch (error) {
    importsInProgress.delete(userKey);
    throw error;
  }
}

handleLineStickerImport.handleEmojiImportChoice = handleLineEmojiImportChoice;

module.exports = handleLineStickerImport;
