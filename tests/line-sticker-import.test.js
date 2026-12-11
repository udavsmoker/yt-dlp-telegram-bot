const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const axios = require('axios');
const lineStickerService = require('../src/services/line-sticker.service');
const handleLineStickerImport = require('../src/handlers/line-sticker-import.handler');

function deferred() {
  let resolve;
  const promise = new Promise(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function createStickerFixtures(count) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'line-sticker-tests-'));
  const paths = Array.from({ length: count }, (_, index) =>
    path.join(directory, `sticker-${index + 1}.png`)
  );
  await Promise.all(paths.map(filePath => fs.writeFile(filePath, Buffer.from('test sticker'))));
  return {
    paths,
    cleanup: () => fs.rm(directory, { recursive: true, force: true })
  };
}

function mockStickerUploads(userId, onUpload) {
  const originalFetch = global.fetch;
  let uploadCount = 0;

  global.fetch = async (url, options) => {
    assert.equal(String(url), 'http://127.0.0.1:8081/bottest-token/uploadStickerFile');
    assert.equal(options.method, 'POST');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.body.get('user_id'), String(userId));
    assert.equal(options.body.get('sticker_format'), 'static');

    const file = options.body.get('sticker');
    assert.ok(file instanceof Blob);
    assert.equal(file.type, 'image/png');
    uploadCount++;
    await onUpload?.(uploadCount, file);

    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { file_id: `telegram-file-${uploadCount}` } })
    };
  };

  return {
    restore: () => { global.fetch = originalFetch; },
    get uploadCount() { return uploadCount; }
  };
}

describe('LINE sticker imports', () => {
  it('extracts package IDs only from supported product URLs', () => {
    assert.equal(
      lineStickerService.extractPackageId('https://store.line.me/stickershop/product/3949828/en'),
      '3949828'
    );
    assert.equal(lineStickerService.extractPackageId('https://store.line.me/stickershop/product/abc/en'), null);
    assert.equal(lineStickerService.extractPackageId('https://evil.test/stickershop/product/3949828/en'), null);
    assert.equal(
      lineStickerService.extractEmojiPackageId('https://store.line.me/emojishop/product/5bfcd6af040ab139c41b2df9/en'),
      '5bfcd6af040ab139c41b2df9'
    );
    assert.equal(lineStickerService.extractEmojiPackageId('https://store.line.me/emojishop/product/3949828/en'), null);
  });

  it('uses the requested locale when selecting a LINE pack title', () => {
    const productInfo = {
      title: { en: 'English title', ja: '日本語タイトル', 'zh-Hant': '繁體中文標題' }
    };

    assert.equal(
      lineStickerService.getPackTitle(productInfo, 'https://store.line.me/stickershop/product/3949828/ja'),
      '日本語タイトル'
    );
    assert.equal(
      lineStickerService.getPackTitle(productInfo, 'https://store.line.me/stickershop/product/3949828/zh-Hant'),
      '繁體中文標題'
    );
  });

  it('accepts legacy LINE metadata without animation flags but rejects explicitly animated packs', async () => {
    const originalGet = axios.get;
    const sourceUrl = 'https://store.line.me/stickershop/product/1117652/en';
    const baseMetadata = {
      packageId: '1117652',
      title: { en: 'Nhilistic Girlfriend' },
      stickers: [{ id: 4806600 }]
    };

    try {
      axios.get = async () => ({ data: baseMetadata });
      const pack = await lineStickerService._fetchProductInfo('1117652', sourceUrl);
      assert.equal(pack.title, 'Nhilistic Girlfriend');

      axios.get = async () => ({
        data: { ...baseMetadata, hasAnimation: true, stickerResourceType: 'ANIMATION' }
      });
      await assert.rejects(
        lineStickerService._fetchProductInfo('1117652', sourceUrl),
        /Animated LINE sticker packs are not supported/
      );
    } finally {
      axios.get = originalGet;
    }
  });

  it('loads LINE emoji metadata and resolves the pack title from the store page', async () => {
    const originalGet = axios.get;
    const packageId = '5bfcd6af040ab139c41b2df9';
    const sourceUrl = `https://store.line.me/emojishop/product/${packageId}/en`;

    try {
      axios.get = async url => {
        if (url.endsWith('/meta.json')) {
          return {
            data: {
              productId: packageId,
              orders: ['001', '002'],
              altTexts: { '001': 'emoji', '002': 'emoji' }
            }
          };
        }
        return {
          data: '<meta property="og:title" content="Dog girls Emoji – LINE Emoji | LINE STORE">'
        };
      };

      const pack = await lineStickerService._fetchEmojiProductInfo(packageId, sourceUrl);
      assert.equal(pack.title, 'Dog girls Emoji');
      assert.deepEqual(pack.orderIds, ['001', '002']);
    } finally {
      axios.get = originalGet;
    }
  });

  it('offers emoji import types and creates regular or Premium custom emoji sets', async () => {
    const originalDownloadEmojiAndConvert = lineStickerService.downloadEmojiAndConvert;
    const packageId = '5bfcd6af040ab139c41b2df9';
    const sourceUrl = `https://store.line.me/emojishop/product/${packageId}/en`;
    const conversionSizes = [];
    const fixtures = await createStickerFixtures(1);
    let activeUploadMock;

    lineStickerService.downloadEmojiAndConvert = async (url, options) => {
      assert.equal(url, sourceUrl);
      conversionSizes.push(options.outputSize);
      return {
        packageId,
        title: 'Dog girls Emoji',
        stickerPaths: fixtures.paths,
        cleanup: async () => {}
      };
    };

    const runChoice = async (choice, userId, expectedStickerType, expectedSize) => {
      const finalStatus = deferred();
      let createRequest;
      const ctx = {
        callbackQuery: {
          data: `lineemoji:${choice}:${packageId}:${userId}`,
          message: { message_id: userId + 1 }
        },
        chat: { id: userId + 2 },
        from: { id: userId },
        answerCbQuery: async () => {},
        botInfo: { username: 'test_sticker_bot' },
        telegram: {
          token: 'test-token',
          options: {
            apiRoot: 'http://127.0.0.1:8081',
            apiMode: 'bot',
            testEnv: false
          },
          callApi: async (method, payload) => {
            if (method === 'editMessageText') {
              if (payload.text.startsWith('✅ Imported')) finalStatus.resolve(payload.text);
              return true;
            }
            if (method === 'createNewStickerSet') {
              createRequest = payload;
              return true;
            }
            throw new Error(`Unexpected Telegram API method: ${method}`);
          }
        }
      };
      activeUploadMock = mockStickerUploads(userId, async () => {});

      try {
        await handleLineStickerImport.handleEmojiImportChoice(ctx);
        const statusText = await finalStatus.promise;
        assert.equal(createRequest.sticker_type, expectedStickerType);
        assert.equal(createRequest.stickers.length, 1);
        assert.equal(createRequest.stickers[0].format, 'static');
        assert.equal(conversionSizes.at(-1), expectedSize);
        assert.match(statusText, expectedStickerType === 'custom_emoji' ? /custom emoji/ : /stickers/);
      } finally {
        activeUploadMock.restore();
      }
    };

    try {
      let selectionText;
      let selectionMarkup;
      await handleLineStickerImport({
        message: { text: sourceUrl },
        from: { id: 7100 },
        chat: { id: 7101 },
        reply: async (text, options) => {
          selectionText = text;
          selectionMarkup = options.reply_markup.inline_keyboard[0];
          return { message_id: 7102 };
        }
      });

      assert.match(selectionText, /Premium users/);
      assert.match(selectionMarkup[0].text, /sticker pack/);
      assert.match(selectionMarkup[1].text, /custom emoji \(Premium\)/);
      assert.ok(selectionMarkup.every(button => button.callback_data.length <= 64));

      let accessDenied;
      await handleLineStickerImport.handleEmojiImportChoice({
        callbackQuery: { data: selectionMarkup[0].callback_data },
        from: { id: 7102 },
        answerCbQuery: async (text, options) => { accessDenied = { text, options }; }
      });
      assert.match(accessDenied.text, /Only the person who sent/);
      assert.equal(accessDenied.options.show_alert, true);

      await runChoice('sticker', 7103, 'regular', 512);
      await runChoice('custom', 7104, 'custom_emoji', 100);
    } finally {
      activeUploadMock?.restore();
      lineStickerService.downloadEmojiAndConvert = originalDownloadEmojiAndConvert;
      await fixtures.cleanup();
    }
  });

  it('imports a LINE link into a Telegram sticker set', async () => {
    const originalDownloadAndConvert = lineStickerService.downloadAndConvert;
    const fixtures = await createStickerFixtures(2);
    const stickerPaths = fixtures.paths;
    let cleaned = false;
    let createRequest;
    const editedMessages = [];
    const uploadedFiles = [];
    const uploadStarted = deferred();
    const releaseUpload = deferred();
    const finalStatus = deferred();
    const cleanupDone = deferred();

    lineStickerService.downloadAndConvert = async (_url, onProgress) => {
      await onProgress(2, 2);
      return {
        packageId: '3949828',
        title: 'Dog girls sticker EN',
        stickerPaths,
        cleanup: async () => {
          cleaned = true;
          cleanupDone.resolve();
        }
      };
    };

    const ctx = {
      message: {
        text: 'https://store.line.me/stickershop/product/3949828/en',
        message_id: 7000
      },
      chat: { id: 7001 },
      from: { id: 7002 },
      botInfo: { username: 'test_sticker_bot' },
      reply: async text => ({ message_id: 7003, text }),
      telegram: {
        token: 'test-token',
        options: {
          apiRoot: 'http://127.0.0.1:8081',
          apiMode: 'bot',
          testEnv: false
        },
        callApi: async (method, payload) => {
          if (method === 'editMessageText') {
            editedMessages.push(payload.text);
            if (payload.text.startsWith('✅ Imported')) finalStatus.resolve();
            return true;
          }
          if (method === 'createNewStickerSet') {
            createRequest = {
              ownerId: payload.user_id,
              name: payload.name,
              title: payload.title,
              payload: { stickers: payload.stickers }
            };
            return true;
          }
          if (method === 'addStickerToSet') {
            throw new Error('Unexpected sticker add');
          }
          throw new Error(`Unexpected Telegram API method: ${method}`);
        }
      }
    };

    const uploadMock = mockStickerUploads(ctx.from.id, async (uploadCount, file) => {
      uploadedFiles.push({
        ownerId: ctx.from.id,
        file,
        format: 'static'
      });
      if (uploadCount === 1) {
        uploadStarted.resolve();
        await releaseUpload.promise;
      }
    });

    try {
      const handlerPromise = handleLineStickerImport(ctx);
      await uploadStarted.promise;

      const handlerReturned = await Promise.race([
        handlerPromise.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 100))
      ]);

      let duplicateReply;
      await handleLineStickerImport({
        ...ctx,
        reply: async text => {
          duplicateReply = text;
          return { message_id: 7004 };
        }
      });

      releaseUpload.resolve();
      await handlerPromise;
      await finalStatus.promise;
      await cleanupDone.promise;

      assert.equal(createRequest.ownerId, ctx.from.id);
      assert.equal(createRequest.title, 'Dog girls sticker EN');
      assert.match(createRequest.name, /^line3949828_[a-f0-9]{6}_by_test_sticker_bot$/);
      assert.equal(createRequest.payload.stickers.length, 2);
      assert.equal(uploadedFiles.length, 2);
      assert.ok(uploadedFiles.every(file => file.ownerId === ctx.from.id && file.format === 'static'));
      assert.deepEqual(createRequest.payload.stickers.map(sticker => sticker.sticker), ['telegram-file-1', 'telegram-file-2']);
      assert.deepEqual(createRequest.payload.stickers.map(sticker => sticker.format), ['static', 'static']);
      assert.deepEqual(createRequest.payload.stickers.map(sticker => sticker.emoji_list), [['🙂'], ['🙂']]);
      assert.ok(editedMessages.some(text => text.includes(`https://t.me/addstickers/${createRequest.name}`)));
      assert.ok(editedMessages.includes('📤 Uploading LINE stickers to Telegram: 1/2'));
      assert.match(duplicateReply, /already in progress/);
      assert.equal(handlerReturned, true, 'the Telegram update handler should return before sticker uploads finish');
      assert.equal(cleaned, true);
    } finally {
      releaseUpload.resolve();
      uploadMock.restore();
      lineStickerService.downloadAndConvert = originalDownloadAndConvert;
      await fixtures.cleanup();
    }
  });

  it('accepts /importline URLs and shows Telegram API errors to the user', async () => {
    const originalDownloadAndConvert = lineStickerService.downloadAndConvert;
    const fixtures = await createStickerFixtures(1);
    let cleaned = false;
    let finalMessage = '';
    const finalStatus = deferred();
    const cleanupDone = deferred();

    lineStickerService.downloadAndConvert = async () => ({
      packageId: '3949828',
      title: 'Dog girls sticker EN',
      stickerPaths: fixtures.paths,
      cleanup: async () => {
        cleaned = true;
        cleanupDone.resolve();
      }
    });

    const ctx = {
      message: { text: '/importline https://store.line.me/stickershop/product/3949828/en' },
      chat: { id: 7004 },
      from: { id: 7005 },
      botInfo: { username: 'test_sticker_bot' },
      reply: async () => ({ message_id: 7006 }),
      telegram: {
        token: 'test-token',
        options: {
          apiRoot: 'http://127.0.0.1:8081',
          apiMode: 'bot',
          testEnv: false
        },
        callApi: async (method, payload) => {
          if (method === 'editMessageText') {
            finalMessage = payload.text;
            if (payload.text.startsWith('❌ Could not import')) finalStatus.resolve();
            return true;
          }
          if (method === 'createNewStickerSet') throw new Error('Telegram rejected sticker set');
          throw new Error(`Unexpected Telegram API method: ${method}`);
        }
      }
    };

    const uploadMock = mockStickerUploads(ctx.from.id, async () => {});

    try {
      await handleLineStickerImport(ctx);
      await finalStatus.promise;
      await cleanupDone.promise;

      assert.match(finalMessage, /Telegram rejected sticker set/);
      assert.equal(cleaned, true);
    } finally {
      uploadMock.restore();
      lineStickerService.downloadAndConvert = originalDownloadAndConvert;
      await fixtures.cleanup();
    }
  });
});
