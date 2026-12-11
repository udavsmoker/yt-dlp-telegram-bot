const fs = require('fs').promises;
const path = require('path');
const { promisify } = require('util');
const { execFile: execFileCallback } = require('child_process');
const axios = require('axios');
const config = require('../config');
const { isLineEmojiUrl, isLineStickerUrl } = require('../utils/helpers');

const execFile = promisify(execFileCallback);
const MAX_STICKERS = 120;
const MAX_ARCHIVE_SIZE = 32 * 1024 * 1024;
const MAX_STICKER_SIZE = 512 * 1024;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';

function extractPackageId(url) {
  if (!isLineStickerUrl(url)) return null;
  return new URL(url).pathname.match(/\/product\/(\d+)/i)?.[1] || null;
}

function extractEmojiPackageId(url) {
  if (!isLineEmojiUrl(url)) return null;
  return new URL(url).pathname.match(/\/product\/([a-f0-9]{24})/i)?.[1] || null;
}

function decodeHtmlEntities(text) {
  return text.replace(/&(?:amp|quot|apos|#39|lt|gt);|&#(?:x([0-9a-f]+)|(\d+));/gi, entity => {
    const namedEntities = {
      '&amp;': '&',
      '&quot;': '"',
      '&apos;': "'",
      '&#39;': "'",
      '&lt;': '<',
      '&gt;': '>'
    };
    const named = namedEntities[entity.toLowerCase()];
    if (named) return named;
    const codePoint = entity.toLowerCase().startsWith('&#x')
      ? parseInt(entity.slice(3, -1), 16)
      : parseInt(entity.slice(2, -1), 10);
    return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : entity;
  });
}

function getEmojiPackTitle(html, packageId) {
  const metaTags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metaTags) {
    const property = tag.match(/\bproperty=["']og:title["']/i);
    const content = tag.match(/\bcontent=["']([^"']+)["']/i);
    if (!property || !content) continue;

    const title = decodeHtmlEntities(content[1])
      .replace(/\s*[–-]\s*LINE Emoji(?:\s*\|\s*LINE STORE)?\s*$/i, '')
      .trim();
    if (title) return title.slice(0, 64);
  }
  return `LINE Emoji ${packageId}`;
}

function getPackTitle(productInfo, url) {
  const locale = new URL(url).pathname.match(/\/([a-z]{2}(?:-[a-z]{2,4})?)\/?$/i)?.[1]?.toLowerCase();
  const titles = productInfo.title;
  if (typeof titles === 'string') return titles.trim();
  if (!titles || typeof titles !== 'object') return '';

  const localizedTitle = Object.entries(titles)
    .find(([language]) => language.toLowerCase() === locale)?.[1];
  return localizedTitle ||
    titles.en ||
    Object.values(titles).find(title => typeof title === 'string' && title.trim()) ||
    '';
}

class LineStickerService {
  constructor() {
    this.imageMagickCommand = null;
  }

  async _getImageMagickCommand() {
    if (this.imageMagickCommand) return this.imageMagickCommand;

    try {
      await execFile('magick', ['-version'], { timeout: 5000, maxBuffer: 1024 * 1024 });
      this.imageMagickCommand = 'magick';
      return this.imageMagickCommand;
    } catch {
      try {
        await execFile('convert', ['-version'], { timeout: 5000, maxBuffer: 1024 * 1024 });
        this.imageMagickCommand = 'convert';
        return this.imageMagickCommand;
      } catch {
        throw new Error('ImageMagick is required to convert LINE sticker images.');
      }
    }
  }

  async _fetchProductInfo(packageId, sourceUrl) {
    const url = `https://stickershop.line-scdn.net/stickershop/v1/product/${packageId}/iphone/productInfo.meta`;
    const response = await axios.get(url, {
      timeout: 15000,
      maxContentLength: 1024 * 1024,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/json'
      }
    });

    const info = response.data;
    if (!info || String(info.packageId) !== packageId || !Array.isArray(info.stickers)) {
      throw new Error('LINE returned invalid sticker pack metadata.');
    }
    const resourceType = typeof info.stickerResourceType === 'string'
      ? info.stickerResourceType.toUpperCase()
      : null;
    if (info.hasAnimation === true || (resourceType && resourceType !== 'STATIC')) {
      throw new Error('Animated LINE sticker packs are not supported yet. This importer currently supports static packs.');
    }
    if (info.stickers.length === 0 || info.stickers.length > MAX_STICKERS) {
      throw new Error(`This LINE pack must contain between 1 and ${MAX_STICKERS} stickers.`);
    }

    const title = getPackTitle(info, sourceUrl);
    if (!title) throw new Error('LINE did not provide a sticker pack title.');

    return { ...info, title };
  }

  async _fetchEmojiProductInfo(packageId, sourceUrl) {
    const metadataUrl = `https://stickershop.line-scdn.net/sticonshop/v1/sticon/${packageId}/iphone/meta.json`;
    const { data: metadata } = await axios.get(metadataUrl, {
      timeout: 15000,
      maxContentLength: 1024 * 1024,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/json'
      }
    });

    if (!metadata || String(metadata.productId).toLowerCase() !== packageId.toLowerCase() ||
        !Array.isArray(metadata.orders)) {
      throw new Error('LINE returned invalid emoji pack metadata.');
    }
    if (metadata.orders.length === 0 || metadata.orders.length > MAX_STICKERS) {
      throw new Error(`This LINE emoji pack must contain between 1 and ${MAX_STICKERS} emoji.`);
    }

    const orderIds = metadata.orders.map(order => String(order));
    if (orderIds.some(order => !/^\d{3}$/.test(order)) || new Set(orderIds).size !== orderIds.length) {
      throw new Error('LINE returned invalid emoji identifiers.');
    }

    const { data: page } = await axios.get(sourceUrl, {
      timeout: 15000,
      maxContentLength: 2 * 1024 * 1024,
      responseType: 'text',
      headers: { 'User-Agent': USER_AGENT }
    });

    return {
      packageId,
      title: getEmojiPackTitle(page, packageId),
      orderIds
    };
  }

  async _convertImage(inputPath, outputPath, imageMagickCommand, outputSize = 512) {
    const baseArgs = [
      inputPath,
      '-strip',
      '-resize', `${outputSize}x${outputSize}`,
      '-gravity', 'center',
      '-background', 'none',
      '-extent', `${outputSize}x${outputSize}`,
      '-define', 'png:compression-level=9'
    ];

    await execFile(imageMagickCommand, [
      ...baseArgs,
      outputPath
    ], { timeout: 30000, maxBuffer: 1024 * 1024 });

    let stat = await fs.stat(outputPath);
    if (stat.size > MAX_STICKER_SIZE) {
      await execFile(imageMagickCommand, [
        ...baseArgs,
        '-colors', '256',
        outputPath
      ], { timeout: 30000, maxBuffer: 1024 * 1024 });
      stat = await fs.stat(outputPath);
    }

    if (stat.size > MAX_STICKER_SIZE) {
      throw new Error(`Converted sticker exceeds Telegram's 512 KB limit: ${path.basename(inputPath)}`);
    }
  }

  async downloadAndConvert(url, onProgress = () => {}) {
    const packageId = extractPackageId(url);
    if (!packageId) {
      throw new Error('Send a valid LINE sticker product link, such as https://store.line.me/stickershop/product/3949828/en.');
    }

    const productInfo = await this._fetchProductInfo(packageId, url);
    const downloadUrl = `https://stickershop.line-scdn.net/stickershop/v1/product/${packageId}/iphone/stickers@2x.zip`;
    return this._downloadAndConvertArchive({
      packageId,
      title: productInfo.title,
      itemIds: productInfo.stickers.map(sticker => String(sticker.id)),
      downloadUrl,
      sourceUrl: url,
      imagePattern: /(?:^|\/)(\d+)@2x\.png$/i,
      outputSize: 512,
      onProgress
    });
  }

  async downloadEmojiAndConvert(url, { outputSize = 512, onProgress = () => {} } = {}) {
    const packageId = extractEmojiPackageId(url);
    if (!packageId) {
      throw new Error('Send a valid LINE emoji product link, such as https://store.line.me/emojishop/product/5bfcd6af040ab139c41b2df9/en.');
    }

    const productInfo = await this._fetchEmojiProductInfo(packageId, url);
    const downloadUrl = `https://stickershop.line-scdn.net/sticonshop/v1/${packageId}/sticon/iphone/package.zip`;
    return this._downloadAndConvertArchive({
      packageId,
      title: productInfo.title,
      itemIds: productInfo.orderIds,
      downloadUrl,
      sourceUrl: url,
      imagePattern: /(?:^|\/)(\d{3})\.png$/i,
      outputSize,
      onProgress
    });
  }

  async _downloadAndConvertArchive({ packageId, title, itemIds, downloadUrl, sourceUrl, imagePattern, outputSize, onProgress }) {
    const response = await axios.get(downloadUrl, {
      responseType: 'arraybuffer',
      timeout: 30000,
      maxContentLength: MAX_ARCHIVE_SIZE,
      maxBodyLength: MAX_ARCHIVE_SIZE,
      headers: {
        'User-Agent': USER_AGENT,
        'Referer': sourceUrl
      }
    });

    const archive = Buffer.from(response.data);
    if (archive.length === 0 || archive.length > MAX_ARCHIVE_SIZE) {
      throw new Error('LINE sticker archive is empty or larger than 32 MB.');
    }

    await fs.mkdir(config.download.tempDir, { recursive: true });
    const workDir = await fs.mkdtemp(path.join(config.download.tempDir, 'line-sticker-'));

    try {
      const archivePath = path.join(workDir, 'stickers.zip');
      const imageDir = path.join(workDir, 'images');
      const stickerDir = path.join(workDir, 'converted');
      await Promise.all([
        fs.mkdir(imageDir),
        fs.mkdir(stickerDir)
      ]);
      await fs.writeFile(archivePath, archive);

      const { stdout: listing } = await execFile('bsdtar', ['-tf', archivePath], {
        encoding: 'utf8',
        timeout: 15000,
        maxBuffer: 4 * 1024 * 1024
      });
      const imageEntries = new Map();
      for (const entry of listing.split(/\r?\n/)) {
        const match = entry.match(imagePattern);
        if (match && !imageEntries.has(match[1])) imageEntries.set(match[1], entry);
      }

      const imageMagickCommand = await this._getImageMagickCommand();
      const stickerPaths = [];

      for (const [index, stickerId] of itemIds.entries()) {
        const archiveEntry = imageEntries.get(stickerId);
        if (!archiveEntry) {
          throw new Error(`LINE sticker or emoji image ${stickerId} was missing from the pack archive.`);
        }

        const { stdout: image } = await execFile('bsdtar', ['-xOf', archivePath, '--', archiveEntry], {
          encoding: 'buffer',
          timeout: 15000,
          maxBuffer: 12 * 1024 * 1024
        });
        const inputPath = path.join(imageDir, `${stickerId}.png`);
        const outputPath = path.join(stickerDir, `${String(index + 1).padStart(3, '0')}.png`);
        await fs.writeFile(inputPath, image);
        await this._convertImage(inputPath, outputPath, imageMagickCommand, outputSize);
        stickerPaths.push(outputPath);
        await onProgress(index + 1, itemIds.length);
      }

      return {
        packageId,
        title,
        stickerPaths,
        cleanup: () => fs.rm(workDir, { recursive: true, force: true })
      };
    } catch (error) {
      await fs.rm(workDir, { recursive: true, force: true });
      throw error;
    }
  }
}

module.exports = new LineStickerService();
module.exports.LineStickerService = LineStickerService;
module.exports.extractPackageId = extractPackageId;
module.exports.extractEmojiPackageId = extractEmojiPackageId;
module.exports.getPackTitle = getPackTitle;
