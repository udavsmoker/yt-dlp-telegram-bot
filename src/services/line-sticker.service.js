const fs = require('fs').promises;
const path = require('path');
const { promisify } = require('util');
const { execFile: execFileCallback } = require('child_process');
const axios = require('axios');
const config = require('../config');
const { isLineStickerUrl } = require('../utils/helpers');

const execFile = promisify(execFileCallback);
const MAX_STICKERS = 120;
const MAX_ARCHIVE_SIZE = 32 * 1024 * 1024;
const MAX_STICKER_SIZE = 512 * 1024;
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';

function extractPackageId(url) {
  if (!isLineStickerUrl(url)) return null;
  return new URL(url).pathname.match(/\/product\/(\d+)/i)?.[1] || null;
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
    if (info.hasAnimation || info.stickerResourceType !== 'STATIC') {
      throw new Error('Animated LINE sticker packs are not supported yet. This importer currently supports static packs.');
    }
    if (info.stickers.length === 0 || info.stickers.length > MAX_STICKERS) {
      throw new Error(`This LINE pack must contain between 1 and ${MAX_STICKERS} stickers.`);
    }

    const title = getPackTitle(info, sourceUrl);
    if (!title) throw new Error('LINE did not provide a sticker pack title.');

    return { ...info, title };
  }

  async _convertImage(inputPath, outputPath, imageMagickCommand) {
    const baseArgs = [
      inputPath,
      '-strip',
      '-resize', '512x512',
      '-gravity', 'center',
      '-background', 'none',
      '-extent', '512x512',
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
    const response = await axios.get(downloadUrl, {
      responseType: 'arraybuffer',
      timeout: 30000,
      maxContentLength: MAX_ARCHIVE_SIZE,
      maxBodyLength: MAX_ARCHIVE_SIZE,
      headers: {
        'User-Agent': USER_AGENT,
        'Referer': url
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
        const match = entry.match(/(?:^|\/)(\d+)@2x\.png$/i);
        if (match && !imageEntries.has(match[1])) imageEntries.set(match[1], entry);
      }

      const imageMagickCommand = await this._getImageMagickCommand();
      const stickerPaths = [];

      for (const [index, sticker] of productInfo.stickers.entries()) {
        const stickerId = String(sticker.id);
        if (!/^\d+$/.test(stickerId)) {
          throw new Error('LINE returned a sticker with an invalid identifier.');
        }

        const archiveEntry = imageEntries.get(stickerId);
        if (!archiveEntry) {
          throw new Error(`LINE sticker image ${stickerId} was missing from the pack archive.`);
        }

        const { stdout: image } = await execFile('bsdtar', ['-xOf', archivePath, '--', archiveEntry], {
          encoding: 'buffer',
          timeout: 15000,
          maxBuffer: 12 * 1024 * 1024
        });
        const inputPath = path.join(imageDir, `${stickerId}.png`);
        const outputPath = path.join(stickerDir, `${String(index + 1).padStart(3, '0')}.png`);
        await fs.writeFile(inputPath, image);
        await this._convertImage(inputPath, outputPath, imageMagickCommand);
        stickerPaths.push(outputPath);
        await onProgress(index + 1, productInfo.stickers.length);
      }

      return {
        packageId,
        title: productInfo.title,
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
module.exports.getPackTitle = getPackTitle;
