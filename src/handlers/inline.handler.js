const axios = require('axios');
const inlineService = require('../services/inline.service');
const spotifyAudioService = require('../services/spotify-audio.service');
const spotifyService = require('../services/spotify.service');
const soundcloudService = require('../services/soundcloud.service');
const videoService = require('../services/video.service');
const cacheService = require('../services/cache.service');
const config = require('../config');
const logger = require('../utils/logger');
const { getFileForTelegram, getAudioFileForTelegram, cleanupFile, sanitizePhotoForTelegram, escapeHtml, getUserInfo, formatCount } = require('../utils/helpers');

/**
 * Handle incoming Telegram inline queries (@bot <query>).
 * @param {object} ctx - Telegraf context
 */
async function handleInlineQuery(ctx) {
  const query = ctx.inlineQuery?.query || '';
  const botUsername = ctx.botInfo?.username || 'bot';

  try {
    const results = await inlineService.handleQuery(query, botUsername);
    const isRandomAnimalResult = results.some(result => (
      result.id.startsWith('woof_') || result.id.startsWith('meow_')
    ));

    await ctx.answerInlineQuery(results, {
      cache_time: isRandomAnimalResult ? 0 : 60,
      is_personal: isRandomAnimalResult
    });
  } catch (err) {
    logger.error(`Inline query failed for "${query}": ${err.message}`);
    try {
      await ctx.answerInlineQuery([], { cache_time: 10 });
    } catch {}
  }
}

// Concurrency tracking to prevent overlapping downloads for the same inline message
const activeInlineDownloads = new Set();

/**
 * Resolve ordered candidate chat IDs for uploading staging media files.
 * Priority:
 * 1. Dedicated media dump channel/group (MEDIA_DUMP_CHAT_ID)
 * 2. Bot admin user ID (ADMIN_USER_ID) - guaranteed to have an active chat
 * 3. Calling user ID (ctx.from.id)
 * @param {object} ctx
 * @returns {Array<number|string>}
 */
function getStagingChatTargets(ctx) {
  const targets = [];
  if (config.mediaDumpChatId) targets.push(config.mediaDumpChatId);
  if (config.adminUserId && !targets.includes(config.adminUserId)) targets.push(config.adminUserId);
  if (ctx.from?.id && !targets.includes(ctx.from.id)) targets.push(ctx.from.id);
  return targets;
}

/**
 * Upload audio file to staging target to obtain file_id.
 * Tries targets in order until one succeeds.
 * @param {object} ctx
 * @param {string} audioPath
 * @param {object} opts
 * @returns {Promise<{ fileId: string, chatId: number|string, messageId: number }|null>}
 */
async function uploadAudioStaging(ctx, audioPath, opts) {
  const targets = getStagingChatTargets(ctx);
  for (const chatId of targets) {
    try {
      const sent = await ctx.telegram.sendAudio(
        chatId,
        getAudioFileForTelegram(audioPath, opts?.performer, opts?.title),
        {
        ...opts,
        disable_notification: true
        }
      );
      if (sent?.audio?.file_id) {
        return { fileId: sent.audio.file_id, chatId, messageId: sent.message_id };
      }
    } catch (err) {
      logger.warn(`Staging audio upload failed for chat ${chatId}: ${err.message}`);
    }
  }
  return null;
}

/**
 * Upload video file to staging target to obtain file_id.
 * Tries targets in order until one succeeds.
 * @param {object} ctx
 * @param {string} videoPath
 * @param {object} opts
 * @returns {Promise<{ fileId: string, chatId: number|string, messageId: number }|null>}
 */
async function uploadVideoStaging(ctx, videoPath, opts) {
  const targets = getStagingChatTargets(ctx);
  for (const chatId of targets) {
    try {
      const sent = await ctx.telegram.sendVideo(chatId, getFileForTelegram(videoPath), {
        ...opts,
        supports_streaming: true,
        disable_notification: true
      });
      if (sent?.video?.file_id) {
        return { fileId: sent.video.file_id, chatId, messageId: sent.message_id };
      }
    } catch (err) {
      logger.warn(`Staging video upload failed for chat ${chatId}: ${err.message}`);
    }
  }
  return null;
}

/**
 * Upload photo file to staging target to obtain file_id.
 * Tries targets in order until one succeeds.
 * @param {object} ctx
 * @param {string} photoPath
 * @returns {Promise<{ fileId: string, chatId: number|string, messageId: number }|null>}
 */
async function uploadPhotoStaging(ctx, photoPath) {
  try { await sanitizePhotoForTelegram(photoPath); } catch {}
  const targets = getStagingChatTargets(ctx);
  for (const chatId of targets) {
    try {
      const sent = await ctx.telegram.sendPhoto(chatId, getFileForTelegram(photoPath), {
        disable_notification: true
      });
      const photos = sent?.photo;
      if (Array.isArray(photos) && photos.length > 0) {
        return { fileId: photos[photos.length - 1].file_id, chatId, messageId: sent.message_id };
      }
    } catch (err) {
      logger.warn(`Staging photo upload failed for chat ${chatId}: ${err.message}`);
    }
  }
  return null;
}

/**
 * Background worker to download, tag, and deliver an inline music track directly to chat.
 * Replaces the temporary "Downloading..." article message with full audio player.
 * @param {object} ctx
 * @param {string} resultId
 * @param {string} inlineMessageId
 * @param {string} botUsername
 */
async function processInlineMusicDownload(ctx, resultId, inlineMessageId, botUsername) {
  if (inlineMessageId) {
    if (activeInlineDownloads.has(inlineMessageId)) {
      logger.info(`Inline music download already in progress for message: ${inlineMessageId}`);
      return;
    }
    activeInlineDownloads.add(inlineMessageId);
  }

  let track = inlineService.getPendingTrack(resultId);

  // If track not found in memory (e.g. server restart), resolve metadata on-demand
  if (!track) {
    if (resultId.startsWith('spot_')) {
      const spotId = resultId.replace('spot_', '');
      try {
        const spotifyMeta = await spotifyService.getTrack(spotId);
        if (spotifyMeta) {
          track = {
            id: `spot_${spotId}`,
            spotifyId: spotId,
            title: spotifyMeta.title,
            artist: spotifyMeta.artist,
            album: spotifyMeta.album || spotifyMeta.title,
            coverUrl: spotifyMeta.coverUrl,
            durationMs: spotifyMeta.durationMs || 0
          };
        }
      } catch (err) {
        logger.warn(`Could not resolve Spotify fallback track: ${err.message}`);
      }
    } else if (resultId.startsWith('song_')) {
      const youtubeId = resultId.replace('song_', '');
      let title = 'Track';
      let artist = 'Music';
      let coverUrl = `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`;
      try {
        const oembedUrl = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${youtubeId}&format=json`;
        const res = await axios.get(oembedUrl, { timeout: 2500 });
        if (res.data?.title) {
          title = res.data.title;
          artist = res.data.author_name || 'Music';
          if (title.includes(' - ')) {
            const parts = title.split(' - ');
            artist = parts[0].trim();
            title = parts.slice(1).join(' - ').replace(/\s*\(Official.*?\)/i, '').replace(/\s*\[Official.*?\]/i, '').trim();
          }
        }
        if (res.data?.thumbnail_url) coverUrl = res.data.thumbnail_url;
      } catch (err) {
        logger.warn(`Could not resolve YouTube oEmbed fallback track: ${err.message}`);
      }

      track = {
        id: `yt_${youtubeId}`,
        youtubeId,
        title,
        artist,
        album: title,
        coverUrl,
        durationMs: 0
      };
    }
  }

  if (!track) {
    logger.warn(`No metadata found for inline music download: ${resultId}`);
    return;
  }

  logger.info(`Starting automatic inline music download for "${track.title}" by "${track.artist}"`);
  let result = null;

  try {
    if (inlineMessageId) {
      await ctx.telegram.editMessageReplyMarkup(undefined, undefined, inlineMessageId, {
        inline_keyboard: [
          [
            { text: '⏳ Downloading 320k MP3...', callback_data: 'inline_wait:busy' }
          ]
        ]
      }).catch(() => {});
    }

    result = await spotifyAudioService.downloadAndTagTrack(track);

    // Obtain Telegram file_id to edit the inline message
    const staging = await uploadAudioStaging(ctx, result.audioPath, {
      title: result.title,
      performer: result.artist,
      duration: result.duration,
      ...(result.thumbnailPath ? { thumbnail: getFileForTelegram(result.thumbnailPath) } : {})
    });

    if (staging?.fileId) {
      // Replace the inline placeholder message with native Telegram audio player (clean, no duplicate caption)
      await ctx.telegram.editMessageMedia(
        undefined, undefined, inlineMessageId,
        {
          type: 'audio',
          media: staging.fileId
        }
      );

      // Clean up temporary staging message so it does not clutter user PM or temp chat
      await ctx.telegram.deleteMessage(staging.chatId, staging.messageId).catch(() => {});

      // Cache file_id in SQLite for instant future responses
      const targetUrl = track.spotifyId
        ? `https://open.spotify.com/track/${track.spotifyId}`
        : `https://www.youtube.com/watch?v=${track.youtubeId || track.id}`;

      cacheService.set(targetUrl, {
        fileId: staging.fileId,
        fileType: 'audio',
        title: result.title,
        author: result.artist,
        duration: String(result.duration || 0),
        fileSize: result.fileSize
      });

      logger.info(`Successfully delivered inline audio "${result.title}" to message ${inlineMessageId}`);
    } else {
      logger.warn(`Could not obtain file_id for inline audio "${result.title}"`);
    }
  } catch (err) {
    logger.error(`Failed to process inline track download for "${track.title}": ${err.message}`);
    try {
      await ctx.telegram.editMessageText(
        undefined, undefined, inlineMessageId,
        `❌ <b>Download Failed:</b> ${escapeHtml(err.message)}`,
        { parse_mode: 'HTML' }
      );
    } catch {}
  } finally {
    if (inlineMessageId) activeInlineDownloads.delete(inlineMessageId);
    if (result?.audioPath) await cleanupFile(result.audioPath);
    if (result?.thumbnailPath) await cleanupFile(result.thumbnailPath);
  }
}

/**
 * Background worker to download and deliver an inline SoundCloud track to chat.
 * Replaces the temporary placeholder message with native audio player.
 * @param {object} ctx
 * @param {string} resultId
 * @param {string} inlineMessageId
 * @param {string} botUsername
 */
async function processInlineSoundCloudDownload(ctx, resultId, inlineMessageId, botUsername) {
  if (inlineMessageId) {
    if (activeInlineDownloads.has(inlineMessageId)) return;
    activeInlineDownloads.add(inlineMessageId);
  }

  const track = inlineService.getPendingTrack(resultId);
  if (!track) {
    logger.warn(`No metadata found for inline SoundCloud download: ${resultId}`);
    if (inlineMessageId) activeInlineDownloads.delete(inlineMessageId);
    return;
  }

  logger.info(`Starting automatic inline SoundCloud download for "${track.title}" by "${track.artist}"`);
  let result = null;

  try {
    if (inlineMessageId) {
      await ctx.telegram.editMessageReplyMarkup(undefined, undefined, inlineMessageId, {
        inline_keyboard: [
          [
            { text: '⏳ Downloading 320k MP3...', callback_data: 'inline_wait:busy' }
          ]
        ]
      }).catch(() => {});
    }

    result = await soundcloudService.downloadAndTagTrack(track);

    const staging = await uploadAudioStaging(ctx, result.audioPath, {
      title: result.title,
      performer: result.artist,
      duration: result.duration,
      ...(result.thumbnailPath ? { thumbnail: getFileForTelegram(result.thumbnailPath) } : {})
    });

    if (staging?.fileId) {
      await ctx.telegram.editMessageMedia(
        undefined, undefined, inlineMessageId,
        {
          type: 'audio',
          media: staging.fileId
        }
      );

      await ctx.telegram.deleteMessage(staging.chatId, staging.messageId).catch(() => {});

      if (track.url) {
        cacheService.set(track.url, {
          fileId: staging.fileId,
          fileType: 'audio',
          title: result.title,
          author: result.artist,
          duration: String(result.duration || 0),
          fileSize: result.fileSize
        });
      }

      logger.info(`Successfully delivered inline SoundCloud audio "${result.title}" to message ${inlineMessageId}`);
    } else {
      logger.warn(`Could not obtain file_id for inline SoundCloud audio "${result.title}"`);
    }
  } catch (err) {
    logger.error(`Failed to process inline SoundCloud download for "${track.title}": ${err.message}`);
    try {
      await ctx.telegram.editMessageText(
        undefined, undefined, inlineMessageId,
        `❌ <b>Download Failed:</b> ${escapeHtml(err.message)}`,
        { parse_mode: 'HTML' }
      );
    } catch {}
  } finally {
    if (inlineMessageId) activeInlineDownloads.delete(inlineMessageId);
    if (result?.cleanup) await result.cleanup();
  }
}

/**
 * Background worker to download and deliver an inline video (Instagram, YouTube, generic) to chat.
 * Replaces the temporary "Downloading..." article message with native video player.
 * @param {object} ctx
 * @param {string} resultId
 * @param {string} inlineMessageId
 * @param {string} botUsername
 */
async function processInlineVideoDownload(ctx, resultId, inlineMessageId, botUsername) {
  if (inlineMessageId) {
    if (activeInlineDownloads.has(inlineMessageId)) {
      logger.info(`Inline video download already in progress for message: ${inlineMessageId}`);
      return;
    }
    activeInlineDownloads.add(inlineMessageId);
  }

  const shortToken = resultId.replace(/^(?:ig|yt|gen)_/, '');
  const url = inlineService.getShortLink(shortToken);

  if (!url) {
    logger.warn(`No URL found for inline video token: ${shortToken}`);
    if (inlineMessageId) activeInlineDownloads.delete(inlineMessageId);
    return;
  }

  logger.info(`Starting automatic inline video download for ${url} (resultId: ${resultId})`);
  let result = null;

  try {
    if (inlineMessageId) {
      await ctx.telegram.editMessageReplyMarkup(undefined, undefined, inlineMessageId, {
        inline_keyboard: [
          [
            { text: '⏳ Downloading video...', callback_data: 'inline_wait:busy' }
          ]
        ]
      }).catch(() => {});
    }

    result = await videoService.download(url);

    const staging = await uploadVideoStaging(ctx, result.filePath, {
      ...(result.thumbnailPath ? { thumbnail: getFileForTelegram(result.thumbnailPath) } : {}),
      ...(result.width ? { width: result.width } : {}),
      ...(result.height ? { height: result.height } : {}),
      ...(Number.isFinite(result.duration) && result.duration > 0
        ? { duration: Math.floor(result.duration) }
        : {})
    });

    if (staging?.fileId && inlineMessageId) {
      const rawAuthor = result.info?.author || result.info?.uploader || result.info?.creator || result.info?.channel || '';
      let cleanAuthor = rawAuthor.trim();
      const handleMatch = cleanAuthor.match(/@([a-zA-Z0-9_]+)/);
      if (handleMatch) {
        cleanAuthor = handleMatch[1];
      } else {
        cleanAuthor = cleanAuthor.replace(/^@/, '').trim();
      }
      const caption = cleanAuthor && cleanAuthor !== 'Unknown'
        ? (cleanAuthor.includes(' ') ? `👤 <b>${escapeHtml(cleanAuthor)}</b>` : `👤 <b>@${escapeHtml(cleanAuthor)}</b>`)
        : undefined;

      // Inline buttons like SavX: like count, comment count, and link to video
      const buttons = [];
      const likes = result.info?.like_count;
      const comments = result.info?.comment_count;
      if (likes !== undefined && likes !== null && likes > 0) {
        const row = [{ text: `❤️ ${formatCount(likes)}`, url }];
        if (comments !== undefined && comments !== null && comments > 0) {
          row.push({ text: `💬 ${formatCount(comments)}`, url });
        }
        row.push({ text: '↗️', url });
        buttons.push(row);
      } else {
        buttons.push([{ text: '↗️', url }]);
      }

      await ctx.telegram.editMessageMedia(
        undefined, undefined, inlineMessageId,
        {
          type: 'video',
          media: staging.fileId,
          ...(caption ? { caption, parse_mode: 'HTML' } : {})
        },
        {
          reply_markup: {
            inline_keyboard: buttons
          }
        }
      );

      // Clean up temporary staging message so it does not clutter user PM or temp chat
      await ctx.telegram.deleteMessage(staging.chatId, staging.messageId).catch(() => {});

      cacheService.set(url, {
        fileId: staging.fileId,
        fileType: 'video',
        title: result.info?.title,
        author: result.info?.author || result.info?.uploader,
        duration: String(Number.isFinite(result.duration) ? Math.floor(result.duration) : 0),
        fileSize: result.fileSize,
        platform: result.info?.platform,
        width: result.width,
        height: result.height
      });

      logger.info(`Successfully delivered inline video to message ${inlineMessageId}`);
    }
  } catch (err) {
    logger.error(`Failed to process inline video download for ${url}: ${err.message}`);
    if (inlineMessageId) {
      await ctx.telegram.editMessageText(
        undefined, undefined, inlineMessageId,
        `❌ <b>Download Failed:</b> ${escapeHtml(err.message)}`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }
  } finally {
    if (inlineMessageId) activeInlineDownloads.delete(inlineMessageId);
    if (result?.filePath) await cleanupFile(result.filePath);
    if (result?.thumbnailPath) await cleanupFile(result.thumbnailPath);
  }
}

/**
 * Background worker to download and deliver an inline Pinterest pin (video or photo) to chat.
 * @param {object} ctx
 * @param {string} resultId
 * @param {string} inlineMessageId
 */
async function processInlinePinterestDownload(ctx, resultId, inlineMessageId) {
  if (inlineMessageId) {
    if (activeInlineDownloads.has(inlineMessageId)) {
      logger.info(`Inline Pinterest download already in progress for message: ${inlineMessageId}`);
      return;
    }
    activeInlineDownloads.add(inlineMessageId);
  }

  const shortToken = resultId.replace(/^pin_/, '');
  const url = inlineService.getShortLink(shortToken);

  if (!url) {
    logger.warn(`No URL found for inline Pinterest token: ${shortToken}`);
    if (inlineMessageId) activeInlineDownloads.delete(inlineMessageId);
    return;
  }

  logger.info(`Starting automatic inline Pinterest download for ${url} (resultId: ${resultId})`);
  let result = null;
  const filesToCleanup = [];

  try {
    if (inlineMessageId) {
      await ctx.telegram.editMessageReplyMarkup(undefined, undefined, inlineMessageId, {
        inline_keyboard: [
          [
            { text: '⏳ Downloading Pinterest media...', callback_data: 'inline_wait:busy' }
          ]
        ]
      }).catch(() => {});
    }

    try {
      result = await videoService.downloadPinterestPost(url);
    } catch (error) {
      logger.warn(`Pinterest inline service failed, trying yt-dlp fallback: ${error.message}`);
      result = await videoService.download(url);
    }
    if (result?.shouldFallback) {
      result = await videoService.download(result.fallbackUrl || result.resolvedUrl || url);
    }

    const targetUrl = result.resolvedUrl || url;
    const rawAuthor = result.info?.author || '';
    const cleanAuthor = rawAuthor.replace(/^@/, '').trim();
    const caption = cleanAuthor && cleanAuthor !== 'Unknown' && cleanAuthor !== 'Pinterest User'
      ? `👤 <b>${escapeHtml(cleanAuthor)}</b>`
      : undefined;

    const buttons = [[{ text: '↗️', url: targetUrl }]];

    if (result.filePath) {
      filesToCleanup.push(result.filePath);
      if (result.thumbnailPath) filesToCleanup.push(result.thumbnailPath);

      const staging = await uploadVideoStaging(ctx, result.filePath, {
        ...(result.thumbnailPath ? { thumbnail: getFileForTelegram(result.thumbnailPath) } : {}),
        ...(result.width ? { width: result.width } : {}),
        ...(result.height ? { height: result.height } : {}),
        ...(result.duration ? { duration: result.duration } : {})
      });

      if (staging?.fileId && inlineMessageId) {
        await ctx.telegram.editMessageMedia(
          undefined, undefined, inlineMessageId,
          {
            type: 'video',
            media: staging.fileId,
            ...(caption ? { caption, parse_mode: 'HTML' } : {})
          },
          { reply_markup: { inline_keyboard: buttons } }
        );
        await ctx.telegram.deleteMessage(staging.chatId, staging.messageId).catch(() => {});

        cacheService.set(targetUrl, {
          fileId: staging.fileId,
          fileType: 'video',
          platform: 'Pinterest',
          title: result.info?.title,
          author: result.info?.author,
          duration: String(result.duration || 0),
          fileSize: result.fileSize,
          width: result.width,
          height: result.height
        });
      }
    } else {
      if (result.imagePaths) filesToCleanup.push(...result.imagePaths);
      if (Array.isArray(result.media)) {
        for (const m of result.media) {
          if (m.path) filesToCleanup.push(m.path);
          if (m.thumbnailPath) filesToCleanup.push(m.thumbnailPath);
        }
      }

      const mediaCount = result.media?.length || result.imagePaths?.length || 0;
      if (result.type === 'slideshow' && mediaCount > 1) {
        if (inlineMessageId) {
          await ctx.telegram.editMessageText(
            undefined, undefined, inlineMessageId,
            `This Pinterest pin contains multiple items. Send the <a href="${escapeHtml(url)}">pin link</a> directly to the bot to download the full album.`,
            { parse_mode: 'HTML', reply_markup: { inline_keyboard: [] } }
          );
        }
        return;
      }

      const firstPhoto = result.imagePaths?.[0] || result.media?.find(m => m.type === 'photo')?.path;
      const firstVideo = result.media?.find(m => m.type === 'video');

      if (firstVideo) {
        const staging = await uploadVideoStaging(ctx, firstVideo.path, {
          ...(firstVideo.thumbnailPath ? { thumbnail: getFileForTelegram(firstVideo.thumbnailPath) } : {}),
          ...(firstVideo.width ? { width: firstVideo.width } : {}),
          ...(firstVideo.height ? { height: firstVideo.height } : {}),
          ...(firstVideo.duration ? { duration: firstVideo.duration } : {})
        });
        if (staging?.fileId && inlineMessageId) {
          await ctx.telegram.editMessageMedia(
            undefined, undefined, inlineMessageId,
            {
              type: 'video',
              media: staging.fileId,
              ...(caption ? { caption, parse_mode: 'HTML' } : {})
            },
            { reply_markup: { inline_keyboard: buttons } }
          );
          await ctx.telegram.deleteMessage(staging.chatId, staging.messageId).catch(() => {});
        }
      } else if (firstPhoto) {
        const staging = await uploadPhotoStaging(ctx, firstPhoto);
        if (staging?.fileId && inlineMessageId) {
          await ctx.telegram.editMessageMedia(
            undefined, undefined, inlineMessageId,
            {
              type: 'photo',
              media: staging.fileId,
              ...(caption ? { caption, parse_mode: 'HTML' } : {})
            },
            { reply_markup: { inline_keyboard: buttons } }
          );
          await ctx.telegram.deleteMessage(staging.chatId, staging.messageId).catch(() => {});

          if ((result.imagePaths?.length || 0) === 1 && (!result.media || result.media.length === 1)) {
            cacheService.set(targetUrl, {
              fileId: staging.fileId,
              fileType: 'photo',
              platform: 'Pinterest',
              title: result.info?.title,
              author: result.info?.author,
              fileSize: result.fileSize
            });
          }
        }
      }
    }

    logger.info(`Successfully delivered inline Pinterest media to message ${inlineMessageId}`);
  } catch (err) {
    logger.error(`Failed to process inline Pinterest download for ${url}: ${err.message}`);
    if (inlineMessageId) {
      await ctx.telegram.editMessageText(
        undefined, undefined, inlineMessageId,
        `❌ <b>Download Failed:</b> ${escapeHtml(err.message)}`,
        { parse_mode: 'HTML' }
      ).catch(() => {});
    }
  } finally {
    if (inlineMessageId) activeInlineDownloads.delete(inlineMessageId);
    for (const f of filesToCleanup) {
      await cleanupFile(f);
    }
  }
}

/**
 * Handle chosen inline result event.
 * Automatically initiates media synthesis and delivers media directly to the chat.
 * @param {object} ctx
 */
async function handleChosenInlineResult(ctx) {
  const chosen = ctx.chosenInlineResult;
  if (!chosen) return;

  const resultId = chosen.result_id;
  const inlineMessageId = chosen.inline_message_id;
  const userInfo = getUserInfo(ctx);
  const botUsername = ctx.botInfo?.username || 'bot';

  logger.info(`Chosen inline result "${resultId}" by ${userInfo} (inlineMessageId: ${inlineMessageId || 'none'})`);

  if (!inlineMessageId) return;

  // Music tracks: automatically download and replace placeholder with audio
  if (resultId.startsWith('song_') || resultId.startsWith('spot_')) {
    processInlineMusicDownload(ctx, resultId, inlineMessageId, botUsername).catch(err => {
      logger.error(`Unhandled error in inline music processing: ${err.message}`);
    });
    return;
  }

  // SoundCloud tracks
  if (resultId.startsWith('sc_')) {
    processInlineSoundCloudDownload(ctx, resultId, inlineMessageId, botUsername).catch(err => {
      logger.error(`Unhandled error in inline SoundCloud processing: ${err.message}`);
    });
    return;
  }

  // Pinterest pins (video or image)
  if (resultId.startsWith('pin_')) {
    processInlinePinterestDownload(ctx, resultId, inlineMessageId).catch(err => {
      logger.error(`Unhandled error in inline Pinterest processing: ${err.message}`);
    });
    return;
  }

  // Videos (Instagram, YouTube, generic): automatically download and replace placeholder with video
  if (resultId.startsWith('ig_') || resultId.startsWith('yt_') || resultId.startsWith('gen_')) {
    processInlineVideoDownload(ctx, resultId, inlineMessageId, botUsername).catch(err => {
      logger.error(`Unhandled error in inline video processing: ${err.message}`);
    });
  }
}

/**
 * Handle inline button click (inline_wait:* or inline_dl:*).
 * Initiates download if not yet started or shows status alert.
 * @param {object} ctx
 */
async function handleInlineDownloadCallback(ctx) {
  const data = ctx.callbackQuery?.data || '';
  const inlineMessageId = ctx.callbackQuery?.inline_message_id;
  const botUsername = ctx.botInfo?.username || 'bot';

  // Format: inline_dl:<resultId> or inline_wait:<resultId>
  const targetId = data.replace(/^inline_(?:dl|wait):/, '');

  if (targetId === 'busy' || (inlineMessageId && activeInlineDownloads.has(inlineMessageId))) {
    await ctx.answerCbQuery('⏳ Download is already in progress, please wait...', {
      show_alert: false
    }).catch(() => {});
    return;
  }

  await ctx.answerCbQuery('🚀 Starting media download...', {
    show_alert: false
  }).catch(() => {});

  if (!inlineMessageId) return;

  // Music tracks: automatically download and replace placeholder with audio
  if (targetId.startsWith('song_') || targetId.startsWith('spot_') || (!targetId.includes('_') && targetId.length > 5)) {
    const fullId = targetId.startsWith('song_') || targetId.startsWith('spot_') ? targetId : `song_${targetId}`;
    processInlineMusicDownload(ctx, fullId, inlineMessageId, botUsername).catch(err => {
      logger.error(`Unhandled error in inline music processing via callback: ${err.message}`);
    });
    return;
  }

  // SoundCloud tracks
  if (targetId.startsWith('sc_')) {
    processInlineSoundCloudDownload(ctx, targetId, inlineMessageId, botUsername).catch(err => {
      logger.error(`Unhandled error in inline SoundCloud processing via callback: ${err.message}`);
    });
    return;
  }

  // Pinterest pins (video or image)
  if (targetId.startsWith('pin_')) {
    processInlinePinterestDownload(ctx, targetId, inlineMessageId).catch(err => {
      logger.error(`Unhandled error in inline Pinterest processing via callback: ${err.message}`);
    });
    return;
  }

  // Videos (Instagram, YouTube, Twitter, generic)
  if (targetId.startsWith('ig_') || targetId.startsWith('yt_') || targetId.startsWith('gen_') || targetId.startsWith('tw_')) {
    processInlineVideoDownload(ctx, targetId, inlineMessageId, botUsername).catch(err => {
      logger.error(`Unhandled error in inline video processing via callback: ${err.message}`);
    });
  }
}

module.exports = {
  handleInlineQuery,
  handleChosenInlineResult,
  handleInlineDownloadCallback
};
