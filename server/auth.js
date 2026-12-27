'use strict';

const crypto = require('node:crypto');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function signToken(payload, secret, ttlSeconds = 604800) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(
    JSON.stringify({
      ...payload,
      iat: now,
      exp: now + ttlSeconds,
    })
  );
  const signature = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `${header}.${body}.${signature}`;
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(body));
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}

function sanitizeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    createdAt: user.created_at || user.createdAt,
  };
}

function createAuthService(db, config) {
  function seedAdmin() {
    const existing = db.getUserByEmail(config.adminEmail);
    if (existing) return sanitizeUser(existing);
    return db.createUser({
      email: config.adminEmail,
      name: config.adminName,
      passwordHash: hashPassword(config.adminPassword),
      role: 'admin',
    });
  }

  function signup({ email, password, name }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanName = String(name || '').trim();
    const rawPassword = String(password || '');

    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      const err = new Error('Please provide a valid email address.');
      err.status = 400;
      throw err;
    }
    if (rawPassword.length < 6) {
      const err = new Error('Password must be at least 6 characters long.');
      err.status = 400;
      throw err;
    }
    if (cleanName.length < 2 || cleanName.length > 60) {
      const err = new Error('Name must be between 2 and 60 characters.');
      err.status = 400;
      throw err;
    }
    if (db.getUserByEmail(cleanEmail)) {
      const err = new Error('An account with this email already exists.');
      err.status = 409;
      throw err;
    }

    // Security: role is ALWAYS 'fan' on public signup; client-supplied role is ignored.
    const user = db.createUser({
      email: cleanEmail,
      name: cleanName,
      passwordHash: hashPassword(rawPassword),
      role: 'fan',
    });
    const token = signToken(
      { sub: user.id, email: user.email, name: user.name, role: user.role },
      config.jwtSecret,
      config.tokenTtlSeconds
    );
    return { token, user };
  }

  function login({ email, password }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const rawPassword = String(password || '');

    if (!cleanEmail || !rawPassword) {
      const err = new Error('Email and password are required.');
      err.status = 400;
      throw err;
    }
    const record = db.getUserByEmail(cleanEmail);
    if (!record || !verifyPassword(rawPassword, record.password_hash)) {
      const err = new Error('Invalid email or password.');
      err.status = 401;
      throw err;
    }
    const user = sanitizeUser(record);
    const token = signToken(
      { sub: user.id, email: user.email, name: user.name, role: user.role },
      config.jwtSecret,
      config.tokenTtlSeconds
    );
    return { token, user };
  }

  function extractUser(req) {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    const payload = verifyToken(token, config.jwtSecret);
    if (!payload || !payload.sub) return null;
    const dbUser = db.getUserById(payload.sub);
    return sanitizeUser(dbUser);
  }

  function requireAuth(req, res, next) {
    const user = extractUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Authentication required. Provide a valid Bearer token.' });
    }
    req.user = user;
    next();
  }

  function optionalAuth(req, _res, next) {
    req.user = extractUser(req);
    next();
  }

  function requireAdmin(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: admin role required.' });
    }
    next();
  }

  return { seedAdmin, signup, login, extractUser, requireAuth, optionalAuth, requireAdmin };
}

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  createAuthService,
};
