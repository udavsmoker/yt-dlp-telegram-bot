const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const inlineService = require('../src/services/inline.service');
const cacheService = require('../src/services/cache.service');
const videoService = require('../src/services/video.service');
const { handleInlineQuery, handleChosenInlineResult } = require('../src/handlers/inline.handler');

describe('Inline Mode Service & Handlers', () => {
  beforeEach(() => {
    inlineService.queryCache.clear();
  });

  describe('Help & Guide Results', () => {
    it('should return guide articles for empty or whitespace query', async () => {
      const resultsEmpty = await inlineService.handleQuery('', 'test_bot');
      assert.equal(resultsEmpty.length, 4);
      assert.equal(resultsEmpty[0].type, 'article');
      assert.equal(resultsEmpty[0].id, 'guide_video');
      assert.equal(resultsEmpty[1].id, 'guide_music');
      assert.ok(resultsEmpty[2].id.startsWith('woof_'));
      assert.ok(resultsEmpty[3].id.startsWith('meow_'));
      assert.ok(resultsEmpty[0].input_message_content.message_text.includes('@test_bot'));

      const resultsSpaces = await inlineService.handleQuery('    ', 'test_bot');
      assert.equal(resultsSpaces.length, 4);
    });

    it('should return a dog-sound inline message around the screenshot length', async () => {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => inlineService.handleQuery('woof', 'test_bot'))
      );
      const messages = results.map(result => result[0].input_message_content.message_text);
      const wordCounts = messages.map(message => message.split(/\s+/).length);

      assert.equal(results.length, 20);
      assert.equal(results[0][0].type, 'article');
      assert.ok(results[0][0].id.startsWith('woof_'));
      assert.equal(results[0][0].title, '🐶 Woof');
      assert.equal(results[0][0].description, undefined);
      assert.match(results[0][0].thumb_url, /^https:\/\//);
      assert.ok(wordCounts.every(count => count >= 18 && count <= 130));
      assert.ok(Math.max(...wordCounts) - Math.min(...wordCounts) > 30);
      assert.ok(new Set(messages).size > 1);
      assert.ok(messages.some(message => /\b(?:WOOF|ARF|BARK|AWOOOOO)\b/.test(message)));
      assert.ok(messages.some(message => message.includes('tail wagging intensifies')));
      assert.ok(messages.some(message => message.includes('sniff sniff')));
      assert.ok(messages.some(message => /!!|!!!/.test(message)));
      assert.ok(messages.every(message => (
        message.trim() === message && !/\n[ \t]*\n/.test(message)
      )));
      assert.equal(inlineService.queryCache.has('test_bot:woof'), false);
    });

    it('should return a varied cat-sound inline message', async () => {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => inlineService.handleQuery('meow', 'test_bot'))
      );
      const result = results[0][0];
      const messages = results.map(([item]) => item.input_message_content.message_text);
      const wordCount = result.input_message_content.message_text.split(/\s+/).length;

      assert.equal(results.length, 20);
      assert.ok(result.id.startsWith('meow_'));
      assert.equal(result.title, '🐱 Meow');
      assert.equal(result.description, undefined);
      assert.match(result.thumb_url, /^https:\/\//);
      assert.ok(wordCount >= 18 && wordCount <= 130);
      assert.ok(messages.every(message => (
        message.trim() === message && !/\n[ \t]*\n/.test(message)
      )));
      assert.equal(inlineService.queryCache.has('test_bot:meow'), false);
    });
  });

  describe('URL Routing & Cache Lookup', () => {
    it('should return instant cached video result when URL is in SQLite cache', async () => {
      const testUrl = 'https://www.tiktok.com/@creator/video/1234567890';
      cacheService.set(testUrl, {
        fileId: 'BAADBAAD_TEST_VIDEO_FILE_ID',
        fileType: 'video',
        title: 'Hilarious Cat Video',
        author: 'CatCreator',
        platform: 'TikTok',
        duration: '15'
      });

      const results = await inlineService.handleQuery(testUrl, 'test_bot');
      assert.ok(results.length >= 1);
      assert.equal(results[0].type, 'video');
      assert.equal(results[0].video_file_id, 'BAADBAAD_TEST_VIDEO_FILE_ID');
      assert.equal(results[0].title, 'Hilarious Cat Video');
      assert.equal(results[0].caption, '👤 <b>@CatCreator</b>');
      assert.equal(results[0].reply_markup.inline_keyboard[0][0].text, '↗️');
    });

    it('should return instant cached audio result when music URL is in SQLite cache without duplicate caption', async () => {
      const testUrl = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT';
      cacheService.set(testUrl, {
        fileId: 'CQACAgIAAxkBAAI_AUDIO_FILE_ID',
        fileType: 'audio',
        title: 'Numb',
        author: 'Linkin Park',
        platform: 'Spotify',
        duration: '187'
      });

      const results = await inlineService.handleQuery(testUrl, 'test_bot');
      assert.ok(results.length >= 1);
      assert.equal(results[0].type, 'audio');
      assert.equal(results[0].audio_file_id, 'CQACAgIAAxkBAAI_AUDIO_FILE_ID');
      assert.equal(results[0].title, 'Numb');
      assert.equal(results[0].performer, 'Linkin Park');
      assert.equal(results[0].caption, undefined);
    });

    it('should provide download article with short token for uncached generic URL', async () => {
      const genericUrl = 'https://vimeo.com/987654321';
      const results = await inlineService.handleQuery(genericUrl, 'test_bot');
      assert.ok(results.length >= 1);
      assert.equal(results[0].type, 'article');
      assert.ok(results[0].title.includes('Download Media'));
      const token = results[0].id.replace('gen_', '');
      assert.ok(token.length <= 15);
      assert.equal(inlineService.getShortLink(token), genericUrl);
    });

    it('should resolve Instagram URL with auto-download article card', async () => {
      const instaUrl = 'https://www.instagram.com/reel/C8qV7X8I4Jz/';
      const results = await inlineService.handleQuery(instaUrl, 'test_bot');
      assert.ok(results.length >= 1);
      assert.equal(results[0].type, 'article');
      assert.ok(results[0].id.startsWith('ig_'));
      assert.ok(results[0].title.includes('Instagram'));
      const token = results[0].id.replace('ig_', '');
      assert.equal(inlineService.getShortLink(token), instaUrl);
    });

    it('should resolve Twitter / X URL with auto-download article card', async () => {
      const twitterUrl = 'https://x.com/user/status/1234567890';
      const results = await inlineService.handleQuery(twitterUrl, 'test_bot');
      assert.ok(results.length >= 1);
      assert.equal(results[0].type, 'article');
      assert.ok(results[0].id.startsWith('tw_'));
      assert.ok(results[0].title.includes('Twitter/X'));
      const token = results[0].id.replace('tw_', '');
      assert.equal(inlineService.getShortLink(token), twitterUrl);
    });

    it('should resolve Pinterest URL with auto-download article card', async () => {
      const pinterestUrl = 'https://www.pinterest.com/pin/664281013778109217/';
      const results = await inlineService.handleQuery(pinterestUrl, 'test_bot');
      assert.ok(results.length >= 1);
      assert.equal(results[0].type, 'article');
      assert.ok(results[0].id.startsWith('pin_'));
      assert.ok(results[0].reply_markup.inline_keyboard[0][0].callback_data.startsWith('inline_dl:pin_'));
    });

    it('should resolve Spotify track URL with 320 kbps MP3 article card', async () => {
      const spotifyUrl = 'https://open.spotify.com/intl-ru/track/3n3Ppam7vgaVa1iaRUc9Lp';
      const results = await inlineService.handleQuery(spotifyUrl, 'test_bot');
      assert.ok(results.length >= 1);
      assert.equal(results[0].type, 'article');
      assert.ok(results[0].id.startsWith('spot_'));
      assert.ok(results[0].title);
    });

    it('should offer bot PM quality selector for regular long YouTube videos', async () => {
      const ytUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
      const results = await inlineService.handleQuery(ytUrl, 'test_bot');
      assert.ok(results.length >= 2);
      const pmCard = results[0];
      assert.ok(pmCard.id.startsWith('yt_pm_'));
      assert.ok(pmCard.reply_markup.inline_keyboard[0][0].url.includes('t.me/test_bot?start='));
      const directCard = results[1];
      assert.ok(directCard.id.startsWith('yt_'));
      assert.ok(directCard.reply_markup.inline_keyboard[0][0].callback_data.startsWith('inline_dl:yt_'));
    });

    it('should offer direct in-chat download for YouTube Shorts', async () => {
      const shortsUrl = 'https://www.youtube.com/shorts/abcdef12345';
      const results = await inlineService.handleQuery(shortsUrl, 'test_bot');
      assert.ok(results.length >= 1);
      assert.equal(results[0].type, 'article');
      assert.ok(results[0].id.startsWith('yt_'));
      assert.ok(results[0].reply_markup.inline_keyboard[0][0].callback_data.startsWith('inline_dl:yt_'));
    });
  });

  describe('Short Link Management', () => {
    it('should create and retrieve short links for deep linking', () => {
      const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&very_long_tracking_params=12345';
      const token = inlineService.createShortLink(url);
      assert.ok(token.startsWith('s_'));
      assert.ok(token.length < 20);
      assert.equal(inlineService.getShortLink(token), url);
      assert.equal(inlineService.getShortLink('non_existent'), null);
    });

    it('should store and retrieve pending track metadata', () => {
      const track = {
        id: 'yt_123',
        youtubeId: '123',
        title: 'Song Title',
        artist: 'Artist Name'
      };
      inlineService.setPendingTrack('song_123', track);
      assert.deepEqual(inlineService.getPendingTrack('song_123'), {
        ...track,
        expiresAt: inlineService.getPendingTrack('song_123').expiresAt
      });
    });
  });

  describe('Music Search Query Resolution', () => {
    it('should search tracks for text query and return candidate articles with auto-download markup', async () => {
      const query = 'Queen Bohemian Rhapsody';
      const results = await inlineService.handleQuery(query, 'test_bot');
      assert.ok(results.length > 0);
      const first = results[0];
      assert.ok(first.type === 'article' || first.type === 'audio');
      assert.ok(first.title);
      if (first.type === 'article') {
        assert.ok(/^inline_dl:(?:spot|song)_/.test(first.reply_markup.inline_keyboard[0][0].callback_data));
      }
    });

    it('should cache repeated queries in-memory', async () => {
      const query = 'Test Unique Song Query';
      const res1 = await inlineService.handleQuery(query, 'test_bot');
      const cacheKey = `test_bot:${query.toLowerCase()}`;
      assert.ok(inlineService.queryCache.has(cacheKey));

      const res2 = await inlineService.handleQuery(query, 'test_bot');
      assert.deepEqual(res1, res2);
    });
  });

  describe('Inline Handler Execution', () => {
    it('should send inline Instagram video using probed dimensions and numeric duration', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inline-video-metadata-test-'));
      const videoPath = path.join(tmpDir, 'reel.mp4');
      await fs.writeFile(videoPath, Buffer.from('fake video'));

      const originalDownload = videoService.download;
      const originalCacheSet = cacheService.set;
      const url = 'https://www.instagram.com/reel/test-reel-id/';
      const token = inlineService.createShortLink(url);
      let uploadOptions;
      let cachedEntry;
      let completeInlineEdit;
      const inlineEdit = new Promise(resolve => {
        completeInlineEdit = resolve;
      });

      videoService.download = async () => ({
        filePath: videoPath,
        width: 720,
        height: 1280,
        duration: 48.7,
        fileSize: 1024,
        info: {
          title: 'Video by rclbeauty101',
          author: 'Rachel Levin',
          duration: '0:48',
          platform: 'Instagram'
        }
      });
      cacheService.set = (cacheUrl, data) => {
        cachedEntry = { url: cacheUrl, ...data };
        completeInlineEdit();
      };

      const mockCtx = {
        chosenInlineResult: {
          result_id: `ig_${token}`,
          inline_message_id: `inline-instagram-${Date.now()}`
        },
        from: { id: 123 },
        botInfo: { username: 'test_bot' },
        telegram: {
          editMessageReplyMarkup: async () => {},
          sendVideo: async (_chatId, _video, options) => {
            uploadOptions = options;
            return { message_id: 1, video: { file_id: 'instagram-inline-video' } };
          },
          editMessageMedia: async () => {},
          deleteMessage: async () => {}
        }
      };

      try {
        await handleChosenInlineResult(mockCtx);
        const timeout = new Promise(resolve => {
          const timer = setTimeout(() => resolve('timeout'), 1500);
          timer.unref();
        });
        await Promise.race([inlineEdit, timeout]);

        assert.equal(uploadOptions.width, 720);
        assert.equal(uploadOptions.height, 1280);
        assert.equal(uploadOptions.duration, 48);
        assert.equal(uploadOptions.supports_streaming, true);
        assert.equal(cachedEntry.width, 720);
        assert.equal(cachedEntry.height, 1280);
        assert.equal(cachedEntry.duration, '48');
      } finally {
        videoService.download = originalDownload;
        cacheService.set = originalCacheSet;
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('should answer inline query with results and cache_time', async () => {
      let answeredResults = null;
      let answeredOptions = null;

      const mockCtx = {
        inlineQuery: { query: '' },
        botInfo: { username: 'my_awesome_bot' },
        answerInlineQuery: async (results, opts) => {
          answeredResults = results;
          answeredOptions = opts;
        }
      };

      await handleInlineQuery(mockCtx);
      assert.ok(Array.isArray(answeredResults));
      assert.equal(answeredResults.length, 4);
      assert.ok(answeredResults[2].id.startsWith('woof_'));
      assert.ok(answeredResults[3].id.startsWith('meow_'));
      assert.equal(answeredOptions.cache_time, 0);
      assert.equal(answeredOptions.is_personal, true);
    });

    it('should disable caching for random dog-sound inline results', async () => {
      let answeredOptions = null;
      const mockCtx = {
        inlineQuery: { query: 'woof' },
        botInfo: { username: 'my_awesome_bot' },
        answerInlineQuery: async (_results, options) => {
          answeredOptions = options;
        }
      };

      await handleInlineQuery(mockCtx);

      assert.equal(answeredOptions.cache_time, 0);
      assert.equal(answeredOptions.is_personal, true);
    });
  });
});
