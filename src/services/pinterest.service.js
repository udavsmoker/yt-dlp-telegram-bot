const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const { promisify } = require('util');
const { execFile: execFileCb, spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const execFile = promisify(execFileCb);
const axios = require('axios');
const config = require('../config');
const logger = require('../utils/logger');
const {
  isPinterestUrl,
  generateFilename,
  ensureDir,
  prepareThumbnail,
  generateThumbnailFromVideo,
  formatFileSize,
  formatDuration
} = require('../utils/helpers');

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const PIN_RESOURCE_URL = 'https://www.pinterest.com/resource/PinResource/get/';

class PinterestService {
  assertCompleteVideoDuration(actualDuration, expectedDuration) {
    const expected = Number(expectedDuration) || 0;
    const actual = Number(actualDuration) || 0;
    if (expected <= 0) return;
    if (actual <= 0) {
      throw new Error('Could not verify the downloaded Pinterest video duration');
    }

    const tolerance = Math.max(1.5, expected * 0.1);
    if (actual + tolerance < expected) {
      throw new Error(
        `Incomplete Pinterest video (${actual.toFixed(1)}s of ${expected}s)`
      );
    }
  }

  isPinterestUrl(url) {
    return isPinterestUrl(url);
  }

  /**
   * Extract pin ID from a Pinterest pin URL.
   * Supports /pin/123456/, /pin/slug--123456/, and /pin/<alphanumeric_id>/.
   * @param {string} url
   * @returns {string|null}
   */
  extractPinId(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      const parsed = new URL(url);
      const numericMatch = parsed.pathname.match(/\/pin\/(?:[^/]+--)?(\d+)(?:\/|$)/);
      if (numericMatch) return numericMatch[1];

      const alphaMatch = parsed.pathname.match(/\/pin\/([a-zA-Z0-9_-]+)(?:\/|$)/);
      if (alphaMatch && alphaMatch[1] !== 'sent') return alphaMatch[1];

      const redirectTarget = parsed.searchParams.get('next') || parsed.searchParams.get('url');
      if (redirectTarget) {
        const nestedTarget = new URL(redirectTarget, 'https://www.pinterest.com');
        const nestedMatch = nestedTarget.pathname.match(/\/pin\/(?:[^/]+--)?(\d+)(?:\/|$)/);
        if (nestedMatch) return nestedMatch[1];
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Resolve pin.it short links and tracking/redirect URLs to canonical pinterest.com pin URLs.
   * @param {string} url
   * @param {object} options
   * @returns {Promise<string>}
   */
  async resolveUrl(url, options = {}) {
    if (options.signal?.aborted) {
      throw new Error('DOWNLOAD_CANCELLED');
    }

    try {
      const parsed = new URL(url);
      const hostname = parsed.hostname.toLowerCase().replace(/^www\./, '');
      const needsRedirect = hostname === 'pin.it' || !this.extractPinId(url);

      if (!needsRedirect) {
        return url;
      }

      const response = await axios.get(url, {
        responseType: 'stream',
        maxRedirects: 10,
        timeout: options.timeout || 10000,
        signal: options.signal,
        headers: {
          'User-Agent': DEFAULT_UA,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });

      const resolved = response.request?.res?.responseUrl || url;
      if (response.data && typeof response.data.destroy === 'function') {
        response.data.destroy();
      }
      try {
        const resolvedUrl = new URL(resolved);
        if (/\/login\/?$/i.test(resolvedUrl.pathname)) {
          const redirectTarget = resolvedUrl.searchParams.get('next') || resolvedUrl.searchParams.get('url');
          if (redirectTarget) {
            const target = new URL(redirectTarget, 'https://www.pinterest.com');
            if (/\/pin\//i.test(target.pathname)) {
              return `https://www.pinterest.com${target.pathname}`;
            }
          }
        }
      } catch {}
      return resolved;
    } catch (error) {
      if (options.signal?.aborted || error.name === 'AbortError' || error.code === 'ERR_ABORTED') {
        throw new Error('DOWNLOAD_CANCELLED');
      }
      logger.warn(`Failed to resolve Pinterest short URL (${url}): ${error.message}`);
      return url;
    }
  }

  /**
   * Fetch raw pin JSON metadata from Pinterest PinResource API.
   * @param {string} pinId
   * @param {object} options
   * @returns {Promise<object|null>}
   */
  async fetchPinData(pinId, options = {}) {
    if (!pinId) return null;
    if (options.signal?.aborted) {
      throw new Error('DOWNLOAD_CANCELLED');
    }

    const res = await axios.get(PIN_RESOURCE_URL, {
      params: {
        data: JSON.stringify({
          options: {
            field_set_key: 'unauth_react_main_pin',
            id: pinId
          }
        })
      },
      timeout: options.timeout || 12000,
      signal: options.signal,
      headers: {
        'User-Agent': DEFAULT_UA,
        'X-Pinterest-PWS-Handler': 'www/[username].js',
        'Accept': 'application/json',
        'Referer': 'https://www.pinterest.com/'
      }
    });

    return res.data?.resource_response?.data || null;
  }

  /**
   * Fallback HTML scraper for Pinterest pin pages when PinResource fails or returns empty.
   * @param {string} url
   * @param {object} options
   * @returns {Promise<object|null>}
   */
  async fetchPinFromHtml(url, options = {}) {
    if (options.signal?.aborted) {
      throw new Error('DOWNLOAD_CANCELLED');
    }

    const res = await axios.get(url, {
      timeout: options.timeout || 12000,
      signal: options.signal,
      headers: {
        'User-Agent': DEFAULT_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });

    const html = typeof res.data === 'string' ? res.data : '';
    if (!html) return null;

    // Extract title from og:title or <title>
    const ogTitleMatch = html.match(/<meta[^>]+(?:property|name)=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
                         html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:title["']/i);
    const ogImageMatch = html.match(/<meta[^>]+(?:property|name)=["']og:image["'][^>]*content=["']([^"']+)["']/i) ||
                         html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:image["']/i);

    const mp4Matches = Array.from(new Set(html.match(/https:\/\/v\d*\.pinimg\.com\/[^"\\\s<>]+\.mp4/g) || []));
    const hlsMatches = Array.from(new Set(html.match(/https:\/\/v\d*\.pinimg\.com\/[^"\\\s<>]+\.m3u8/g) || []));
    const origImages = Array.from(new Set(html.match(/https:\/\/i\.pinimg\.com\/originals\/[^"\\\s<>]+\.(?:jpg|jpeg|png|webp|gif)/gi) || []));

    const title = ogTitleMatch ? ogTitleMatch[1].replace(/^\[Видео\]\s*«?|»?$/g, '').trim() : '';
    const thumb = ogImageMatch ? ogImageMatch[1] : (origImages[0] || null);

    if (mp4Matches.length > 0 || hlsMatches.length > 0) {
      const videoList = {};
      mp4Matches.forEach((u, idx) => {
        const isHevc = u.toLowerCase().includes('hevc');
        const is720p = u.includes('/720p/');
        const key = is720p ? 'V_720P' : (isHevc ? `V_HEVC_MP4_${idx}` : `V_MP4_${idx}`);
        videoList[key] = { url: u, width: is720p ? 720 : 0, height: is720p ? 720 : 0, thumbnail: thumb };
      });
      hlsMatches.forEach((u, idx) => {
        videoList[`V_HLS_${idx}`] = { url: u, width: 0, height: 0, thumbnail: thumb };
      });

      return {
        title,
        videos: { video_list: videoList },
        images: thumb ? { orig: { url: thumb } } : undefined
      };
    }

    const bestImg = origImages[0] || ogImageMatch?.[1];
    if (bestImg) {
      return {
        title,
        images: { orig: { url: bestImg } }
      };
    }

    return null;
  }

  /**
   * Select and order video candidates from Pinterest video_list, preferring direct H.264 MP4s.
   * @param {object} videoList
   * @returns {Array<{ formatId: string, url: string, isHls: boolean, isHevc: boolean, width: number, height: number, durationSec: number, thumbnail: string|null }>}
   */
  selectVideoCandidates(videoList) {
    if (!videoList || typeof videoList !== 'object') return [];

    const entries = [];
    for (const [formatId, info] of Object.entries(videoList)) {
      if (!info || typeof info !== 'object' || !info.url) continue;
      const url = info.url;
      const lowerKey = formatId.toLowerCase();
      const lowerUrl = url.toLowerCase();
      const isHls = lowerKey.includes('hls') || lowerUrl.includes('.m3u8');
      const isHevc = lowerKey.includes('hevc') || lowerUrl.includes('hevc');
      const width = Number(info.width) || 0;
      const height = Number(info.height) || 0;
      const area = width * height;
      const durationSec = info.duration ? Math.round(Number(info.duration) / 1000) : 0;

      // Rank preference among EXP variants: V_EXP7 > V_EXP6 > ...
      const expMatch = formatId.match(/V_EXP(\d+)/i);
      const expRank = expMatch ? parseInt(expMatch[1], 10) : 0;
      const is720p = formatId === 'V_720P' || lowerUrl.includes('/720p/');

      entries.push({
        formatId,
        url,
        isHls,
        isHevc,
        width,
        height,
        area,
        expRank,
        is720p,
        durationSec,
        thumbnail: info.thumbnail || null
      });
    }

    if (entries.length === 0) return [];

    const directH264 = entries.filter(e => !e.isHls && !e.isHevc);
    const hlsStreams = entries.filter(e => e.isHls);
    const hevcMp4s = entries.filter(e => !e.isHls && e.isHevc);

    const sortByQuality = (a, b) => {
      if (b.area !== a.area) return b.area - a.area;
      if (b.is720p !== a.is720p) return b.is720p ? 1 : -1;
      if (b.expRank !== a.expRank) return b.expRank - a.expRank;
      return 0;
    };

    directH264.sort(sortByQuality);
    hlsStreams.sort(sortByQuality);
    hevcMp4s.sort(sortByQuality);

    // If HLS reports significantly higher pixel area than the best direct H.264 MP4, prioritize HLS first
    const bestMp4Area = directH264[0]?.area || 0;
    const bestHlsArea = hlsStreams[0]?.area || 0;
    if (bestHlsArea > 0 && bestMp4Area > 0 && bestHlsArea > bestMp4Area * 1.3) {
      return [...hlsStreams, ...directH264, ...hevcMp4s];
    }

    return [...directH264, ...hlsStreams, ...hevcMp4s];
  }

  /**
   * Pick the highest-resolution image URL from a Pinterest images map.
   * @param {object} imagesObj
   * @returns {string|null}
   */
  pickBestImageUrl(imagesObj) {
    if (!imagesObj || typeof imagesObj !== 'object') return null;
    if (imagesObj.orig?.url) return imagesObj.orig.url;

    let bestUrl = null;
    let bestArea = -1;
    for (const variant of Object.values(imagesObj)) {
      if (!variant || typeof variant !== 'object' || !variant.url) continue;
      const area = (Number(variant.width) || 0) * (Number(variant.height) || 0);
      if (area > bestArea) {
        bestArea = area;
        bestUrl = variant.url;
      }
    }
    return bestUrl;
  }

  /**
   * Extract structured metadata and media descriptors from raw pin data.
   * @param {object} pinData
   * @returns {object|null}
   */
  extractMediaDescriptor(pinData) {
    if (!pinData || typeof pinData !== 'object') return null;

    const rawTitle = (
      pinData.title ||
      pinData.grid_title ||
      pinData.seo_title ||
      pinData.closeup_unified_description ||
      pinData.description ||
      ''
    ).trim();

    const title = rawTitle
      ? (rawTitle.length > 200 ? rawTitle.substring(0, 200) + '…' : rawTitle)
      : 'Pinterest Post';

    const author = (
      pinData.closeup_attribution?.full_name ||
      pinData.pinner?.full_name ||
      pinData.pinner?.username ||
      pinData.origin_pinner?.full_name ||
      'Pinterest User'
    ).trim();

    const likeCount = pinData.repin_count || pinData.aggregated_pin_data?.aggregated_stats?.saves || 0;
    const commentCount = pinData.comment_count || pinData.aggregated_pin_data?.comment_count || 0;
    const coverThumb = this.pickBestImageUrl(pinData.images);

    const metadata = {
      title,
      author,
      like_count: likeCount,
      comment_count: commentCount,
      coverThumb
    };

    // 1. Standard video pin
    if (pinData.videos?.video_list) {
      const candidates = this.selectVideoCandidates(pinData.videos.video_list);
      if (candidates.length > 0) {
        return { kind: 'video', candidates, metadata };
      }
    }

    // 2. Story / Idea Pin (can have single video, multiple videos, or mixed slides)
    if (Array.isArray(pinData.story_pin_data?.pages) && pinData.story_pin_data.pages.length > 0) {
      const storyItems = [];
      for (const page of pinData.story_pin_data.pages) {
        if (!Array.isArray(page.blocks)) continue;
        for (const block of page.blocks) {
          if (block.video?.video_list) {
            const candidates = this.selectVideoCandidates(block.video.video_list);
            if (candidates.length > 0) {
              storyItems.push({ type: 'video', candidates });
            }
          } else if (block.image?.images) {
            const imgUrl = this.pickBestImageUrl(block.image.images);
            if (imgUrl) {
              storyItems.push({ type: 'photo', url: imgUrl });
            }
          }
        }
      }

      if (storyItems.length === 1 && storyItems[0].type === 'video') {
        return { kind: 'video', candidates: storyItems[0].candidates, metadata };
      }
      if (storyItems.length > 0) {
        return { kind: 'multi', items: storyItems, metadata };
      }
    }

    // 3. External embed (e.g. Vimeo/YouTube embedded in a Pinterest pin)
    const domain = (pinData.domain || '').toLowerCase();
    if (domain && domain !== 'uploaded by user' && pinData.embed?.src) {
      return { kind: 'fallback', fallbackUrl: pinData.embed.src, metadata };
    }

    // 4. Carousel pin
    if (Array.isArray(pinData.carousel_data?.carousel_slots) && pinData.carousel_data.carousel_slots.length > 0) {
      const carouselItems = [];
      for (const slot of pinData.carousel_data.carousel_slots) {
        const imgUrl = this.pickBestImageUrl(slot.images);
        if (imgUrl) {
          carouselItems.push({ type: 'photo', url: imgUrl });
        }
      }
      if (carouselItems.length > 0) {
        return { kind: 'multi', items: carouselItems, metadata };
      }
    }

    // 5. Single image or animated GIF
    const bestImg = this.pickBestImageUrl(pinData.images) || pinData.image_large_url;
    if (bestImg) {
      if (bestImg.toLowerCase().split('?')[0].endsWith('.gif')) {
        return { kind: 'gif', url: bestImg, metadata };
      }
      return { kind: 'image', url: bestImg, metadata };
    }

    return null;
  }

  /**
   * Fetch lightweight metadata for inline query preview cards.
   * @param {string} url
   * @param {object} options
   * @returns {Promise<{ resolvedUrl: string, title: string, author: string, thumbUrl: string|null, isVideo: boolean }|null>}
   */
  async getPinInfo(url, options = {}) {
    const resolvedUrl = await this.resolveUrl(url, { ...options, timeout: options.timeout || 3000 });
    const pinId = this.extractPinId(resolvedUrl);
    if (!pinId) return null;

    let pinData = null;
    try {
      pinData = await this.fetchPinData(pinId, { ...options, timeout: options.timeout || 3000 });
    } catch {
      return null;
    }
    if (!pinData) return null;

    const descriptor = this.extractMediaDescriptor(pinData);
    if (!descriptor) return null;

    const thumbUrl = descriptor.candidates?.[0]?.thumbnail || descriptor.metadata.coverThumb || null;
    return {
      resolvedUrl,
      title: descriptor.metadata.title,
      author: descriptor.metadata.author,
      thumbUrl,
      isVideo: descriptor.kind === 'video' || descriptor.kind === 'gif'
    };
  }

  /**
   * Download content from a Pinterest URL (videos, story/idea pins, GIFs, images, carousels).
   * @param {string} url
   * @param {object} options
   * @param {Function|null} onProgress
   * @returns {Promise<object>}
   */
  async downloadPinterestPost(url, options = {}, onProgress = null) {
    if (typeof options === 'function') {
      onProgress = options;
      options = {};
    }

    const signal = options?.signal;
    if (signal?.aborted) {
      throw new Error('DOWNLOAD_CANCELLED');
    }

    await ensureDir(config.download.tempDir);

    const resolvedUrl = await this.resolveUrl(url, { signal });
    const pinId = this.extractPinId(resolvedUrl);

    logger.info(`Downloading Pinterest pin: ${resolvedUrl} (pinId: ${pinId || 'unknown'})`);

    let pinData = null;
    if (pinId) {
      try {
        pinData = await this.fetchPinData(pinId, { signal });
      } catch (apiError) {
        if (signal?.aborted || apiError.message === 'DOWNLOAD_CANCELLED') {
          throw new Error('DOWNLOAD_CANCELLED');
        }
        logger.warn(`Pinterest PinResource API failed (${apiError.message}), trying HTML fallback`);
      }
    }

    if (!pinData) {
      try {
        pinData = await this.fetchPinFromHtml(resolvedUrl, { signal });
      } catch (htmlError) {
        if (signal?.aborted || htmlError.message === 'DOWNLOAD_CANCELLED') {
          throw new Error('DOWNLOAD_CANCELLED');
        }
        logger.warn(`Pinterest HTML fallback failed: ${htmlError.message}`);
      }
    }

    if (!pinData) {
      return { shouldFallback: true, resolvedUrl };
    }

    const descriptor = this.extractMediaDescriptor(pinData);
    if (!descriptor) {
      return { shouldFallback: true, resolvedUrl };
    }

    if (descriptor.kind === 'fallback') {
      return {
        shouldFallback: true,
        resolvedUrl,
        fallbackUrl: descriptor.fallbackUrl || resolvedUrl
      };
    }

    if (descriptor.kind === 'video') {
      const result = await this._downloadVideoCandidates(descriptor.candidates, descriptor.metadata, options, onProgress);
      return { ...result, resolvedUrl };
    }

    if (descriptor.kind === 'gif') {
      const result = await this._downloadGifAsMp4(descriptor.url, descriptor.metadata, options);
      return { ...result, resolvedUrl };
    }

    if (descriptor.kind === 'image') {
      const imagePath = await this._downloadImageFile(descriptor.url, 0, options);
      const stats = await fs.stat(imagePath);
      return {
        type: 'image',
        resolvedUrl,
        imagePaths: [imagePath],
        fileSize: stats.size,
        info: {
          title: descriptor.metadata.title === 'Pinterest Post' ? null : descriptor.metadata.title,
          author: descriptor.metadata.author,
          platform: 'Pinterest',
          fileSize: formatFileSize(stats.size),
          like_count: descriptor.metadata.like_count,
          comment_count: descriptor.metadata.comment_count
        }
      };
    }

    if (descriptor.kind === 'multi') {
      const media = [];
      const imagePaths = [];
      let totalBytes = 0;

      for (let i = 0; i < descriptor.items.length; i++) {
        if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
        const item = descriptor.items[i];
        try {
          if (item.type === 'video') {
            const vidRes = await this._downloadVideoCandidates(item.candidates, descriptor.metadata, options, null);
            media.push({
              type: 'video',
              path: vidRes.filePath,
              thumbnailPath: vidRes.thumbnailPath || undefined,
              width: vidRes.width,
              height: vidRes.height,
              duration: vidRes.duration
            });
            totalBytes += vidRes.fileSize || 0;
          } else {
            const imgPath = await this._downloadImageFile(item.url, i, options);
            const stats = await fs.stat(imgPath);
            media.push({ type: 'photo', path: imgPath });
            imagePaths.push(imgPath);
            totalBytes += stats.size;
          }
        } catch (itemErr) {
          if (signal?.aborted || itemErr.message === 'DOWNLOAD_CANCELLED') {
            throw new Error('DOWNLOAD_CANCELLED');
          }
          logger.warn(`Failed to download Pinterest multi item #${i + 1}: ${itemErr.message}`);
        }
      }

      if (media.length === 0) {
        throw new Error('Failed to download media from Pinterest pin');
      }

      return {
        type: 'slideshow',
        resolvedUrl,
        media,
        imagePaths,
        fileSize: totalBytes,
        info: {
          title: descriptor.metadata.title === 'Pinterest Post' ? null : descriptor.metadata.title,
          author: descriptor.metadata.author,
          platform: 'Pinterest',
          fileSize: formatFileSize(totalBytes)
        }
      };
    }

    return { shouldFallback: true, resolvedUrl };
  }

  /**
   * Try video candidates in order (direct MP4 first, then HLS/HEVC) until one succeeds.
   */
  async _downloadVideoCandidates(candidates, metadata, options = {}, onProgress = null) {
    let lastError = null;
    for (const candidate of candidates) {
      if (options.signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
      try {
        logger.info(`Downloading Pinterest video format ${candidate.formatId} (${candidate.isHls ? 'HLS' : 'MP4'})`);
        if (candidate.isHls) {
          return await this._downloadHlsStream(candidate, metadata, options, onProgress);
        }
        return await this._downloadDirectMp4(candidate, metadata, options, onProgress);
      } catch (err) {
        if (options.signal?.aborted || err.message === 'DOWNLOAD_CANCELLED') {
          throw new Error('DOWNLOAD_CANCELLED');
        }
        lastError = err;
        logger.warn(`Pinterest candidate ${candidate.formatId} failed: ${err.message}`);
      }
    }
    throw lastError || new Error('Failed to download Pinterest video');
  }

  /**
   * Stream direct MP4 from Pinterest CDN with progress reporting and codec check.
   */
  async _downloadDirectMp4(candidate, metadata, options = {}, onProgress = null) {
    const signal = options?.signal;
    const maxSize = config.download.maxFileSizeMB * 1024 * 1024;
    const videoFilename = generateFilename('pin_video', 'mp4');
    const videoPath = path.join(config.download.tempDir, videoFilename);

    try {
      const response = await axios.get(candidate.url, {
        responseType: 'stream',
        timeout: 20000,
        maxRedirects: 5,
        signal,
        headers: {
          'User-Agent': DEFAULT_UA,
          'Referer': 'https://www.pinterest.com/',
          'Accept': '*/*'
        }
      });

      const contentLength = parseInt(response.headers['content-length'] || '0', 10);
      if (contentLength > maxSize) {
        response.data.destroy();
        throw new Error(`Video too large (${(contentLength / 1024 / 1024).toFixed(2)} MB)`);
      }

      const writer = fsSync.createWriteStream(videoPath);
      let downloadedBytes = 0;
      const startTime = Date.now();
      response.data.on('data', chunk => {
        downloadedBytes += chunk.length;
        if (downloadedBytes > maxSize) {
          response.data.destroy(new Error('Video exceeds maximum file size during download'));
          return;
        }
        if (onProgress && contentLength > 0) {
          const percent = Math.min(100, (downloadedBytes / contentLength) * 100);
          const elapsedSec = (Date.now() - startTime) / 1000;
          const speedBytes = elapsedSec > 0 ? downloadedBytes / elapsedSec : 0;
          const speed = speedBytes > 1024 * 1024
            ? `${(speedBytes / (1024 * 1024)).toFixed(2)}MiB/s`
            : `${(speedBytes / 1024).toFixed(1)}KiB/s`;
          const remBytes = Math.max(0, contentLength - downloadedBytes);
          const etaSec = speedBytes > 0 ? Math.round(remBytes / speedBytes) : 0;
          const eta = `${Math.floor(etaSec / 60)}:${String(etaSec % 60).padStart(2, '0')}`;
          onProgress({ percent, speed, eta });
        }
      });
      await pipeline(response.data, writer, ...(signal ? [{ signal }] : []));
      if (contentLength > 0 && downloadedBytes !== contentLength) {
        throw new Error(
          `Incomplete Pinterest video download (${downloadedBytes}/${contentLength} bytes)`
        );
      }

      return await this._finalizeVideoFile(videoPath, candidate, metadata, options);
    } catch (err) {
      await fs.unlink(videoPath).catch(() => {});
      throw err;
    }
  }

  /**
   * Download HLS (.m3u8) Pinterest stream via FFmpeg.
   */
  async _downloadHlsStream(candidate, metadata, options = {}, onProgress = null) {
    const signal = options?.signal;
    const videoFilename = generateFilename('pin_hls', 'mp4');
    const videoPath = path.join(config.download.tempDir, videoFilename);

    try {
      if (onProgress) {
        onProgress({ percent: 15, speed: 'HLS', eta: '0:05' });
      }

      await new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('DOWNLOAD_CANCELLED'));

        const args = [
          '-y',
          '-headers', `User-Agent: ${DEFAULT_UA}\r\nReferer: https://www.pinterest.com/\r\n`,
          '-i', candidate.url,
          '-c', 'copy',
          '-bsf:a', 'aac_adtstoasc',
          '-movflags', '+faststart',
          videoPath
        ];

        const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });

        let cleanupAbort = null;
        if (signal) {
          const onAbort = () => {
            proc.kill('SIGKILL');
            reject(new Error('DOWNLOAD_CANCELLED'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          cleanupAbort = () => signal.removeEventListener('abort', onAbort);
        }

        const timeoutId = setTimeout(() => {
          proc.kill('SIGKILL');
          reject(new Error('FFmpeg HLS download timed out'));
        }, 120000);

        proc.on('close', (code) => {
          clearTimeout(timeoutId);
          if (cleanupAbort) cleanupAbort();
          if (signal?.aborted) return reject(new Error('DOWNLOAD_CANCELLED'));
          if (code === 0) return resolve();
          reject(new Error(`FFmpeg HLS failed (code ${code}): ${stderr.slice(-200)}`));
        });

        proc.on('error', (err) => {
          clearTimeout(timeoutId);
          if (cleanupAbort) cleanupAbort();
          reject(err);
        });
      });

      if (onProgress) {
        onProgress({ percent: 100, speed: 'HLS', eta: '0:00' });
      }

      return await this._finalizeVideoFile(videoPath, candidate, metadata, options);
    } catch (err) {
      await fs.unlink(videoPath).catch(() => {});
      throw err;
    }
  }

  /**
   * Verify codec (re-encoding HEVC/VP9/AV1 to H.264), probe metadata, and prepare thumbnail.
   */
  async _finalizeVideoFile(videoPath, candidate, metadata, options = {}) {
    const signal = options?.signal;
    const maxSize = config.download.maxFileSizeMB * 1024 * 1024;

    // Ensure H.264 compatibility for Telegram clients
    try {
      const { stdout: codecStdout } = await execFile('ffprobe', [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        videoPath
      ], { encoding: 'utf8', timeout: 5000, signal });

      const codecName = (codecStdout || '').trim().toLowerCase();
      if (codecName.includes('hevc') || codecName.includes('hvc1') || codecName.includes('vp9') || codecName.includes('vp09') || codecName.includes('av1')) {
        logger.warn(`Incompatible Pinterest codec (${codecName}), re-encoding to H.264...`);
        const reencoded = videoPath.replace(/\.mp4$/, '_h264.mp4');
        await execFile('ffmpeg', [
          '-y', '-i', videoPath,
          '-c:v', 'libx264',
          '-profile:v', 'baseline',
          '-level', '4.1',
          '-preset', 'veryfast',
          '-crf', '23',
          '-c:a', 'aac',
          '-profile:a', 'aac_low',
          '-b:a', '128k',
          '-movflags', '+faststart',
          reencoded
        ], { timeout: 120000, signal });
        await fs.unlink(videoPath);
        await fs.rename(reencoded, videoPath);
      }
    } catch (codecErr) {
      if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
      logger.warn(`Pinterest codec check warning: ${codecErr.message}`);
    }

    const stats = await fs.stat(videoPath);
    if (stats.size > maxSize) {
      throw new Error(`Video exceeds Telegram limit (${(stats.size / 1024 / 1024).toFixed(2)} MB)`);
    }

    let width = candidate.width || 720;
    let height = candidate.height || 1280;
    let durationSeconds = 0;
    let probe;
    try {
      const { stdout: probeOut } = await execFile('ffprobe', [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,duration:format=duration',
        '-of', 'json',
        videoPath
      ], { encoding: 'utf8', timeout: 10000, signal });

      probe = JSON.parse(probeOut);
    } catch (probeErr) {
      if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');
      throw new Error(`Pinterest video is incomplete or invalid: ${probeErr.message}`);
    }

    const videoStream = probe.streams?.[0];
    if (!videoStream) {
      throw new Error('Pinterest download did not contain a valid video stream');
    }
    width = videoStream.width || width;
    height = videoStream.height || height;
    const streamDuration = Number(videoStream.duration);
    const formatDurationSeconds = Number(probe.format?.duration);
    const actualDuration = Number.isFinite(streamDuration) && streamDuration > 0
      ? streamDuration
      : Number.isFinite(formatDurationSeconds) && formatDurationSeconds > 0
        ? formatDurationSeconds
        : 0;
    this.assertCompleteVideoDuration(actualDuration, candidate.durationSec);
    durationSeconds = actualDuration > 0
      ? Math.floor(actualDuration)
      : candidate.durationSec || 0;

    let thumbnailPath = null;
    const thumbUrl = candidate.thumbnail || metadata.coverThumb;
    if (thumbUrl) {
      try {
        const rawThumbPath = await this._downloadImageFile(thumbUrl, 'thumb', options);
        thumbnailPath = await prepareThumbnail(rawThumbPath);
        if (thumbnailPath && thumbnailPath !== rawThumbPath) {
          await fs.unlink(rawThumbPath).catch(() => {});
        }
      } catch {
        thumbnailPath = null;
      }
    }

    if (!thumbnailPath) {
      thumbnailPath = await generateThumbnailFromVideo(videoPath);
    }

    const minDim = Math.min(width, height);
    const quality = minDim >= 1080 ? '1080p FullHD'
      : minDim >= 720 ? '720p HD'
      : `${minDim}p`;

    return {
      type: 'video',
      filePath: videoPath,
      thumbnailPath,
      width,
      height,
      duration: durationSeconds,
      fileSize: stats.size,
      info: {
        title: metadata.title === 'Pinterest Post' ? 'Pinterest Video' : metadata.title,
        author: metadata.author,
        platform: 'Pinterest',
        duration: durationSeconds > 0 ? formatDuration(durationSeconds) : 'Unknown',
        fileSize: formatFileSize(stats.size),
        quality,
        like_count: metadata.like_count,
        comment_count: metadata.comment_count
      }
    };
  }

  /**
   * Download an image file from Pinterest CDN.
   */
  async _downloadImageFile(imageUrl, index = 0, options = {}) {
    const signal = options?.signal;
    if (signal?.aborted) throw new Error('DOWNLOAD_CANCELLED');

    const cleanExt = path.extname(imageUrl.split('?')[0]).toLowerCase();
    const ext = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(cleanExt) ? cleanExt.slice(1) : 'jpg';
    const imagePath = path.join(config.download.tempDir, generateFilename(`pin_img_${index}`, ext));

    const res = await axios.get(imageUrl, {
      responseType: 'arraybuffer',
      timeout: 30000,
      signal,
      maxContentLength: config.download.maxFileSizeMB * 1024 * 1024,
      headers: {
        'User-Agent': DEFAULT_UA,
        'Referer': 'https://www.pinterest.com/',
        'Accept': 'image/*,*/*'
      }
    });

    await fs.writeFile(imagePath, res.data);
    return imagePath;
  }

  /**
   * Download animated GIF and convert to MP4 for inline Telegram playback.
   */
  async _downloadGifAsMp4(gifUrl, metadata, options = {}) {
    const signal = options?.signal;
    const gifPath = await this._downloadImageFile(gifUrl, 'gif', options);
    const mp4Path = path.join(config.download.tempDir, generateFilename('pin_gif', 'mp4'));

    try {
      await execFile('ffmpeg', [
        '-y', '-i', gifPath,
        '-movflags', '+faststart',
        '-pix_fmt', 'yuv420p',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        mp4Path
      ], { timeout: 30000, signal });

      await fs.unlink(gifPath).catch(() => {});
      return await this._finalizeVideoFile(mp4Path, { width: 0, height: 0, durationSec: 0, thumbnail: metadata.coverThumb }, metadata, options);
    } catch (err) {
      await fs.unlink(mp4Path).catch(() => {});
      if (signal?.aborted) {
        await fs.unlink(gifPath).catch(() => {});
        throw new Error('DOWNLOAD_CANCELLED');
      }
      logger.warn(`Failed to convert Pinterest GIF to MP4, falling back to image: ${err.message}`);
      const stats = await fs.stat(gifPath);
      return {
        type: 'image',
        imagePaths: [gifPath],
        fileSize: stats.size,
        info: {
          title: metadata.title === 'Pinterest Post' ? null : metadata.title,
          author: metadata.author,
          platform: 'Pinterest',
          fileSize: formatFileSize(stats.size)
        }
      };
    }
  }
}

module.exports = new PinterestService();
module.exports.PinterestService = PinterestService;
