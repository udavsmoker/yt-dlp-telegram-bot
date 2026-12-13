const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  RateLimiter,
  rateLimitMiddleware,
  isActionableUpdate,
  skipStaleUpdatesMiddleware,
  globalLimiter
} = require('../src/middleware/rate-limit.middleware');
const config = require('../src/config');

describe('RateLimiter & Middleware', () => {
  describe('RateLimiter class', () => {
    it('should allow requests within the limit', () => {
      const limiter = new RateLimiter({ windowMs: 1000, max: 3 });
      const user = 'user_1';

      assert.equal(limiter.check(user).limited, false);
      assert.equal(limiter.check(user).limited, false);
      assert.equal(limiter.check(user).limited, false);
    });

    it('should block requests that exceed the limit', () => {
      const limiter = new RateLimiter({ windowMs: 1000, max: 2 });
      const user = 'user_2';

      assert.equal(limiter.check(user).limited, false);
      assert.equal(limiter.check(user).limited, false);

      const blocked = limiter.check(user);
      assert.equal(blocked.limited, true);
      assert.ok(blocked.retryAfterMs > 0);
    });

    it('should allow requests again after window expires', async () => {
      const limiter = new RateLimiter({ windowMs: 100, max: 1 });
      const user = 'user_3';

      assert.equal(limiter.check(user).limited, false);
      assert.equal(limiter.check(user).limited, true);

      // Wait for window to pass
      await new Promise(r => setTimeout(r, 120));

      assert.equal(limiter.check(user).limited, false);
    });

    it('should clean up inactive keys from store', () => {
      const limiter = new RateLimiter({ windowMs: 50, max: 5 });
      limiter.check('temp_user');
      assert.ok(limiter.store.has('temp_user'));

      // Backdate timestamp
      limiter.store.set('temp_user', [Date.now() - 100]);
      limiter.cleanup();

      assert.equal(limiter.store.has('temp_user'), false);
    });
  });

  describe('rateLimitMiddleware', () => {
    it('should bypass rate limiting for channel posts', async () => {
      const middleware = rateLimitMiddleware();
      let nextCalled = false;
      const ctx = {
        chat: { type: 'channel' },
        from: null
      };

      await middleware(ctx, async () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true);
    });

    it('should bypass rate limiting for configured admin user', async () => {
      const originalAdminId = config.adminUserId;
      config.adminUserId = 999999;

      const middleware = rateLimitMiddleware();
      let nextCalled = false;
      const ctx = {
        chat: { type: 'private' },
        from: { id: 999999 }
      };

      await middleware(ctx, async () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true);
      config.adminUserId = originalAdminId;
    });

    it('should call next() for users under the limit', async () => {
      const middleware = rateLimitMiddleware();
      let nextCalled = false;
      const ctx = {
        chat: { type: 'group' },
        from: { id: 888123 }
      };

      await middleware(ctx, async () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true);
    });

    it('should not rate-limit ordinary group messages', async () => {
      const userId = 888124;
      const key = String(userId);
      globalLimiter.store.delete(key);
      const middleware = rateLimitMiddleware();
      let nextCalled = false;
      const ctx = {
        updateType: 'message',
        chat: { type: 'group' },
        from: { id: userId },
        message: { text: 'Just chatting' }
      };

      await middleware(ctx, async () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true);
      assert.equal(globalLimiter.store.has(key), false);
    });

    it('should identify only bot-triggering messages and updates', () => {
      assert.equal(isActionableUpdate({
        updateType: 'message',
        chat: { type: 'group' },
        message: { text: 'Just chatting' }
      }), false);
      assert.equal(isActionableUpdate({
        updateType: 'message',
        chat: { type: 'group' },
        message: { text: '/help', entities: [{ type: 'bot_command', offset: 0 }] }
      }), true);
      assert.equal(isActionableUpdate({
        updateType: 'message',
        chat: { type: 'group' },
        message: { text: 'https://youtu.be/example' }
      }), true);
      assert.equal(isActionableUpdate({ updateType: 'callback_query' }), true);
    });

    it('should notify a rate-limited user only once per window', async () => {
      const userId = 888125;
      const key = String(userId);
      globalLimiter.store.set(key, Array(globalLimiter.max).fill(Date.now()));
      const middleware = rateLimitMiddleware();
      const ctx = {
        updateType: 'message',
        chat: { type: 'group' },
        from: { id: userId },
        message: { text: '/help', entities: [{ type: 'bot_command', offset: 0 }] },
        reply: async () => {
          replies += 1;
        }
      };
      let replies = 0;

      await middleware(ctx, async () => {});
      await middleware(ctx, async () => {});

      assert.equal(replies, 1);
      globalLimiter.store.delete(key);
    });
  });

  describe('skipStaleUpdatesMiddleware', () => {
    it('should stop stale updates but continue current ones', async () => {
      const middleware = skipStaleUpdatesMiddleware(60_000);
      const staleContext = {
        updateType: 'message',
        message: { date: Math.floor(Date.now() / 1000) - 120 }
      };
      let staleNextCalled = false;
      await middleware(staleContext, async () => {
        staleNextCalled = true;
      });

      const currentContext = {
        updateType: 'message',
        message: { date: Math.floor(Date.now() / 1000) }
      };
      let currentNextCalled = false;
      await middleware(currentContext, async () => {
        currentNextCalled = true;
      });

      assert.equal(staleNextCalled, false);
      assert.equal(currentNextCalled, true);
    });
  });
});
