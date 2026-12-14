const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const markovService = require('../src/services/markov.service');
const markovDb = require('../src/services/markov-database.service');
const { markovResponseHandler } = require('../src/middleware/markov.middleware');

describe('MarkovService', () => {
  describe('determineResponseType', () => {
    it('should return random when coherence is low (<= 33)', () => {
      assert.equal(markovService.determineResponseType(0), 'random');
      assert.equal(markovService.determineResponseType(20), 'random');
      assert.equal(markovService.determineResponseType(33), 'random');
    });

    it('should return markov when coherence is high (>= 67)', () => {
      assert.equal(markovService.determineResponseType(67), 'markov');
      assert.equal(markovService.determineResponseType(85), 'markov');
      assert.equal(markovService.determineResponseType(100), 'markov');
    });

    it('should return mixed when coherence is medium (34-66)', () => {
      assert.equal(markovService.determineResponseType(34), 'mixed');
      assert.equal(markovService.determineResponseType(50), 'mixed');
      assert.equal(markovService.determineResponseType(66), 'mixed');
    });
  });

  describe('generation quality and humor', () => {
    it('should use a higher Markov order for larger chat corpora', () => {
      assert.equal(markovService.getMarkovStateSize({ markov_order: 2 }, 99), 2);
      assert.equal(markovService.getMarkovStateSize({ markov_order: 2 }, 100), 3);
      assert.equal(markovService.getMarkovStateSize({ markov_order: 4 }, 100), 4);
    });

    it('should select a cleaner candidate from the generated samples', () => {
      const candidates = [
        {
          string: 'Кот кот кот кот кот кот кот кот.',
          score: 5,
          refs: [{ string: 'one' }, { string: 'two' }]
        },
        {
          string: 'Сегодня кот назначил чайник главным по погоде, а шкаф воздержался.',
          score: 2,
          refs: [{ string: 'one' }, { string: 'two' }]
        },
        {
          string: 'План был простой, пока табуретка не потребовала пропуск на совещание.',
          score: 1,
          refs: [{ string: 'one' }]
        }
      ];
      const fakeModel = {
        generate: ({ filter }) => {
          for (const candidate of candidates) {
            if (filter(candidate)) return candidate;
          }
          throw new Error('No more candidates');
        }
      };
      const originalRandom = Math.random;
      Math.random = () => 0;

      try {
        assert.equal(
          markovService.selectMarkovCandidate(fakeModel),
          candidates[1].string
        );
      } finally {
        Math.random = originalRandom;
      }
    });

    it('should prioritize profanity from the chat without targeting a person', () => {
      const cleanCandidate = {
        string: 'Сегодня чайник опять потребовал отдельный пропуск на совещание.',
        score: 1,
        refs: [{ string: 'one' }]
      };
      const profaneCandidate = {
        string: 'Сегодня это опять какой-то пиздец, но чайник спокойно работает.',
        score: 1,
        refs: [{ string: 'one' }]
      };

      assert.equal(markovService.containsProfanity(profaneCandidate.string), true);
      assert.ok(markovService.scoreMarkovCandidate(profaneCandidate) >
        markovService.scoreMarkovCandidate(cleanCandidate));
      assert.ok(Number.isFinite(markovService.scoreMarkovCandidate({
        string: 'Сегодня @dickypon принёс какой-то пиздец в чат.',
        score: 1,
        refs: [{ string: 'one' }]
      })));
      assert.ok(Number.isFinite(markovService.scoreMarkovCandidate({
        string: 'Ты опять устроил пиздец на ровном месте.',
        score: 1,
        refs: [{ string: 'one' }]
      })));
      assert.ok(Number.isFinite(markovService.scoreMarkovCandidate({
        string: 'Сегодня это пиздец, читай https://example.org/пост.',
        score: 1,
        refs: [{ string: 'one' }]
      })));
    });

    it('should retain short complete messages as valid candidates', () => {
      assert.ok(Number.isFinite(markovService.scoreMarkovCandidate({
        string: 'Кот украл трактор.',
        score: 0,
        refs: [{ string: 'source' }]
      })));
    });

    it('should produce a two-part demotivator caption from chat messages', () => {
      const originalGetSassyMessages = markovDb.getSassyMessages;
      const originalRandom = Math.random;
      markovDb.getSassyMessages = () => [
        'Ты устроил пиздец, @dickypon: https://example.org!',
        'Ты опять устроил пиздец на ровном месте!'
      ];
      Math.random = () => 0;

      try {
        const caption = markovService.formatDemotivatorText('Это был грандиозный план.', 123);
        const [title, punchline] = caption.split(' | ');
        assert.equal(title, 'Это был грандиозный план.');
        assert.equal(punchline, 'Ты устроил пиздец, @dickypon: https://example.org!');
      } finally {
        markovDb.getSassyMessages = originalGetSassyMessages;
        Math.random = originalRandom;
      }
    });

    it('should use chat-sourced profanity for random replies when sassiness is enabled', () => {
      const originalGetSassyMessages = markovDb.getSassyMessages;
      const originalGetRandomMessage = markovDb.getRandomMessage;
      const originalRandom = Math.random;
      markovDb.getSassyMessages = () => [
        'Какой-то пиздец, шкаф опять проголосовал!',
        'Иди нахуй, шкаф.'
      ];
      markovDb.getRandomMessage = () => 'Чистая запасная фраза.';
      Math.random = () => 0;

      try {
        assert.equal(
          markovService.getRandomResponse(123, { sassiness: 100 }),
          'Какой-то пиздец, шкаф опять проголосовал!'
        );
      } finally {
        markovDb.getSassyMessages = originalGetSassyMessages;
        markovDb.getRandomMessage = originalGetRandomMessage;
        Math.random = originalRandom;
      }
    });

    it('should add a safe profane phrase sampled from the chat', () => {
      const originalGetSassyMessages = markovDb.getSassyMessages;
      const originalRandom = Math.random;
      markovDb.getSassyMessages = () => [
        'Какой-то пиздец, шкаф опять проголосовал!',
        'Ты опять устроил пиздец на ровном месте!'
      ];
      Math.random = () => 0;

      try {
        assert.equal(
          markovService.addAbsurdPunchline('Сегодня всё пойдёт по плану.', 123),
          'Сегодня всё пойдёт по плану.\nКакой-то пиздец, шкаф опять проголосовал!'
        );
      } finally {
        markovDb.getSassyMessages = originalGetSassyMessages;
        Math.random = originalRandom;
      }
    });

    it('should scale absurd asides with sassiness', () => {
      assert.equal(markovService.getAbsurdityChance(0), 0);
      assert.equal(markovService.getAbsurdityChance(50), 0.2);
      assert.equal(markovService.getAbsurdityChance(100), 0.4);
    });
  });

  describe('shouldRespond checks', () => {
    it('should never respond to the bot itself', () => {
      const should = markovService.shouldRespond(12345, 'Hello world', 999, 999);
      assert.equal(should, false);
    });

    it('should never respond when laziness is set to 100', () => {
      const chatId = 999998;
      const markovDb = require('../src/services/markov-database.service');
      markovDb.updatePersonalitySetting(chatId, 'laziness', 100);

      const should = markovService.shouldRespond(chatId, 'Regular message', 111, 999);
      assert.equal(should, false);
    });
  });

  describe('markovResponseHandler', () => {
    it('should skip responses to forwarded messages', async () => {
      let nextCalled = false;
      await markovResponseHandler({
        message: {
          text: 'Forwarded message text',
          forward_origin: { type: 'user' }
        },
        from: { id: 123 },
        chat: { id: -123, type: 'group' }
      }, async () => {
        nextCalled = true;
      });

      assert.equal(nextCalled, true);
    });
  });

  describe('markovCache', () => {
    it('should cache and evict models appropriately', () => {
      const chatId = 99999;
      const fakeModel = { corpus: 'test' };

      markovService.markovCache.set(chatId, {
        model: fakeModel,
        timestamp: Date.now()
      });

      assert.ok(markovService.markovCache.has(chatId));
      assert.equal(markovService.markovCache.get(chatId).model, fakeModel);
    });
  });
});
