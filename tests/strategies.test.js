const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const videoService = require('../src/services/video.service');
const queueService = require('../src/services/queue.service');
const BaseStrategy = require('../src/handlers/download/strategies/base.strategy');
const YouTubeStrategy = require('../src/handlers/download/strategies/youtube.strategy');
const InstagramStrategy = require('../src/handlers/download/strategies/instagram.strategy');
const TikTokStrategy = require('../src/handlers/download/strategies/tiktok.strategy');
const BlueskyStrategy = require('../src/handlers/download/strategies/bluesky.strategy');
const PinterestStrategy = require('../src/handlers/download/strategies/pinterest.strategy');
const SoundCloudStrategy = require('../src/handlers/download/strategies/soundcloud.strategy');
const GenericStrategy = require('../src/handlers/download/strategies/generic.strategy');
const logger = require('../src/utils/logger');
const { getSenderInfo, buildCaption, truncateTitle, partitionMediaItems, sendMediaToTelegram, cleanupMessages } = require('../src/handlers/download/common/telegram-sender');

describe('Download Strategies & Telegram Sender', () => {
  describe('Strategy routing (canHandle)', () => {
    const youtube = new YouTubeStrategy();
    const instagram = new InstagramStrategy();
    const tiktok = new TikTokStrategy();
    const bluesky = new BlueskyStrategy();
    const pinterest = new PinterestStrategy();
    const soundcloud = new SoundCloudStrategy();
    const generic = new GenericStrategy();

    it('should correctly match YouTube URLs', () => {
      assert.equal(youtube.canHandle('https://youtube.com/watch?v=123'), true);
      assert.equal(youtube.canHandle('https://youtu.be/123'), true);
      assert.equal(youtube.canHandle('https://tiktok.com/@u/video/1'), false);
    });

    it('should correctly match Instagram URLs', () => {
      assert.equal(instagram.canHandle('https://instagram.com/p/C123/'), true);
      assert.equal(instagram.canHandle('https://instagram.com/reel/C123/'), true);
      assert.equal(instagram.canHandle('https://youtube.com/watch?v=1'), false);
    });

    it('should correctly match TikTok URLs', () => {
      assert.equal(tiktok.canHandle('https://www.tiktok.com/@user/video/123'), true);
      assert.equal(tiktok.canHandle('https://vm.tiktok.com/ZM8abc/'), true);
      assert.equal(tiktok.canHandle('https://bsky.app/profile/u/post/1'), false);
    });

    it('should correctly match Bluesky URLs', () => {
      assert.equal(bluesky.canHandle('https://bsky.app/profile/user.bsky.social/post/3k123'), true);
      assert.equal(bluesky.canHandle('https://twitter.com/user/status/1'), false);
    });

    it('should correctly match Pinterest URLs', () => {
      assert.equal(pinterest.canHandle('https://www.pinterest.com/pin/664281013778109217/'), true);
      assert.equal(pinterest.canHandle('https://ru.pinterest.com/pin/664281013778109217/'), true);
      assert.equal(pinterest.canHandle('https://pin.it/abc123XYZ'), true);
      assert.equal(pinterest.canHandle('https://tiktok.com/@u/video/1'), false);
    });

    it('should correctly match SoundCloud URLs', () => {
      assert.equal(soundcloud.canHandle('https://soundcloud.com/artist/track-slug'), true);
      assert.equal(soundcloud.canHandle('https://m.soundcloud.com/artist/sets/album'), true);
      assert.equal(soundcloud.canHandle('https://on.soundcloud.com/abcde'), true);
      assert.equal(soundcloud.canHandle('https://youtube.com/watch?v=1'), false);
    });

    it('should act as catch-all fallback for other supported platforms', () => {
      assert.equal(generic.canHandle('https://twitter.com/user/status/123'), true);
      assert.equal(generic.canHandle('https://reddit.com/r/videos/comments/123'), true);
      assert.equal(generic.canHandle('https://vimeo.com/12345'), true);
    });
  });

  describe('Instagram download progress', () => {
    it('should show the current video number in the download status', async () => {
      const originalEnqueue = queueService.enqueue;
      const originalCreateProgressReporter = queueService.createProgressReporter;
      const originalDownloadInstagramPost = videoService.downloadInstagramPost;
      const progressUpdates = [];

      queueService.enqueue = async task => task({ signal: new AbortController().signal });
      queueService.createProgressReporter = () => ({
        update: text => progressUpdates.push(text),
        stop: () => {}
      });
      videoService.downloadInstagramPost = async (_url, _imgIndex, _options, onProgress) => {
        onProgress({
          percent: 35,
          speed: '1MiB/s',
          eta: '0:01',
          mediaType: 'video',
          mediaIndex: 2,
          mediaCount: 11
        });
        return { type: 'mixed', media: [], imagePaths: [], videoPaths: [], info: {} };
      };

      try {
        const strategy = new InstagramStrategy();
        await strategy.processInstagramDownload(
          {
            chat: { id: 123 },
            from: { id: 456, first_name: 'Test' },
            telegram: {
              editMessageText: async () => {},
              deleteMessage: async () => {}
            }
          },
          'https://www.instagram.com/p/test-carousel/',
          { message_id: 789 },
          '@test'
        );

        assert.ok(progressUpdates.some(text => text.includes('Downloading video 2/11')));
      } finally {
        queueService.enqueue = originalEnqueue;
        queueService.createProgressReporter = originalCreateProgressReporter;
        videoService.downloadInstagramPost = originalDownloadInstagramPost;
      }
    });
  });

  describe('Generic multi-item media', () => {
    it('sends every downloaded video from a carousel as one media group', async () => {
      const originalEnqueue = queueService.enqueue;
      const originalCreateProgressReporter = queueService.createProgressReporter;
      const originalDownload = videoService.download;
      const sentGroups = [];
      const progressUpdates = [];
      const media = [1, 2, 3].map(index => ({
        type: 'video',
        path: `/fake/twitter-gif-${index}.mp4`
      }));

      queueService.enqueue = async task => task({ signal: new AbortController().signal });
      queueService.createProgressReporter = () => ({
        update: text => progressUpdates.push(text),
        stop: () => {}
      });
      videoService.download = async (_url, _options, onProgress) => {
        onProgress({
          percent: 0,
          speed: '',
          eta: '',
          mediaType: 'video',
          mediaIndex: 1,
          mediaCount: 3
        });
        return {
          type: 'slideshow',
          media,
          info: { title: 'X carousel', author: 'test', platform: 'Twitter/X' }
        };
      };

      try {
        await new GenericStrategy().handle({
          chat: { id: 123 },
          from: { id: 456, first_name: 'Test' },
          telegram: {
            editMessageText: async () => {},
            deleteMessage: async () => {}
          },
          replyWithMediaGroup: async group => {
            sentGroups.push(group);
            return group.map((_, index) => ({ message_id: index + 10 }));
          }
        }, {
          url: 'https://x.com/i/status/12345',
          userInfo: '@test',
          originalMessageId: 1,
          statusMessage: { message_id: 2 }
        });

        assert.equal(sentGroups.length, 1);
        assert.deepEqual(sentGroups[0].map(item => item.type), ['video', 'video', 'video']);
        assert.ok(progressUpdates.some(text => text.includes('Downloading video 1/3')));
      } finally {
        queueService.enqueue = originalEnqueue;
        queueService.createProgressReporter = originalCreateProgressReporter;
        videoService.download = originalDownload;
      }
    });
  });

  describe('BaseStrategy error handling', () => {
    const base = new BaseStrategy('TestStrategy');

    it('should sanitize Markdown characters and send user-friendly message', async () => {
      let sentText = '';
      let parseMode = '';

      const mockCtx = {
        chat: { id: 100 },
        telegram: {
          options: { apiRoot: 'http://localhost:8081' },
          editMessageText: async (_chatId, _msgId, _inline, text, opts) => {
            sentText = text;
            parseMode = opts?.parse_mode;
          }
        }
      };

      const error = new Error('YTDLP_ERROR: Video [private] cannot be downloaded *test*');
      await base.sendErrorMessage(mockCtx, 555, error, '@user (123)');

      assert.ok(sentText.includes('❌'));
      assert.ok(!sentText.includes('YTDLP_ERROR:'));
      assert.ok(sentText.includes('Max size: 2000MB'));
      assert.equal(parseMode, 'Markdown');
    });
  });

  describe('Telegram Sender formatting', () => {
    it('should extract sender name and HTML mention for user', () => {
      const mockCtx = {
        from: { id: 111, first_name: 'Alice', last_name: 'Smith' },
        chat: { type: 'group' }
      };
      const info = getSenderInfo(mockCtx);
      assert.equal(info.name, 'Alice Smith');
      assert.equal(info.caption, '<a href="tg://user?id=111">Alice Smith</a>');
    });

    it('should prefer @username for user mention when available', () => {
      const mockCtx = {
        from: { id: 222, first_name: 'Bob', username: 'bob_builder' },
        chat: { type: 'supergroup' }
      };
      const info = getSenderInfo(mockCtx);
      assert.equal(info.name, 'Bob');
      assert.equal(info.caption, '<a href="tg://user?id=222">@bob_builder</a>');
    });

    it('should extract channel title for channel posts', () => {
      const mockCtx = {
        from: null,
        chat: { type: 'channel', title: 'News Channel' }
      };
      const info = getSenderInfo(mockCtx);
      assert.equal(info.name, 'News Channel');
      assert.equal(info.caption, 'News Channel');
    });

    it('should truncate titles longer than max length with ellipsis', () => {
      const longTitle = 'A'.repeat(120);
      const truncated = truncateTitle(longTitle, 50);
      assert.equal(truncated.length, 51);
      assert.ok(truncated.endsWith('…'));
    });

    it('should construct caption with metadata and author', () => {
      const sender = { caption: 'John' };
      const url = 'https://youtube.com/watch?v=123';
      const info = {
        title: 'Amazing Nature 4K',
        author: 'NatGeo',
        duration: '1:30'
      };

      const caption = buildCaption(sender, url, info);
      assert.ok(caption.includes('Amazing Nature 4K'));
      assert.ok(caption.includes('John'));
      assert.ok(caption.includes('NatGeo'));
      assert.ok(caption.includes('1:30'));
    });

    it('should omit dummy titles or raw CDN hashes from caption', () => {
      const sender = { caption: 'Alice' };
      const url = 'https://x.com/user/status/123';
      const hashInfo = {
        title: 'fRoo4x3VVAsr7E_p',
        author: 'User (@user)',
        platform: 'Twitter/X'
      };
      const caption1 = buildCaption(sender, url, hashInfo);
      assert.ok(!caption1.includes('fRoo4x3VVAsr7E_p'));
      assert.ok(caption1.includes('User (@user)'));
      assert.ok(caption1.includes('Twitter/X'));

      const dummyInfo = {
        title: 'Twitter Video',
        author: 'User',
        platform: 'Twitter/X'
      };
      const caption2 = buildCaption(sender, url, dummyInfo);
      assert.ok(!caption2.includes('Twitter Video'));
    });

    it('should escape HTML characters in title and author', () => {
      const sender = { caption: 'Alice' };
      const url = 'https://x.com/user/status/123';
      const info = {
        title: 'Tom & Jerry <fun>',
        author: '<hacker> & co',
        platform: 'Twitter/X'
      };
      const caption = buildCaption(sender, url, info);
      assert.ok(caption.includes('Tom &amp; Jerry &lt;fun&gt;'));
      assert.ok(caption.includes('&lt;hacker&gt; &amp; co'));
    });

    it('should partition media items into balanced albums of 2-10 items', () => {
      // 1 item -> 1 batch of 1
      assert.deepEqual(partitionMediaItems([1]), [[1]]);
      // 10 items -> 1 batch of 10
      assert.equal(partitionMediaItems(Array.from({ length: 10 }, (_, i) => i)).length, 1);
      // 11 items -> 2 batches: [6, 5] (never 10 + 1)
      const b11 = partitionMediaItems(Array.from({ length: 11 }, (_, i) => i));
      assert.equal(b11.length, 2);
      assert.equal(b11[0].length, 6);
      assert.equal(b11[1].length, 5);
      // 21 items -> 3 batches: [7, 7, 7]
      const b21 = partitionMediaItems(Array.from({ length: 21 }, (_, i) => i));
      assert.equal(b21.length, 3);
      assert.deepEqual(b21.map(b => b.length), [7, 7, 7]);
    });

    it('should use the local Bot API file protocol for photo items in media groups', async () => {
      const sentGroups = [];
      const mockCtx = {
        chat: { id: 123 },
        from: { id: 456 },
        replyWithMediaGroup: async (group) => {
          sentGroups.push(group);
          return group.map((_, i) => ({ message_id: 100 + i }));
        }
      };

      const mediaItems = [
        { type: 'photo', path: '/fake/1.jpg' },
        { type: 'photo', path: '/fake/2.jpg' },
        { type: 'photo', path: '/fake/3.jpg' }
      ];

      const res = await sendMediaToTelegram(mockCtx, mediaItems, 'caption');
      assert.equal(res.length, 3, 'Should send all media items');
      assert.equal(sentGroups.length, 1, 'Should send as one media group');
      for (const item of sentGroups[0]) {
        if (item.type === 'photo') {
          assert.ok(typeof item.media === 'string' && item.media.startsWith('file://'),
            'Photo media must use the local Bot API file:// protocol');
        }
      }
    });

    it('should send only finite integer durations for video albums', async () => {
      const sentGroups = [];
      const mockCtx = {
        chat: { id: 123 },
        from: { id: 456 },
        replyWithMediaGroup: async (group) => {
          sentGroups.push(group);
          return group.map((_, i) => ({ message_id: 200 + i }));
        }
      };
      const videos = [
        { type: 'video', path: '/fake/1.mp4' },
        { type: 'video', path: '/fake/2.mp4' }
      ];

      await sendMediaToTelegram(mockCtx, videos, 'caption', { duration: 1.6 });
      assert.deepEqual(sentGroups[0].map(item => item.duration), [2, 2]);

      await sendMediaToTelegram(mockCtx, videos, 'caption', { duration: Infinity });
      assert.ok(sentGroups[1].every(item => !Object.hasOwn(item, 'duration')));
    });

    it('should retry a media group after a socket hang up', async () => {
      let calls = 0;
      const mockCtx = {
        chat: { id: 123 },
        from: { id: 456 },
        replyWithMediaGroup: async (group) => {
          calls++;
          if (calls === 1) {
            const error = new Error('request to http://localhost:8081/sendMediaGroup failed');
            error.code = 'ECONNRESET';
            throw error;
          }
          return group.map((_, i) => ({ message_id: 300 + i }));
        }
      };

      const mediaItems = [
        { type: 'photo', path: '/fake/retry-1.jpg' },
        { type: 'photo', path: '/fake/retry-2.jpg' }
      ];
      const res = await sendMediaToTelegram(mockCtx, mediaItems, 'caption');
      assert.equal(calls, 2);
      assert.equal(res.length, 2);
    });

    it('should log Telegram errors when deleting the original message fails', async () => {
      const originalWarn = logger.warn;
      let warning = '';
      logger.warn = message => {
        warning = message;
      };

      try {
        await cleanupMessages({
          chat: { id: -1003850108547 },
          telegram: {
            deleteMessage: async (_chatId, messageId) => {
              if (messageId === 123) {
                const error = new Error('400: Bad Request: message to delete not found');
                error.response = { description: 'Bad Request: message to delete not found' };
                throw error;
              }
            }
          }
        }, 456, 123);

        assert.match(warning, /message 123 in chat -1003850108547/);
        assert.match(warning, /message to delete not found/);
      } finally {
        logger.warn = originalWarn;
      }
    });
  });
});
