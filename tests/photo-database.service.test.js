const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const photoDb = require('../src/services/photo-database.service');
const logger = require('../src/utils/logger');

describe('Photo database service', () => {
  it('should retain the 1000 newest photos per chat', () => {
    const previousDb = photoDb.db;
    const memoryDb = new Database(':memory:');
    const originalDateNow = Date.now;
    const originalDebug = logger.debug;
    let timestamp = 0;

    memoryDb.exec(`
      CREATE TABLE photos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        file_unique_id TEXT NOT NULL,
        file_path TEXT,
        width INTEGER,
        height INTEGER,
        file_size INTEGER,
        message_id INTEGER,
        timestamp INTEGER NOT NULL,
        has_caption INTEGER DEFAULT 0,
        caption TEXT
      )
    `);
    photoDb.db = memoryDb;
    Date.now = () => ++timestamp;
    logger.debug = () => {};

    try {
      for (let messageId = 1; messageId <= 1001; messageId++) {
        photoDb.savePhoto('-100123', '456', [{
          file_id: `file-${messageId}`,
          file_unique_id: `unique-${messageId}`,
          width: 100,
          height: 100,
          file_size: 1000
        }], messageId);
      }

      assert.equal(photoDb.getPhotoCount('-100123'), 1000);
      assert.equal(photoDb.getPhotoByMessageId('-100123', 1), null);
      assert.equal(photoDb.getPhotoByMessageId('-100123', 1001).file_id, 'file-1001');
    } finally {
      Date.now = originalDateNow;
      logger.debug = originalDebug;
      memoryDb.close();
      photoDb.db = previousDb;
    }
  });
});
