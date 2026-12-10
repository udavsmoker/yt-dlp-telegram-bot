const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const lineStickerService = require('../services/line-sticker.service');
const { downloadLimiter } = require('../middleware/rate-limit.middleware');
const { escapeHtml, extractUrl, isLineStickerUrl } = require('../utils/helpers');
const logger = require('../utils/logger');

const importsInProgress = new Set();
const TELEGRAM_API_TIMEOUT_MS = 45_000;

function createStickerSetName(packageId, botUsername) {
  const username = botUsername.replace(/^@/, '').toLowerCase();
  const suffix = `_by_${username}`;
  const randomPart = `_${crypto.randomBytes(3).toString('hex')}`;
  const prefixLimit = 64 - suffix.length - randomPart.length;
  const packPrefix = `line${packageId}`.slice(0, prefixLimit);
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

async function importStickerPack(ctx, userId, statusMessage, url) {
  let pack;
  let createdSetName = null;
  let addedCount = 0;

  try {
    pack = await lineStickerService.downloadAndConvert(url, async (completed, total) => {
      if (completed === total || completed % 10 === 0) {
        await updateStatus(ctx, statusMessage, `🛠 Preparing LINE stickers: ${completed}/${total}`);
      }
    });

    const botInfo = ctx.botInfo || await ctx.telegram.getMe();
    const stickerSetName = createStickerSetName(pack.packageId, botInfo.username);
    const stickers = [];

    for (const [index, stickerPath] of pack.stickerPaths.entries()) {
      if (index % 10 === 0) {
        logger.info(`Uploading LINE sticker pack ${pack.packageId}: ${index + 1}/${pack.stickerPaths.length}`);
        await updateStatus(
          ctx,
          statusMessage,
          `📤 Uploading LINE stickers to Telegram: ${index + 1}/${pack.stickerPaths.length}`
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
      stickers: stickers.slice(0, 50)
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
    await updateStatus(
      ctx,
      statusMessage,
      `✅ Imported <b>${escapeHtml(pack.title)}</b> (${addedCount} stickers).\n${stickerUrl}`
    );
    logger.info(`Imported LINE sticker pack ${pack.packageId} for user ${userId}: ${addedCount} stickers`);
  } catch (error) {
    logger.error(`LINE sticker import failed for user ${userId}:`, error);
    const partialMessage = createdSetName
      ? ` The partially imported set is available at https://t.me/addstickers/${createdSetName} (${addedCount}/${pack?.stickerPaths.length || 0} stickers).`
      : '';
    const reason = escapeHtml(error.description || error.message || 'Unknown error');
    try {
      await updateStatus(ctx, statusMessage, `❌ Could not import LINE stickers: ${reason}.${partialMessage}`);
    } catch (statusError) {
      logger.error(`Failed to report LINE sticker import failure for user ${userId}:`, statusError);
    }
  } finally {
    if (pack?.cleanup) await pack.cleanup();
  }
}

async function handleLineStickerImport(ctx, options = {}) {
  const messageText = ctx.message?.text || ctx.message?.caption || '';
  const url = options.url || extractUrl(messageText);
  if (!url || !isLineStickerUrl(url)) {
    return ctx.reply('Send a LINE sticker product URL, or use /importline <url>.');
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

  importsInProgress.add(userKey);
  let statusMessage;
  try {
    statusMessage = await ctx.reply('⏳ Fetching LINE sticker pack...');
  } catch (error) {
    importsInProgress.delete(userKey);
    throw error;
  }

  void importStickerPack(ctx, userId, statusMessage, url)
    .catch(error => {
      logger.error(`Unexpected LINE sticker import failure for user ${userId}:`, error);
    })
    .finally(() => importsInProgress.delete(userKey));
}

module.exports = handleLineStickerImport;
