const Markov = require('markov-strings').default;
const markovDb = require('./markov-database.service');
const logger = require('../utils/logger');

const PROFANITY_PATTERN = /(?:^|[^\p{L}\p{N}_])(?:бля\p{L}*|пизд\p{L}*|ху[йеяиюё]\p{L}*|(?:за|на|вы|про|от|до|при|по|у|съ|въ|под|раз)?еб\p{L}*|ёб\p{L}*|оху\p{L}*|говн\p{L}*|дерьм\p{L}*|сран\p{L}*|муда\p{L}*|залуп\p{L}*|нахуй|похуй|хер\p{L}*|fuck\p{L}*|shit\p{L}*|damn\p{L}*|bullshit)(?=$|[^\p{L}\p{N}_])/iu;

class MarkovService {
  constructor() {
    this.markovCache = new Map(); // Cache Markov models per chat
    this.cacheExpiry = 10 * 60 * 1000; // 10 minutes
    this.lastBotMessageTime = new Map(); // Track last bot message per chat
  }

  // Generate response based on personality settings
  async generateResponse(chatId, inputText = '', botUserId = null) {
    try {
      const settings = markovDb.getPersonalitySettings(chatId);
      const messageCount = markovDb.getMessageCount(chatId);

      // Need at least 20 messages to generate anything useful
      if (messageCount < 20) {
        logger.info(`Not enough messages in chat ${chatId} (${messageCount}/20)`);
        return null;
      }

      // Decide response type based on coherence setting
      const responseType = this.determineResponseType(settings.coherence);

      let response = null;

      if (responseType === 'random') {
        response = this.getRandomResponse(chatId, settings);
      } else if (responseType === 'markov') {
        response = await this.getMarkovResponse(chatId, inputText, settings);
      } else if (responseType === 'mixed') {
        // 50/50 chance between random and Markov
        if (Math.random() < 0.5) {
          response = this.getRandomResponse(chatId, settings);
        } else {
          response = await this.getMarkovResponse(chatId, inputText, settings);
        }
      }

      if (response && Math.random() < this.getAbsurdityChance(settings.sassiness)) {
        response = this.addAbsurdPunchline(response, chatId);
      }

      // Filter out bot's own responses if we have the bot user ID
      if (response && botUserId && response.includes(`@${botUserId}`)) {
        logger.info('Filtered out bot\'s own message');
        return null;
      }

      return response;
    } catch (error) {
      logger.error(`Error generating response: ${error.message}`);
      return null;
    }
  }

  // Determine response type based on coherence setting
  determineResponseType(coherence) {
    if (coherence <= 33) return 'random';
    if (coherence >= 67) return 'markov';
    return 'mixed';
  }

  getMarkovStateSize(settings, messageCount) {
    const configuredOrder = Number(settings.markov_order);
    const order = Number.isFinite(configuredOrder)
      ? Math.max(2, Math.min(4, Math.trunc(configuredOrder)))
      : 2;
    return messageCount >= 100 ? Math.max(3, order) : order;
  }

  scoreMarkovCandidate(candidate) {
    const text = typeof candidate?.string === 'string' ? candidate.string.trim() : '';
    const words = text.match(/\S+/gu) || [];
    const contentWords = text.match(/[\p{L}\p{N}]{3,}/gu) || [];
    const hasProfanity = PROFANITY_PATTERN.test(text);

    if (
      text.length > 200 ||
      words.length < 3 ||
      words.length > 24
    ) {
      return Number.NEGATIVE_INFINITY;
    }

    const uniqueWords = new Set(contentWords.map(word => word.toLocaleLowerCase()));
    const repeatedWords = contentWords.length - uniqueWords.size;
    const wordLengthScore = Math.max(-2, 3 - Math.abs(words.length - 10) * 0.25);
    const completeSentenceScore = /[.!?…]["'»)\]]?$/u.test(text) ? 1 : 0;
    const recombinationScore = (candidate.refs?.length || 0) > 1 ? 1.5 : 0;
    const profanityScore = hasProfanity ? 2.5 : 0;
    const transitionScore = Math.min(
      Math.log1p(Math.max(0, Number(candidate.score) || 0)),
      2
    ) * 0.25;

    return wordLengthScore + completeSentenceScore + recombinationScore +
      profanityScore + transitionScore - repeatedWords * 1.25;
  }

  normalizeMarkovCandidate(text) {
    const normalized = text.trim().replace(/\s+/gu, ' ');
    return /[.!?…]["'»)\]]?$/u.test(normalized) ? normalized : `${normalized}.`;
  }

  selectMarkovCandidate(markov) {
    const collectCandidates = requireOriginalCombination => {
      const candidates = [];

      try {
        markov.generate({
          maxTries: 60,
          filter: candidate => {
            const score = this.scoreMarkovCandidate(candidate);
            const isOriginal = candidate.score > 0 || candidate.refs?.length > 1;
            if (!Number.isFinite(score) || (requireOriginalCombination && !isOriginal)) {
              return false;
            }

            const text = this.normalizeMarkovCandidate(candidate.string);
            if (candidates.some(item => item.string === text)) return false;
            candidates.push({ string: text, score });
            return candidates.length >= 6;
          }
        });
      } catch {
        // Keep any viable candidates collected before generation ran out of tries.
      }

      return candidates;
    };

    let candidates = collectCandidates(true);
    if (candidates.length === 0) {
      candidates = collectCandidates(false);
    }
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => b.score - a.score);
    const shortlist = candidates.slice(0, 3);
    return shortlist[Math.floor(Math.random() * shortlist.length)].string;
  }

  containsProfanity(text = '') {
    return PROFANITY_PATTERN.test(text);
  }

  getChatPunchline(chatId, referenceText = '') {
    const reference = referenceText.trim().toLocaleLowerCase();
    const candidates = markovDb.getSassyMessages(chatId, 1000)
      .map(message => typeof message === 'string'
        ? message.replace(/[|\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim()
        : '')
      .filter(message =>
        message.length >= 4 &&
        message.length <= 100 &&
        message.toLocaleLowerCase() !== reference
      );
    const profaneCandidates = candidates.filter(message => this.containsProfanity(message));
    const pool = profaneCandidates.length > 0 ? profaneCandidates : candidates;

    if (pool.length > 0) {
      return pool[Math.floor(Math.random() * pool.length)];
    }

    const randomMessage = markovDb.getRandomMessage(chatId);
    if (
      typeof randomMessage === 'string' &&
      randomMessage.length <= 100
    ) {
      return randomMessage.trim();
    }

    return null;
  }

  getAbsurdityChance(sassiness) {
    const value = Number.isFinite(Number(sassiness))
      ? Math.max(0, Math.min(100, Number(sassiness)))
      : 50;
    return value * 0.004;
  }

  addAbsurdPunchline(text, chatId) {
    const response = text.trim();
    const punchline = this.getChatPunchline(chatId, response);
    return punchline ? `${response}\n${punchline}` : response;
  }

  formatDemotivatorText(text, chatId) {
    const parts = String(text || '').split(/\s*(?:\||\n)\s*/u).map(part => part.trim()).filter(Boolean);
    const title = parts.shift() || '';
    const subtitle = parts.join(' ') || this.getChatPunchline(chatId, title);
    const truncate = (value, maxLength) => value.length > maxLength
      ? `${value.slice(0, maxLength - 1).trimEnd()}…`
      : value;

    const formattedTitle = truncate(title, 72);
    return subtitle
      ? `${formattedTitle} | ${truncate(subtitle, 100)}`
      : formattedTitle;
  }

  // Get random message (with sassiness bias)
  getRandomResponse(chatId, settings) {
    try {
      if (settings.sassiness > 0 && Math.random() < (settings.sassiness / 100)) {
        const chatPhrase = this.getChatPunchline(chatId);
        if (chatPhrase) return chatPhrase;
      }

      // Fallback to any random message
      return markovDb.getRandomMessage(chatId);
    } catch (error) {
      logger.error(`Error getting random response: ${error.message}`);
      return null;
    }
  }

  // Generate Markov chain response
  async getMarkovResponse(chatId, inputText, settings) {
    try {
      // Get or build Markov model
      const markov = await this.getMarkovModel(chatId, settings);
      
      if (!markov) {
        logger.warn(`No Markov model available for chat ${chatId}`);
        return this.getRandomResponse(chatId, settings);
      }

      // Try to generate with context if input text provided
      let result = null;
      
      if (inputText && inputText.length > 3) {
        try {
          // Find similar messages for context
          const similarMessages = markovDb.findSimilarMessages(chatId, inputText, 50);
          
          if (similarMessages.length > 5) {
            // Build temporary model with similar messages for better context
            // v2 API: data passed to constructor
            const contextMarkov = new Markov(similarMessages, {
              stateSize: this.getMarkovStateSize(settings, similarMessages.length)
            });
            
            try {
              contextMarkov.buildCorpus();
              result = this.selectMarkovCandidate(contextMarkov);
            } catch (err) {
              logger.debug(`Context-based generation failed: ${err.message}`);
            }
          }
        } catch (err) {
          logger.debug(`Error with context matching: ${err.message}`);
        }
      }

      // Fallback to general Markov generation
      if (!result) {
        result = this.selectMarkovCandidate(markov);
        if (!result && markov.options.stateSize > 2) {
          const messages = markovDb.getMessagesForTraining(chatId, 10000)
            .filter(message => typeof message === 'string' && message.trim().length > 0);
          if (messages.length >= 20) {
            const fallbackMarkov = new Markov(messages, { stateSize: 2 });
            fallbackMarkov.buildCorpus();
            result = this.selectMarkovCandidate(fallbackMarkov);
          }
        }
        if (result) {
          logger.info(`Markov generated: ${result.substring(0, 50)}...`);
        }
      }

      return result;
    } catch (error) {
      logger.error(`Error generating Markov response: ${error.message}`);
      return this.getRandomResponse(chatId, settings);
    }
  }

  // Get or build Markov model for chat
  async getMarkovModel(chatId, settings) {
    try {
      const messageCount = markovDb.getMessageCount(chatId);
      const stateSize = this.getMarkovStateSize(settings, messageCount);
      // Check cache
      const cached = this.markovCache.get(chatId);
      if (
        cached &&
        cached.stateSize === stateSize &&
        Date.now() - cached.timestamp < this.cacheExpiry
      ) {
        return cached.model;
      }

      // Build new model
      const messages = markovDb.getMessagesForTraining(chatId, 10000);
      
      if (!messages || !Array.isArray(messages) || messages.length < 20) {
        logger.warn(`Not enough messages to build Markov model for chat ${chatId} (got ${messages?.length || 0})`);
        return null;
      }

      // Clean and validate messages
      const cleanMessages = messages.filter(m => typeof m === 'string' && m && m.trim().length > 0);
      if (cleanMessages.length < 20) {
        logger.warn(`Not enough valid messages to build Markov model for chat ${chatId} after filtering (${cleanMessages.length}/20)`);
        return null;
      }

      // v2 API: data passed to constructor, not via addData()
      let markov;
      
      try {
        markov = new Markov(cleanMessages, {
          stateSize
        });
        markov.buildCorpus();
      } catch (err) {
        logger.error(`Failed to build Markov corpus: ${err && err.message ? err.message : err}`);
        return null;
      }

      // Cache the model
      this.markovCache.set(chatId, {
        model: markov,
        stateSize,
        timestamp: Date.now()
      });

      logger.info(`Built Markov model for chat ${chatId} with ${cleanMessages.length} messages (order ${stateSize})`);
      return markov;
    } catch (error) {
      logger.error(`Error getting Markov model: ${error.message}`);
      return null;
    }
  }

  // Check if bot should respond based on triggers
  shouldRespond(chatId, messageText, fromUserId, botUserId) {
    try {
      const settings = markovDb.getPersonalitySettings(chatId);
      
      // Don't respond to bot's own messages
      if (fromUserId === botUserId) {
        return false;
      }

      // Don't respond if last message in chat was from bot (prevents back-to-back spam)
      const lastBotMessage = this.lastBotMessageTime.get(chatId);
      const lastMessageTime = markovDb.getLastMessageTime(chatId);
      
      if (lastBotMessage && lastMessageTime && lastBotMessage >= lastMessageTime) {
        logger.debug(`Last message was from bot, skipping response for chat ${chatId}`);
        return false;
      }

  // Calculate base trigger chance from laziness
  // New formula: linear mapping where laziness 0 -> 100% base chance, laziness 100 -> 0%
  // baseTriggerChance is in range [0, 1]
  const baseTriggerChance = (100 - settings.laziness) / 100;

      let triggerChance = baseTriggerChance;

      // Boost for question marks (2x chance)
      if (messageText.includes('?')) {
        triggerChance *= 2;
        logger.debug(`Question mark detected, boosting chance to ${triggerChance}`);
      }

      // Boost for keyword match (1.5x chance)
      const frequentWords = markovDb.getFrequentWords(chatId, 100);
      const messageWords = messageText.toLowerCase().match(/[а-яёa-z]{3,}/g) || [];
      const hasKeyword = messageWords.some(word => frequentWords.includes(word));
      
      if (hasKeyword) {
        triggerChance *= 1.5;
        logger.debug(`Keyword match detected, boosting chance to ${triggerChance}`);
      }

      // Check silence (if enabled) - only if there are previous messages
      if (lastMessageTime > 0) {
        const silenceMinutes = (Date.now() - lastMessageTime) / 60000;
        
        if (silenceMinutes >= settings.silence_minutes) {
          triggerChance *= 3; // 3x chance after silence
          logger.debug(`Silence detected (${silenceMinutes.toFixed(1)}min), boosting chance to ${triggerChance}`);
        }
      }

      // Cap at 90% to keep it random
      triggerChance = Math.min(triggerChance, 0.9);

      // Random roll
      const shouldTrigger = Math.random() < triggerChance;
      
      if (shouldTrigger) {
        this.lastBotMessageTime.set(chatId, Date.now());
        logger.info(`Bot will respond to chat ${chatId} (chance: ${(triggerChance * 100).toFixed(1)}%)`);
      }

      return shouldTrigger;
    } catch (error) {
      logger.error(`Error checking if should respond: ${error.message}`);
      return false;
    }
  }

  // Reset cooldown (for testing)
  resetCooldown(chatId) {
    this.lastBotMessageTime.delete(chatId);
  }

  // Clear cache
  clearCache(chatId = null) {
    if (chatId) {
      this.markovCache.delete(chatId);
    } else {
      this.markovCache.clear();
    }
  }
}

module.exports = new MarkovService();
