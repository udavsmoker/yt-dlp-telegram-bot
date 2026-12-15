const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const btchDownloader = require('btch-downloader');
const fs = require('node:fs/promises');
const videoService = require('../src/services/video.service');

describe('Social media download fallbacks', () => {
  it('recognizes all X photos when the post has no videos', () => {
    const media = videoService.getTwitterMediaItems({
      media: {
        all: [
          { id: 'photo-1', type: 'photo', url: 'https://pbs.twimg.com/media/1.jpg?name=orig' },
          { id: 'photo-2', type: 'photo', url: 'https://pbs.twimg.com/media/2.jpg?name=orig' }
        ],
        videos: []
      }
    });

    assert.deepEqual(media, [
      { type: 'photo', url: 'https://pbs.twimg.com/media/1.jpg?name=orig' },
      { type: 'photo', url: 'https://pbs.twimg.com/media/2.jpg?name=orig' }
    ]);
  });

  it('downloads every GIF from an X carousel and retries a transient FxTwitter timeout', async () => {
    const originalGet = axios.get;
    const media = [
      { id: 'gif-1', type: 'gif', url: 'https://video.twimg.com/1.mp4' },
      { id: 'gif-2', type: 'gif', url: 'https://video.twimg.com/2.mp4' },
      { id: 'gif-3', type: 'gif', url: 'https://video.twimg.com/3.mp4' }
    ];
    let apiAttempts = 0;
    let result;

    axios.get = async url => {
      if (url.startsWith('https://api.fxtwitter.com/')) {
        apiAttempts++;
        if (apiAttempts === 1) {
          const error = new Error('timeout of 10000ms exceeded');
          error.code = 'ECONNABORTED';
          throw error;
        }
        return {
          data: {
            tweet: {
              text: 'three GIFs',
              author: { name: 'Test', screen_name: 'test' },
              media: { all: media, videos: media }
            }
          }
        };
      }

      return { data: Buffer.from(url) };
    };

    try {
      result = await videoService.download('https://x.com/i/status/12345');
      assert.equal(apiAttempts, 2);
      assert.equal(result.type, 'slideshow');
      assert.deepEqual(result.media.map(item => item.type), ['video', 'video', 'video']);
      assert.equal(result.media.length, 3);
      for (let index = 0; index < result.media.length; index++) {
        assert.equal(
          await fs.readFile(result.media[index].path, 'utf8'),
          media[index].url
        );
      }
    } finally {
      axios.get = originalGet;
      await Promise.all((result?.media || []).map(item => fs.unlink(item.path).catch(() => {})));
    }
  });

  it('uses yt-dlp fallback when all direct Instagram Reel media downloads fail', async () => {
    const originalIgdl = btchDownloader.igdl;
    const originalAdapter = axios.defaults.adapter;
    btchDownloader.igdl = async () => ({
      status: true,
      result: [{ type: 'video', url: 'https://cdn.example.invalid/reel.mp4' }]
    });
    axios.defaults.adapter = async () => {
      throw new Error('simulated CDN DNS failure');
    };

    try {
      assert.deepEqual(
        await videoService.downloadInstagramPost('https://www.instagram.com/reel/test/'),
        { type: 'video', shouldFallback: true, isPhotoPostCandidate: false }
      );
    } finally {
      btchDownloader.igdl = originalIgdl;
      axios.defaults.adapter = originalAdapter;
    }
  });
});
