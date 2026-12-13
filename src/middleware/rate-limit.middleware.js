const config = require('../config');
const logger = require('../utils/logger');
const {
  extractUrl,
  isValidVideoUrl,
  isLineEmojiUrl,
  isLineStickerUrl
} = require('../utils/helpers');

class RateLimiter {
  constructor(options = {}) {
    this.windowMs = options.windowMs || 60000;
    this.max = options.max || 30;
    this.store = new Map();

    this.cleanupTimer = setInterval(() => {
      this.cleanup();
    }, 5 * 60 * 1000);
    if (this.cleanupTimer.unref) {
      this.cleanupTimer.unref();
    }
  }

  cleanup() {
    const now = Date.now();
    for (const [key, timestamps] of this.store.entries()) {
      const recent = timestamps.filter(t => now - t < this.windowMs);
      if (recent.length === 0) {
        this.store.delete(key);
      } else {
        this.store.set(key, recent);
      }
    }
  }

  check(key, customMax = null, customWindowMs = null) {
    const windowMs = customWindowMs || this.windowMs;
    const max = customMax || this.max;
    const now = Date.now();
    const timestamps = this.store.get(key) || [];
    const recent = timestamps.filter(t => now - t < windowMs);

    if (recent.length >= max) {
      const oldest = recent[0];
      const retryAfterMs = Math.max(0, windowMs - (now - oldest));
      return { limited: true, retryAfterMs };
    }

    recent.push(now);
    this.store.set(key, recent);
    return { limited: false, retryAfterMs: 0 };
  }
}

const globalLimiter = new RateLimiter({
  windowMs: config.rateLimit?.windowMs || 60000,
  max: config.rateLimit?.maxRequests || 30
});

const downloadLimiter = new RateLimiter({
  windowMs: 60000,
  max: config.rateLimit?.downloadMaxRequests || 5
});

const notificationLimiter = new RateLimiter({
  windowMs: config.rateLimit?.windowMs || 60000,
  max: 1
});

function isActionableUpdate(ctx) {
  if (['callback_query', 'inline_query', 'chosen_inline_result'].includes(ctx.updateType)) {
    return true;
  }

  if (ctx.updateType !== 'message') {
    return false;
  }

  const message = ctx.message;
  if (!message || message.via_bot) {
    return false;
  }

  const text = message.text;
  if (!text) {
    return false;
  }

  if ((message.entities || []).some(entity => entity.type === 'bot_command' && entity.offset === 0)) {
    return true;
  }

  const url = extractUrl(text);
  if (url && (isValidVideoUrl(url) || isLineStickerUrl(url) || isLineEmojiUrl(url))) {
    return true;
  }

  return ctx.chat?.type === 'private' && !text.startsWith('/') && text.trim().length >= 2;
}

function skipStaleUpdatesMiddleware(maxAgeMs = 60 * 1000) {
  return async (ctx, next) => {
    const message = ctx.message || ctx.channelPost;
    const messageDate = message?.edit_date || message?.date;
    if (!messageDate || Date.now() - messageDate * 1000 <= maxAgeMs) {
      return next();
    }

    logger.info(`Skipping stale ${ctx.updateType} from ${messageDate}`);
  };
}

/**
 * Global rate limiting middleware for Telegraf.
 */
function rateLimitMiddleware() {
  return async (ctx, next) => {
    if (config.rateLimit?.enabled === false) {
      return next();
    }

    // Exclude channel posts and admin user
    if (ctx.chat?.type === 'channel') {
      return next();
    }
    const userId = ctx.from?.id;
    if (!userId) {
      return next();
    }
    if (config.adminUserId && userId === config.adminUserId) {
      return next();
    }
    if (!isActionableUpdate(ctx)) {
      return next();
    }

    const result = globalLimiter.check(String(userId));
    if (result.limited) {
      if (!notificationLimiter.check(String(userId)).limited) {
        logger.warn(`Global rate limit reached for user ${userId}`);
        try {
          if (ctx.callbackQuery) {
            await ctx.answerCbQuery('⚠️ Too many requests. Please wait a moment.', { show_alert: true });
          } else if (ctx.message) {
            await ctx.reply('⚠️ You are sending requests too quickly. Please wait a moment.');
          }
        } catch (error) {
          logger.warn(`Failed to notify rate-limited user ${userId}: ${error.message}`);
        }
      }
      return;
    }

    return next();
  };
}

module.exports = {
  RateLimiter,
  rateLimitMiddleware,
  globalLimiter,
  downloadLimiter,
  isActionableUpdate,
  skipStaleUpdatesMiddleware
};
