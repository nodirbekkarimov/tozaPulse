import { randomBytes, randomInt, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { msg } from './i18n-server.mjs';
import { getCitizenStatsForAuth } from './cleanspot.mjs';

const CITIZEN_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

export function normalizeUzPhone(input) {
  if (typeof input !== 'string') return null;
  const digits = input.replace(/[^\d]/gu, '');
  if (digits.length === 9 && /^[235789]\d{8}$/u.test(digits)) {
    return '+998' + digits;
  }
  if (digits.length === 12 && digits.startsWith('998') && /^998[235789]\d{8}$/u.test(digits)) {
    return '+' + digits;
  }
  return null;
}

export function maskPhone(phone) {
  if (typeof phone !== 'string' || phone.length < 9) return '+998 ••• •• ••';
  return phone.slice(0, 4) + ' ' + phone.slice(4, 6) + ' ••• •• ' + phone.slice(-2);
}

export function hashSecret(secret) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(secret, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifySecret(secret, stored) {
  if (typeof secret !== 'string' || typeof stored !== 'string') return false;
  const [salt, hex] = stored.split(':');
  if (!salt || !hex) return false;
  try {
    const derived = scryptSync(secret, salt, 64);
    const expected = Buffer.from(hex, 'hex');
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function hashOtp(phone, code) {
  return createHash('sha256').update(`${phone}:${code}`).digest('hex');
}

export function initAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS citizens (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      phone TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 0,
      total_points INTEGER NOT NULL DEFAULT 0,
      available_points INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS citizen_otps (
      phone TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS citizen_sessions (
      token TEXT PRIMARY KEY,
      citizen_id TEXT NOT NULL REFERENCES citizens(id),
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS citizen_sessions_exp ON citizen_sessions(expires_at);
  `);
}

export function getCitizenFromRequest(db, req) {
  const token = req.headers.cookie?.match(/(?:^|;\s*)tozapulse_citizen=([a-f0-9]{64})(?:;|$)/u)?.[1];
  if (!token) return null;
  const row = db.prepare(`
    SELECT c.id, c.full_name, c.phone, c.verified, c.total_points, c.available_points, s.expires_at
    FROM citizen_sessions s
    JOIN citizens c ON c.id = s.citizen_id
    WHERE s.token = ?
  `).get(token);
  if (!row || row.expires_at <= Date.now() || row.verified !== 1) {
    if (row && row.expires_at <= Date.now()) {
      db.prepare('DELETE FROM citizen_sessions WHERE token = ?').run(token);
    }
    return null;
  }
  return {
    token,
    id: row.id,
    fullName: row.full_name,
    phone: row.phone,
    maskedPhone: maskPhone(row.phone),
    verified: true,
    totalPoints: row.total_points,
    availablePoints: row.available_points,
  };
}

export function createCitizenSession(db, citizenId, res, secureCookies) {
  const now = Date.now();
  db.prepare('DELETE FROM citizen_sessions WHERE expires_at <= ?').run(now);
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO citizen_sessions(token, citizen_id, expires_at) VALUES(?, ?, ?)')
    .run(token, citizenId, now + CITIZEN_SESSION_AGE_MS);
  const cookieSuffix = '; Path=/; HttpOnly; SameSite=Strict' + (secureCookies ? '; Secure' : '');
  res.setHeader('Set-Cookie', `tozapulse_citizen=${token}; Max-Age=${CITIZEN_SESSION_AGE_MS / 1000}${cookieSuffix}`);
  return token;
}

export function clearCitizenSession(db, req, res, secureCookies) {
  const token = req.headers.cookie?.match(/(?:^|;\s*)tozapulse_citizen=([a-f0-9]{64})(?:;|$)/u)?.[1];
  if (token) db.prepare('DELETE FROM citizen_sessions WHERE token = ?').run(token);
  const cookieSuffix = '; Path=/; HttpOnly; SameSite=Strict' + (secureCookies ? '; Secure' : '');
  res.setHeader('Set-Cookie', `tozapulse_citizen=; Max-Age=0${cookieSuffix}`);
}

export async function handleAuthRoutes({
  db,
  path,
  method,
  req,
  res,
  readJson,
  send,
  RequestError,
  lang,
  secureCookies,
  smsSender = null,
  devOtp = false,
  limiter = null,
  ip = 'unknown',
}) {
  if (path === '/api/auth/me') {
    if (method !== 'GET') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'GET' });
    const citizen = getCitizenFromRequest(db, req);
    if (!citizen) return send(res, 200, { authenticated: false, citizen: null });
    const stats = getCitizenStatsForAuth(db, citizen.id);
    return send(res, 200, {
      authenticated: true,
      citizen: {
        id: citizen.id,
        fullName: citizen.fullName,
        maskedPhone: citizen.maskedPhone,
        verified: true,
        points: stats.availablePoints,
        totalPoints: stats.totalPoints,
        tier: stats.tier,
        badges: stats.badges,
      },
    });
  }

  if (path === '/api/auth/session') {
    if (method !== 'DELETE') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'DELETE' });
    clearCitizenSession(db, req, res, secureCookies);
    return send(res, 200, { authenticated: false });
  }

  if (path === '/api/auth/register') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 8192);
    const fullName = typeof data.fullName === 'string' ? data.fullName.trim().replace(/\s+/gu, ' ') : '';
    const phone = normalizeUzPhone(data.phone);
    const password = typeof data.password === 'string' ? data.password : '';
    if (fullName.length < 2 || fullName.length > 80 || !/^[\p{L}\s'ʻ‘’ʼ.-]+$/u.test(fullName) || !phone || password.length < 6 || password.length > 128) {
      throw new RequestError(400, msg(lang, 'badCitizenInput'));
    }

    const existing = db.prepare('SELECT id, verified FROM citizens WHERE phone = ?').get(phone);
    if (existing && existing.verified === 1) {
      throw new RequestError(409, msg(lang, 'phoneExists'));
    }
    if (!smsSender && !devOtp) {
      throw new RequestError(503, msg(lang, 'smsNotConfigured'));
    }
    const blocked = limiter?.check(ip, phone);
    if (blocked) {
      throw new RequestError(429, msg(lang, blocked.reason === 'cooldown' ? 'otpCooldown' : 'otpLimit'),
        { 'Retry-After': String(blocked.retryAfter) });
    }

    const code = String(randomInt(100000, 1000000));
    const codeHash = hashOtp(phone, code);
    const nowIso = new Date().toISOString();
    const expiresAt = Date.now() + OTP_TTL_MS;
    const passwordHash = hashSecret(password);

    db.exec('BEGIN IMMEDIATE');
    try {
      if (existing) {
        db.prepare('UPDATE citizens SET full_name = ?, password_hash = ? WHERE id = ?')
          .run(fullName, passwordHash, existing.id);
      } else {
        db.prepare('INSERT INTO citizens(id, full_name, phone, password_hash, verified, created) VALUES(?, ?, ?, ?, 0, ?)')
          .run(randomBytes(16).toString('hex'), fullName, phone, passwordHash, nowIso);
      }
      db.prepare(`
        INSERT INTO citizen_otps(phone, code_hash, expires_at, attempts)
        VALUES(?, ?, ?, 0)
        ON CONFLICT(phone) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0
      `).run(phone, codeHash, expiresAt);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    let delivery = null;
    if (smsSender) {
      try {
        delivery = await smsSender(phone, code);
      } catch (error) {
        console.error('SMS delivery failed:', error.message);
        db.prepare('DELETE FROM citizen_otps WHERE phone = ?').run(phone);
        throw new RequestError(502, msg(lang, 'smsUnavailable'));
      }
    }

    const payload = {
      pendingVerification: true,
      phone,
      maskedPhone: maskPhone(phone),
      channel: delivery?.channel || 'sms',
      expiresInSeconds: OTP_TTL_MS / 1000,
    };
    // Only exposed for local development / automated tests; never in production.
    if (devOtp && !smsSender) payload.devOtpCode = code;
    return send(res, 201, payload);
  }

  if (path === '/api/auth/resend-otp') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 4096);
    const phone = normalizeUzPhone(data.phone);
    if (!phone) throw new RequestError(400, msg(lang, 'badCitizenInput'));

    const existing = db.prepare('SELECT id, verified FROM citizens WHERE phone = ?').get(phone);
    if (!existing) throw new RequestError(404, msg(lang, 'notFound'));
    if (existing.verified === 1) throw new RequestError(409, msg(lang, 'phoneExists'));
    if (!smsSender && !devOtp) throw new RequestError(503, msg(lang, 'smsNotConfigured'));

    const blocked = limiter?.check(ip, phone);
    if (blocked) {
      throw new RequestError(429, msg(lang, blocked.reason === 'cooldown' ? 'otpCooldown' : 'otpLimit'),
        { 'Retry-After': String(blocked.retryAfter) });
    }

    const code = String(randomInt(100000, 1000000));
    const codeHash = hashOtp(phone, code);
    const expiresAt = Date.now() + OTP_TTL_MS;

    db.prepare(`
      INSERT INTO citizen_otps(phone, code_hash, expires_at, attempts)
      VALUES(?, ?, ?, 0)
      ON CONFLICT(phone) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0
    `).run(phone, codeHash, expiresAt);

    let delivery = null;
    if (smsSender) {
      try {
        delivery = await smsSender(phone, code);
      } catch (error) {
        console.error('SMS resend failed:', error.message);
        db.prepare('DELETE FROM citizen_otps WHERE phone = ?').run(phone);
        throw new RequestError(502, msg(lang, 'smsUnavailable'));
      }
    }

    const payload = {
      resent: true,
      phone,
      maskedPhone: maskPhone(phone),
      channel: delivery?.channel || 'sms',
      cooldownSeconds: 60,
      expiresInSeconds: OTP_TTL_MS / 1000,
    };
    if (devOtp && !smsSender) payload.devOtpCode = code;
    return send(res, 200, payload);
  }

  if (path === '/api/auth/verify') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 4096);
    const phone = normalizeUzPhone(data.phone);
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!phone || !/^\d{6}$/u.test(code)) {
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const otp = db.prepare('SELECT code_hash, expires_at, attempts FROM citizen_otps WHERE phone = ?').get(phone);
    if (!otp || otp.expires_at <= Date.now() || otp.attempts >= MAX_OTP_ATTEMPTS) {
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const providedHash = Buffer.from(hashOtp(phone, code), 'hex');
    const expectedHash = Buffer.from(otp.code_hash, 'hex');
    if (providedHash.length !== expectedHash.length || !timingSafeEqual(providedHash, expectedHash)) {
      db.prepare('UPDATE citizen_otps SET attempts = attempts + 1 WHERE phone = ?').run(phone);
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const citizen = db.prepare('SELECT id, full_name, phone, total_points, available_points FROM citizens WHERE phone = ?').get(phone);
    if (!citizen) throw new RequestError(404, msg(lang, 'notFound'));

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE citizens SET verified = 1 WHERE id = ?').run(citizen.id);
      db.prepare('DELETE FROM citizen_otps WHERE phone = ?').run(phone);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    createCitizenSession(db, citizen.id, res, secureCookies);
    const stats = getCitizenStatsForAuth(db, citizen.id);
    return send(res, 200, {
      authenticated: true,
      citizen: {
        id: citizen.id,
        fullName: citizen.full_name,
        maskedPhone: maskPhone(citizen.phone),
        verified: true,
        points: stats.availablePoints,
        totalPoints: stats.totalPoints,
        tier: stats.tier,
        badges: stats.badges,
      },
    });
  }

  if (path === '/api/auth/login') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 4096);
    const phone = normalizeUzPhone(data.phone);
    const password = typeof data.password === 'string' ? data.password : '';
    if (!phone || !password) {
      throw new RequestError(401, msg(lang, 'citizenBadCreds'));
    }

    const citizen = db.prepare('SELECT id, full_name, phone, password_hash, verified FROM citizens WHERE phone = ?').get(phone);
    if (!citizen || !verifySecret(password, citizen.password_hash)) {
      throw new RequestError(401, msg(lang, 'citizenBadCreds'));
    }
    if (citizen.verified !== 1) {
      throw new RequestError(403, msg(lang, 'citizenNotVerified'));
    }

    createCitizenSession(db, citizen.id, res, secureCookies);
    const stats = getCitizenStatsForAuth(db, citizen.id);
    return send(res, 200, {
      authenticated: true,
      citizen: {
        id: citizen.id,
        fullName: citizen.full_name,
        maskedPhone: maskPhone(citizen.phone),
        verified: true,
        points: stats.availablePoints,
        totalPoints: stats.totalPoints,
        tier: stats.tier,
        badges: stats.badges,
      },
    });
  }

  throw new RequestError(404, msg(lang, 'notFound'));
}
