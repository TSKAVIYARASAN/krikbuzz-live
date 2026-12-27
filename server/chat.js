'use strict';

class SlidingWindowRateLimiter {
  constructor(maxCount = 5, windowMs = 10_000) {
    this.maxCount = maxCount;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  check(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    let timestamps = this.buckets.get(key);
    if (!timestamps) {
      timestamps = [];
      this.buckets.set(key, timestamps);
    }
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= this.maxCount) {
      const retryAfterMs = Math.max(100, timestamps[0] + this.windowMs - now);
      return { allowed: false, remaining: 0, retryAfterMs };
    }
    timestamps.push(now);
    return { allowed: true, remaining: this.maxCount - timestamps.length, retryAfterMs: 0 };
  }

  reset() {
    this.buckets.clear();
  }
}

function normalizeForModeration(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/[3]/g, 'e')
    .replace(/[1!|]/g, 'i')
    .replace(/[0]/g, 'o')
    .replace(/[$5]/g, 's')
    .replace(/[7]/g, 't')
    .replace(/[\*_\-\.]/g, '')
    .replace(/(.)\1{2,}/g, '$1$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const MODERATION_RULES = [
  {
    category: 'profanity',
    patterns: [
      /\bf+u+c+k+\w*\b/,
      /\bs+h+i+t+\w*\b/,
      /\bb+i+t+c+h+\w*\b/,
      /\ba+s+s+h+o+l+e+\w*\b/,
      /\bb+a+s+t+a+r+d+\w*\b/,
      /\bd+i+c+k+h?e?a?d?\b/,
      /\bc+u+n+t+\b/,
      /\bm+o+t+h+e+r+f+u+c+k\w*\b/,
      /\bm+a+d+a+r+c+h+o+d\w*\b/,
      /\bb+h+e+n+c+h+o+d\w*\b/,
      /\bc+h+u+t+i+y+a+\w*\b/,
      /\bh+a+r+a+m+i+\b/,
      /\bg+a+a?n+d+u?\b/,
      /\bs+t+f+u+\b/,
      /\bw+t+f+\b/,
    ],
  },
  {
    category: 'harassment',
    patterns: [
      /\bkill\s*yourself\b/,
      /\bkys\b/,
      /\bgo\s*die\b/,
      /\bhope\s*you\s*die\b/,
      /\bi\s*will\s*kill\s*you\b/,
      /\byou\s*(are|'re|r)\s*(an?\s*)?(idiot|moron|loser|trash|scum|garbage|retard|pathetic)\b/,
      /\bshut\s*up\s*(you\s*)?(idiot|moron|loser|fool)\b/,
      /\bretard\w*\b/,
    ],
  },
  {
    category: 'hate_speech',
    patterns: [
      /\bn+i+g+g+e+r+\w*\b/,
      /\bf+a+g+g?o?t+\w*\b/,
      /\bs+l+u+r+\b/,
      /\bterrorist\b/,
      /\bgo\s*back\s*to\s*your\s*country\b/,
    ],
  },
  {
    category: 'spam_scam',
    patterns: [
      /\bfree\s*crypto\b/,
      /\bdouble\s*your\s*money\b/,
      /\btelegram\.me\/\S+/i,
      /\bwhatsapp\s*\+?\d{8,}/i,
      /\bclick\s*here\s*to\s*win\b/,
    ],
  },
];

function checkLocalModeration(rawText) {
  const lowered = String(rawText || '').toLowerCase();
  const normalized = normalizeForModeration(rawText);

  for (const rule of MODERATION_RULES) {
    for (const pattern of rule.patterns) {
      if (pattern.test(lowered) || pattern.test(normalized)) {
        return {
          allowed: false,
          category: rule.category,
          reason: `Message blocked by moderation (${rule.category.replace('_', ' ')}). Keep fan chat respectful.`,
          source: 'guardrail',
        };
      }
    }
  }

  // Excessive repeated shouting/spam characters
  if (/(.)\1{9,}/.test(rawText)) {
    return {
      allowed: false,
      category: 'spam',
      reason: 'Message blocked by moderation (repetitive spam).',
      source: 'guardrail',
    };
  }

  return { allowed: true, category: null, reason: null, source: 'guardrail' };
}

function createChatService(db, aiService) {
  const limiter = new SlidingWindowRateLimiter(5, 10_000);

  async function postMessage({ matchId, user, text }) {
    const match = db.getMatch(matchId);
    if (!match) {
      const err = new Error('Match not found.');
      err.status = 404;
      throw err;
    }

    const cleanText = String(text || '').trim();
    if (!cleanText) {
      const err = new Error('Message text cannot be empty.');
      err.status = 400;
      throw err;
    }
    if (cleanText.length > 300) {
      const err = new Error('Message must be 300 characters or fewer.');
      err.status = 400;
      throw err;
    }

    // Rate limit: 5 messages per 10 seconds per user
    const rate = limiter.check(`chat:${user.id}`);
    if (!rate.allowed) {
      const err = new Error('Rate limit exceeded: maximum 5 messages per 10 seconds.');
      err.status = 429;
      err.retryAfterSeconds = Math.ceil(rate.retryAfterMs / 1000);
      throw err;
    }

    // Fast deterministic moderation first, then optional LLM moderation
    const modResult = aiService
      ? await aiService.moderateMessage(cleanText)
      : checkLocalModeration(cleanText);

    if (!modResult.allowed) {
      const err = new Error(modResult.reason || 'Message blocked by AI moderation.');
      err.status = 422;
      err.code = 'MODERATION_BLOCKED';
      err.category = modResult.category || 'abuse';
      throw err;
    }

    const message = db.insertChatMessage({
      matchId,
      userId: user.id,
      userName: user.name,
      userRole: user.role,
      text: cleanText,
    });

    return { message, rateRemaining: rate.remaining, moderationSource: modResult.source };
  }

  function getMessages(matchId, limit = 50) {
    return db.getRecentChatMessages(matchId, Math.min(200, Math.max(1, limit)));
  }

  return {
    limiter,
    postMessage,
    getMessages,
    checkLocalModeration,
  };
}

module.exports = {
  SlidingWindowRateLimiter,
  checkLocalModeration,
  normalizeForModeration,
  createChatService,
};
