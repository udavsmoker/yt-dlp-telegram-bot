const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const axios = require('axios');
const { Readable } = require('stream');

const { PinterestService } = require('../src/services/pinterest.service');
const PinterestStrategy = require('../src/handlers/download/strategies/pinterest.strategy');
const videoService = require('../src/services/video.service');
const cacheService = require('../src/services/cache.service');
const queueService = require('../src/services/queue.service');
const inlineService = require('../src/services/inline.service');
const config = require('../src/config');
const { handleInlineDownloadCallback } = require('../src/handlers/inline.handler');

describe('PinterestService & PinterestStrategy', () => {
  describe('extractPinId', () => {
    const svc = new PinterestService();

    it('should extract numeric ID from standard pin URLs', () => {
      assert.equal(svc.extractPinId('https://www.pinterest.com/pin/664281013778109217/'), '664281013778109217');
      assert.equal(svc.extractPinId('https://ru.pinterest.com/pin/664281013778109217/sent/?invite=1'), '664281013778109217');
    });

    it('should extract numeric ID from slugged pin URLs', () => {
      assert.equal(
        svc.extractPinId('https://pinterest.com/pin/dive-into-serenity--2885187256207927/'),
        '2885187256207927'
      );
    });

    it('should return null for non-pin or shortener URLs', () => {
      assert.equal(svc.extractPinId('https://pin.it/abc123XYZ'), null);
      assert.equal(svc.extractPinId('https://www.pinterest.com/'), null);
    });
  });

  describe('selectVideoCandidates', () => {
    const svc = new PinterestService();

    it('should prefer direct H.264 MP4 (V_720P / V_EXP7) over HLS and HEVC', () => {
      const candidates = svc.selectVideoCandidates({
        V_HLSV4: { url: 'https://v1.pinimg.com/videos/mc/hls/abc.m3u8', width: 1080, height: 1920, duration: 15000 },
        V_HEVC_MP4_T1_V2: { url: 'https://v1.pinimg.com/videos/mc/hevcMp4V2/abc_t1.mp4', width: 1080, height: 1920, duration: 15000 },
        V_720P: { url: 'https://v1.pinimg.com/videos/mc/720p/abc.mp4', width: 1080, height: 1920, duration: 15000 }
      });

      assert.equal(candidates.length, 3);
      assert.equal(candidates[0].formatId, 'V_720P');
      assert.equal(candidates[0].isHls, false);
      assert.equal(candidates[1].formatId, 'V_HLSV4');
      assert.equal(candidates[2].formatId, 'V_HEVC_MP4_T1_V2');
    });

    it('should rank V_EXP7 above V_EXP6 and V_EXP3 when dimensions match', () => {
      const candidates = svc.selectVideoCandidates({
        V_EXP3: { url: 'https://v1.pinimg.com/videos/mc/expMp4/abc_t1.mp4', width: 640, height: 1138 },
        V_EXP7: { url: 'https://v1.pinimg.com/videos/mc/720p/abc.mp4', width: 640, height: 1138 },
        V_EXP6: { url: 'https://v1.pinimg.com/videos/mc/expMp4/abc_t4.mp4', width: 640, height: 1138 }
      });

      assert.equal(candidates[0].formatId, 'V_EXP7');
      assert.equal(candidates[1].formatId, 'V_EXP6');
      assert.equal(candidates[2].formatId, 'V_EXP3');
    });
  });

  describe('Pinterest video integrity and inline delivery', () => {
    it('recovers the pin ID when pin.it redirects through Pinterest login', async () => {
      const svc = new PinterestService();
      const originalGet = axios.get;
      axios.get = async () => ({
        data: Readable.from([]),
        request: {
          res: {
            responseUrl: 'https://www.pinterest.com/login/?next=%2Fpin%2F123456789%2Fsent%2F'
          }
        }
      });

      try {
        const resolvedUrl = await svc.resolveUrl('https://pin.it/example');
        assert.equal(resolvedUrl, 'https://www.pinterest.com/pin/123456789/sent/');
        assert.equal(svc.extractPinId(resolvedUrl), '123456789');
        assert.equal(
          svc.extractPinId('https://www.pinterest.com/login/?next=%2Fpin%2F123456789%2F'),
          '123456789'
        );
      } finally {
        axios.get = originalGet;
      }
    });

    it('rejects a direct video response that ends before its Content-Length', async () => {
      const svc = new PinterestService();
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pin-truncated-test-'));
      const originalTempDir = config.download.tempDir;
      const originalGet = axios.get;
      config.download.tempDir = tmpDir;
      axios.get = async () => ({
        headers: { 'content-length': '100' },
        data: Readable.from([Buffer.from('truncated')])
      });

      try {
        await assert.rejects(
          svc._downloadDirectMp4(
            { url: 'https://v1.pinimg.com/video.mp4', durationSec: 10 },
            { title: 'Test' }
          ),
          /Incomplete Pinterest video download/
        );
        assert.deepEqual(await fs.readdir(tmpDir), []);
      } finally {
        axios.get = originalGet;
        config.download.tempDir = originalTempDir;
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('rejects a video whose probed duration is substantially shorter than Pinterest metadata', () => {
      const svc = new PinterestService();
      assert.throws(
        () => svc.assertCompleteVideoDuration(12, 20),
        /Incomplete Pinterest video \(12\.0s of 20s\)/
      );
      assert.doesNotThrow(() => svc.assertCompleteVideoDuration(19, 20));
      assert.throws(
        () => svc.assertCompleteVideoDuration(0, 20),
        /Could not verify the downloaded Pinterest video duration/
      );
    });
  });

  describe('extractMediaDescriptor', () => {
    const svc = new PinterestService();

    it('should extract standard video pin descriptor', () => {
      const desc = svc.extractMediaDescriptor({
        title: 'Origami',
        pinner: { full_name: 'Creator' },
        repin_count: 42,
        videos: {
          video_list: {
            V_720P: { url: 'https://v1.pinimg.com/videos/mc/720p/test.mp4', width: 720, height: 1280, duration: 5000 }
          }
        }
      });

      assert.equal(desc.kind, 'video');
      assert.equal(desc.candidates[0].url, 'https://v1.pinimg.com/videos/mc/720p/test.mp4');
      assert.equal(desc.metadata.title, 'Origami');
      assert.equal(desc.metadata.author, 'Creator');
      assert.equal(desc.metadata.like_count, 42);
    });

    it('should extract single video from story_pin_data', () => {
      const desc = svc.extractMediaDescriptor({
        title: 'Story Pin',
        closeup_attribution: { full_name: 'StoryAuthor' },
        story_pin_data: {
          pages: [
            {
              blocks: [
                {
                  video: {
                    video_list: {
                      V_EXP7: { url: 'https://v1.pinimg.com/videos/mc/720p/story.mp4', width: 640, height: 1138 }
                    }
                  }
                }
              ]
            }
          ]
        }
      });

      assert.equal(desc.kind, 'video');
      assert.equal(desc.candidates[0].formatId, 'V_EXP7');
      assert.equal(desc.metadata.author, 'StoryAuthor');
    });

    it('should extract image and GIF descriptors properly', () => {
      const imgDesc = svc.extractMediaDescriptor({
        title: 'Cool Art',
        images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc/art.jpg', width: 1000, height: 1500 } }
      });
      assert.equal(imgDesc.kind, 'image');
      assert.equal(imgDesc.url, 'https://i.pinimg.com/originals/aa/bb/cc/art.jpg');

      const gifDesc = svc.extractMediaDescriptor({
        title: 'Animated Gif',
        images: { orig: { url: 'https://i.pinimg.com/originals/aa/bb/cc/anim.gif', width: 500, height: 500 } }
      });
      assert.equal(gifDesc.kind, 'gif');
    });

    it('should extract carousel pin items', () => {
      const desc = svc.extractMediaDescriptor({
        title: 'Carousel Pin',
        carousel_data: {
          carousel_slots: [
            { images: { orig: { url: 'https://i.pinimg.com/originals/1.jpg' } } },
            { images: { orig: { url: 'https://i.pinimg.com/originals/2.jpg' } } }
          ]
        }
      });

      assert.equal(desc.kind, 'multi');
      assert.equal(desc.items.length, 2);
      assert.equal(desc.items[0].type, 'photo');
    });

    it('should request yt-dlp fallback for external embed pins', () => {
      const desc = svc.extractMediaDescriptor({
        title: 'Embedded Video',
        domain: 'vimeo.com',
        embed: { src: 'https://player.vimeo.com/video/111691128' }
      });

      assert.equal(desc.kind, 'fallback');
    });
  });

  describe('Pinterest download fallbacks and image limits', () => {
    it('should pass external embed URLs to yt-dlp as the fallback target', async () => {
      const svc = new PinterestService();
      const pinterestUrl = 'https://www.pinterest.com/pin/123456789/';
      const embedUrl = 'https://player.vimeo.com/video/111691128';
      svc.resolveUrl = async () => pinterestUrl;
      svc.fetchPinData = async () => ({
        domain: 'vimeo.com',
        embed: { src: embedUrl }
      });

      const result = await svc.downloadPinterestPost(pinterestUrl);

      assert.equal(result.shouldFallback, true);
      assert.equal(result.resolvedUrl, pinterestUrl);
      assert.equal(result.fallbackUrl, embedUrl);
    });

    it('should cap buffered image downloads at the configured file-size limit', async () => {
      const svc = new PinterestService();
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pin-image-test-'));
      const originalTempDir = config.download.tempDir;
      const originalAxiosGet = axios.get;
      let requestOptions;

      config.download.tempDir = tmpDir;
      axios.get = async (_url, options) => {
        requestOptions = options;
        return { data: Buffer.from('image') };
      };

      try {
        const imagePath = await svc._downloadImageFile('https://i.pinimg.com/originals/test.jpg');
        assert.equal(
          requestOptions.maxContentLength,
          config.download.maxFileSizeMB * 1024 * 1024
        );
        await fs.unlink(imagePath);
      } finally {
        axios.get = originalAxiosGet;
        config.download.tempDir = originalTempDir;
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('Pinterest inline multi-item behavior', () => {
    it('falls back to yt-dlp when Pinterest inline video validation fails', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pin-inline-fallback-test-'));
      const videoPath = path.join(tmpDir, 'pin.mp4');
      await fs.writeFile(videoPath, Buffer.from('fake video'));
      const originalPinterestDownload = videoService.downloadPinterestPost;
      const originalDownload = videoService.download;
      const originalCacheSet = cacheService.set;
      const sourceUrl = 'https://www.pinterest.com/pin/123456789/';
      const token = inlineService.createShortLink(sourceUrl);
      let fallbackUrl;
      let editedInlineMedia;
      let completeInlineEdit;
      const inlineEdit = new Promise(resolve => {
        completeInlineEdit = resolve;
      });

      videoService.downloadPinterestPost = async () => {
        throw new Error('Incomplete Pinterest video (2.0s of 19s)');
      };
      videoService.download = async url => {
        fallbackUrl = url;
        return {
          type: 'video',
          filePath: videoPath,
          width: 720,
          height: 1280,
          duration: 19,
          fileSize: 1024,
          info: { title: 'Test video', author: 'Creator', platform: 'Pinterest' }
        };
      };
      cacheService.set = () => {};

      const mockCtx = {
        callbackQuery: {
          data: `inline_dl:pin_${token}`,
          inline_message_id: `inline-pin-fallback-${Date.now()}`
        },
        from: { id: 123 },
        answerCbQuery: async () => {},
        telegram: {
          editMessageReplyMarkup: async () => {},
          sendVideo: async () => ({
            message_id: 1,
            video: { file_id: 'pinterest-inline-fallback-video' }
          }),
          editMessageMedia: async (_chatId, _messageId, _inlineMessageId, media) => {
            editedInlineMedia = media;
            completeInlineEdit();
          },
          deleteMessage: async () => {}
        }
      };

      try {
        await handleInlineDownloadCallback(mockCtx);
        const timeout = new Promise(resolve => {
          const timer = setTimeout(() => resolve('timeout'), 1500);
          timer.unref();
        });
        await Promise.race([inlineEdit, timeout]);

        assert.equal(fallbackUrl, sourceUrl);
        assert.equal(editedInlineMedia.type, 'video');
        assert.equal(editedInlineMedia.media, 'pinterest-inline-fallback-video');
      } finally {
        videoService.downloadPinterestPost = originalPinterestDownload;
        videoService.download = originalDownload;
        cacheService.set = originalCacheSet;
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('uploads Pinterest inline videos as streamable video with duration metadata', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pin-inline-video-test-'));
      const videoPath = path.join(tmpDir, 'pin.mp4');
      await fs.writeFile(videoPath, Buffer.from('fake video'));
      const originalDownload = videoService.downloadPinterestPost;
      const originalCacheSet = cacheService.set;
      const sourceUrl = 'https://www.pinterest.com/pin/123456789/';
      const token = inlineService.createShortLink(sourceUrl);
      let uploadOptions;
      let editedInlineMedia;
      let completeInlineEdit;
      const inlineEdit = new Promise(resolve => {
        completeInlineEdit = resolve;
      });

      videoService.downloadPinterestPost = async () => ({
        type: 'video',
        filePath: videoPath,
        resolvedUrl: sourceUrl,
        width: 720,
        height: 1280,
        duration: 20,
        fileSize: 1024,
        info: { title: 'Test video', author: 'Creator', platform: 'Pinterest' }
      });
      cacheService.set = () => {};

      const mockCtx = {
        callbackQuery: {
          data: `inline_dl:pin_${token}`,
          inline_message_id: `inline-pin-video-${Date.now()}`
        },
        from: { id: 123 },
        answerCbQuery: async () => {},
        telegram: {
          editMessageReplyMarkup: async () => {},
          sendVideo: async (_chatId, _video, options) => {
            uploadOptions = options;
            return { message_id: 1, video: { file_id: 'pinterest-inline-video' } };
          },
          editMessageMedia: async (_chatId, _messageId, _inlineMessageId, media) => {
            editedInlineMedia = media;
            completeInlineEdit();
          },
          deleteMessage: async () => {}
        }
      };

      try {
        await handleInlineDownloadCallback(mockCtx);
        const timeout = new Promise(resolve => {
          const timer = setTimeout(() => resolve('timeout'), 1500);
          timer.unref();
        });
        await Promise.race([inlineEdit, timeout]);

        assert.equal(uploadOptions.supports_streaming, true);
        assert.equal(uploadOptions.duration, 20);
        assert.equal(uploadOptions.width, 720);
        assert.equal(uploadOptions.height, 1280);
        assert.equal(editedInlineMedia.type, 'video');
        assert.equal(editedInlineMedia.media, 'pinterest-inline-video');
      } finally {
        videoService.downloadPinterestPost = originalDownload;
        cacheService.set = originalCacheSet;
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('should direct multi-item pins to the full-download flow instead of sending only one item', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pin-inline-test-'));
      const imagePaths = await Promise.all([0, 1].map(async index => {
        const imagePath = path.join(tmpDir, `${index}.jpg`);
        await fs.writeFile(imagePath, Buffer.from('image'));
        return imagePath;
      }));
      const originalDownload = videoService.downloadPinterestPost;
      const sourceUrl = 'https://www.pinterest.com/pin/123456789/';
      const token = inlineService.createShortLink(sourceUrl);
      let completeInlineEdit;
      let inlineEditOutcome = null;
      let editedText = '';
      let mediaEditCount = 0;
      let stagedPhotoCount = 0;
      const inlineEdit = new Promise(resolve => {
        completeInlineEdit = resolve;
      });

      videoService.downloadPinterestPost = async () => ({
        type: 'slideshow',
        resolvedUrl: sourceUrl,
        imagePaths,
        media: imagePaths.map(filePath => ({ type: 'photo', path: filePath }))
      });

      const mockCtx = {
        callbackQuery: {
          data: `inline_dl:pin_${token}`,
          inline_message_id: `inline-pin-${Date.now()}`
        },
        answerCbQuery: async () => {},
        telegram: {
          editMessageReplyMarkup: async () => {},
          editMessageText: async (_chatId, _messageId, _inlineMessageId, text) => {
            editedText = text;
            inlineEditOutcome = 'text';
            completeInlineEdit();
          },
          editMessageMedia: async () => {
            mediaEditCount++;
            inlineEditOutcome = 'media';
            completeInlineEdit();
          },
          sendPhoto: async () => {
            stagedPhotoCount++;
            return { message_id: 1, photo: [{ file_id: 'photo-id' }] };
          },
          deleteMessage: async () => {}
        }
      };

      try {
        await handleInlineDownloadCallback(mockCtx);
        const timeout = new Promise(resolve => {
          const timer = setTimeout(() => resolve('timeout'), 1500);
          timer.unref();
        });
        await Promise.race([inlineEdit, timeout]);
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(inlineEditOutcome, 'text');
        assert.match(editedText, /multiple items/i);
        assert.match(editedText, /full album/i);
        assert.equal(mediaEditCount, 0);
        assert.equal(stagedPhotoCount, 0);
        for (const imagePath of imagePaths) {
          await assert.rejects(fs.access(imagePath));
        }
      } finally {
        videoService.downloadPinterestPost = originalDownload;
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('PinterestStrategy execution', () => {
    it('should download and send video via Pinterest service and fall back to yt-dlp if requested', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pin-strat-test-'));
      const fakeVideo = path.join(tmpDir, 'video.mp4');
      await fs.writeFile(fakeVideo, Buffer.from('fake-mp4-data'));

      const origGet = cacheService.get;
      const origSet = cacheService.set;
      const origEnqueue = queueService.enqueue;
      const origReporter = queueService.createProgressReporter;
      const origPinDl = videoService.downloadPinterestPost;
      const origYtdlpDl = videoService.download;

      const sentVideos = [];
      const editedTexts = [];

      cacheService.get = () => null;
      cacheService.set = () => true;
      queueService.enqueue = async (job) => job({ signal: new AbortController().signal });
      queueService.createProgressReporter = () => ({ update: () => {}, stop: () => {} });
      videoService.downloadPinterestPost = async () => ({ shouldFallback: true, resolvedUrl: 'https://www.pinterest.com/pin/441282463481903715/' });
      videoService.download = async () => ({
        filePath: fakeVideo,
        thumbnailPath: null,
        width: 720,
        height: 1280,
        duration: 10,
        fileSize: 13,
        info: { title: 'Test Pin', author: 'Author', platform: 'Pinterest', quality: '720p HD' }
      });

      try {
        const strategy = new PinterestStrategy();
        const mockCtx = {
          chat: { id: 100, type: 'private' },
          from: { id: 200, first_name: 'Tester', username: 'tester' },
          reply: async () => ({ message_id: 300 }),
          replyWithVideo: async (file, opts) => {
            sentVideos.push({ file, opts });
            return { message_id: 301, video: { file_id: 'tg_vid_123' } };
          },
          telegram: {
            options: { apiRoot: 'http://localhost:8081' },
            editMessageText: async (_c, _m, _i, text) => editedTexts.push(text),
            deleteMessage: async () => {}
          }
        };

        await strategy.handle(mockCtx, {
          url: 'https://www.pinterest.com/pin/441282463481903715/',
          userInfo: '@tester (200)',
          originalMessageId: 10
        });

        assert.equal(sentVideos.length, 1);
        assert.ok(editedTexts.some(t => t.includes('fallback')));
      } finally {
        cacheService.get = origGet;
        cacheService.set = origSet;
        queueService.enqueue = origEnqueue;
        queueService.createProgressReporter = origReporter;
        videoService.downloadPinterestPost = origPinDl;
        videoService.download = origYtdlpDl;
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
