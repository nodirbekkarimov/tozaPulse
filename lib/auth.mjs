import { randomBytes, randomInt, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { msg } from './i18n-server.mjs';
import { renderPasswordResetEmail } from './email.mjs';
import { getCitizenStatsForAuth } from './cleanspot.mjs';

const CITIZEN_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

export function normalizeEmail(input) {
  if (typeof input !== 'string') return null;
  const email = input.trim().toLowerCase();
  if (!email || email.length > 160) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u.test(email)) return null;
  return email;
}

export function maskEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return '***@***';
  const [local, domain] = email.split('@');
  const prefix = local.length <= 1 ? local : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}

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

function hashOtp(email, code) {
  return createHash('sha256').update(`${email}:${code}`).digest('hex');
}

function hashResetOtp(email, code) {
  return createHash('sha256').update(`reset:${email}:${code}`).digest('hex');
}

export function initAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS citizens (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT UNIQUE,
      phone TEXT UNIQUE,
      google_sub TEXT UNIQUE,
      auth_provider TEXT NOT NULL DEFAULT 'email',
      password_hash TEXT,
      verified INTEGER NOT NULL DEFAULT 0,
      total_points INTEGER NOT NULL DEFAULT 0,
      available_points INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL
    );
  `);

  const citizenCols = new Set(
    db.prepare("SELECT name FROM pragma_table_info('citizens')").all().map(c => c.name)
  );
  if (!citizenCols.has('email')) {
    // Rebuild legacy table with foreign_keys temporarily off (PRAGMA foreign_keys is ignored inside transactions).
    const prevFk = db.prepare('PRAGMA foreign_keys').get()?.foreign_keys ?? 1;
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`
          CREATE TABLE citizens_v2 (
            id TEXT PRIMARY KEY,
            full_name TEXT NOT NULL,
            email TEXT UNIQUE,
            phone TEXT UNIQUE,
            google_sub TEXT UNIQUE,
            auth_provider TEXT NOT NULL DEFAULT 'email',
            password_hash TEXT,
            verified INTEGER NOT NULL DEFAULT 0,
            total_points INTEGER NOT NULL DEFAULT 0,
            available_points INTEGER NOT NULL DEFAULT 0,
            created TEXT NOT NULL
          );
          INSERT INTO citizens_v2(
            id, full_name, phone, password_hash, auth_provider, verified, total_points, available_points, created
          )
          SELECT id, full_name, phone, password_hash, 'phone', verified, total_points, available_points, created
          FROM citizens;
          DROP TABLE citizens;
          ALTER TABLE citizens_v2 RENAME TO citizens;
        `);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    } finally {
      db.exec(`PRAGMA foreign_keys = ${prevFk ? 'ON' : 'OFF'};`);
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS email_otps (
      email TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS password_reset_otps (
      email TEXT PRIMARY KEY,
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

function formatCitizenPayload(db, row) {
  const stats = getCitizenStatsForAuth(db, row.id);
  return {
    id: row.id,
    fullName: row.full_name,
    maskedEmail: row.email ? maskEmail(row.email) : null,
    maskedPhone: row.phone ? maskPhone(row.phone) : null,
    authProvider: row.auth_provider || 'email',
    verified: true,
    points: stats.availablePoints,
    totalPoints: stats.totalPoints,
    tier: stats.tier,
    badges: stats.badges,
  };
}

export function getCitizenFromRequest(db, req) {
  const token = req.headers.cookie?.match(/(?:^|;\s*)tozapulse_citizen=([a-f0-9]{64})(?:;|$)/u)?.[1];
  if (!token) return null;
  const row = db.prepare(`
    SELECT c.id, c.full_name, c.email, c.phone, c.auth_provider, c.verified, c.total_points, c.available_points, s.expires_at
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
    email: row.email || null,
    maskedEmail: row.email ? maskEmail(row.email) : null,
    phone: row.phone || null,
    maskedPhone: row.phone ? maskPhone(row.phone) : null,
    authProvider: row.auth_provider || 'email',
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
  emailSender = null,
  googleVerifier = null,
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
        maskedEmail: citizen.maskedEmail,
        maskedPhone: citizen.maskedPhone,
        authProvider: citizen.authProvider,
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
    const email = normalizeEmail(data.email);
    const rawPhone = typeof data.phone === 'string' ? data.phone.trim() : '';
    const phone = rawPhone ? normalizeUzPhone(rawPhone) : null;
    const password = typeof data.password === 'string' ? data.password : '';
    if (
      fullName.length < 2 ||
      fullName.length > 80 ||
      !/^[\p{L}\s'ʻ‘’ʼ.-]+$/u.test(fullName) ||
      !email ||
      (rawPhone && !phone) ||
      password.length < 6 ||
      password.length > 128
    ) {
      throw new RequestError(400, msg(lang, 'badCitizenInput'));
    }

    const existing = db.prepare('SELECT id, verified FROM citizens WHERE email = ?').get(email);
    if (existing && existing.verified === 1) {
      throw new RequestError(409, msg(lang, 'emailExists'));
    }
    if (phone) {
      const phoneOwner = db.prepare('SELECT id, verified FROM citizens WHERE phone = ?').get(phone);
      if (phoneOwner && phoneOwner.verified === 1 && phoneOwner.id !== existing?.id) {
        throw new RequestError(409, msg(lang, 'phoneExists'));
      }
    }
    if (!emailSender && !devOtp) {
      throw new RequestError(503, msg(lang, 'emailNotConfigured'));
    }
    const blocked = limiter?.check(ip, email);
    if (blocked) {
      throw new RequestError(429, msg(lang, blocked.reason === 'cooldown' ? 'otpCooldown' : 'otpLimit'),
        { 'Retry-After': String(blocked.retryAfter) });
    }

    const code = String(randomInt(100000, 1000000));
    const codeHash = hashOtp(email, code);
    const nowIso = new Date().toISOString();
    const expiresAt = Date.now() + OTP_TTL_MS;
    const passwordHash = hashSecret(password);

    db.exec('BEGIN IMMEDIATE');
    try {
      if (phone) {
        db.prepare('UPDATE citizens SET phone = NULL WHERE phone = ? AND verified = 0 AND id != ?')
          .run(phone, existing?.id || '');
      }
      if (existing) {
        db.prepare("UPDATE citizens SET full_name = ?, phone = COALESCE(?, phone), password_hash = ?, auth_provider = 'email' WHERE id = ?")
          .run(fullName, phone, passwordHash, existing.id);
      } else {
        db.prepare("INSERT INTO citizens(id, full_name, email, phone, auth_provider, password_hash, verified, created) VALUES(?, ?, ?, ?, 'email', ?, 0, ?)")
          .run(randomBytes(16).toString('hex'), fullName, email, phone, passwordHash, nowIso);
      }
      db.prepare(`
        INSERT INTO email_otps(email, code_hash, expires_at, attempts)
        VALUES(?, ?, ?, 0)
        ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0
      `).run(email, codeHash, expiresAt);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    if (emailSender) {
      try {
        await emailSender(email, code, { lang, fullName });
      } catch (error) {
        console.error('Email OTP delivery failed:', error.message);
        db.prepare('DELETE FROM email_otps WHERE email = ?').run(email);
        throw new RequestError(502, msg(lang, 'emailUnavailable'));
      }
    }

    const payload = {
      pendingVerification: true,
      email,
      maskedEmail: maskEmail(email),
      channel: 'email',
      expiresInSeconds: OTP_TTL_MS / 1000,
    };
    // Only exposed for local development / automated tests; never in production.
    if (devOtp && !emailSender) payload.devOtpCode = code;
    return send(res, 201, payload);
  }

  if (path === '/api/auth/resend-otp') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 4096);
    const email = normalizeEmail(data.email);
    if (!email) throw new RequestError(400, msg(lang, 'badCitizenInput'));

    const existing = db.prepare('SELECT id, full_name, verified FROM citizens WHERE email = ?').get(email);
    if (!existing) throw new RequestError(404, msg(lang, 'notFound'));
    if (existing.verified === 1) throw new RequestError(409, msg(lang, 'emailExists'));
    if (!emailSender && !devOtp) throw new RequestError(503, msg(lang, 'emailNotConfigured'));

    const blocked = limiter?.check(ip, email);
    if (blocked) {
      throw new RequestError(429, msg(lang, blocked.reason === 'cooldown' ? 'otpCooldown' : 'otpLimit'),
        { 'Retry-After': String(blocked.retryAfter) });
    }

    const code = String(randomInt(100000, 1000000));
    const codeHash = hashOtp(email, code);
    const expiresAt = Date.now() + OTP_TTL_MS;

    db.prepare(`
      INSERT INTO email_otps(email, code_hash, expires_at, attempts)
      VALUES(?, ?, ?, 0)
      ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0
    `).run(email, codeHash, expiresAt);

    if (emailSender) {
      try {
        await emailSender(email, code, { lang, fullName: existing.full_name });
      } catch (error) {
        console.error('Email OTP resend failed:', error.message);
        db.prepare('DELETE FROM email_otps WHERE email = ?').run(email);
        throw new RequestError(502, msg(lang, 'emailUnavailable'));
      }
    }

    const payload = {
      resent: true,
      email,
      maskedEmail: maskEmail(email),
      channel: 'email',
      cooldownSeconds: 60,
      expiresInSeconds: OTP_TTL_MS / 1000,
    };
    if (devOtp && !emailSender) payload.devOtpCode = code;
    return send(res, 200, payload);
  }

  if (path === '/api/auth/verify') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 4096);
    const email = normalizeEmail(data.email);
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    if (!email || !/^\d{6}$/u.test(code)) {
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const otp = db.prepare('SELECT code_hash, expires_at, attempts FROM email_otps WHERE email = ?').get(email);
    if (!otp || otp.expires_at <= Date.now() || otp.attempts >= MAX_OTP_ATTEMPTS) {
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const providedHash = Buffer.from(hashOtp(email, code), 'hex');
    const expectedHash = Buffer.from(otp.code_hash, 'hex');
    if (providedHash.length !== expectedHash.length || !timingSafeEqual(providedHash, expectedHash)) {
      db.prepare('UPDATE email_otps SET attempts = attempts + 1 WHERE email = ?').run(email);
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const citizen = db.prepare('SELECT id, full_name, email, phone, auth_provider FROM citizens WHERE email = ?').get(email);
    if (!citizen) throw new RequestError(404, msg(lang, 'notFound'));

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE citizens SET verified = 1 WHERE id = ?').run(citizen.id);
      db.prepare('DELETE FROM email_otps WHERE email = ?').run(email);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    createCitizenSession(db, citizen.id, res, secureCookies);
    return send(res, 200, {
      authenticated: true,
      citizen: formatCitizenPayload(db, citizen),
    });
  }

  if (path === '/api/auth/login') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 4096);
    const rawId = typeof data.identifier === 'string'
      ? data.identifier.trim()
      : (typeof data.email === 'string' ? data.email.trim() : (typeof data.phone === 'string' ? data.phone.trim() : ''));
    const password = typeof data.password === 'string' ? data.password : '';
    if (!rawId || !password) {
      throw new RequestError(401, msg(lang, 'citizenBadCreds'));
    }

    let citizen = null;
    if (rawId.includes('@')) {
      const email = normalizeEmail(rawId);
      if (email) {
        citizen = db.prepare('SELECT id, full_name, email, phone, auth_provider, password_hash, verified FROM citizens WHERE email = ?').get(email);
      }
    } else {
      const phone = normalizeUzPhone(rawId);
      if (phone) {
        citizen = db.prepare('SELECT id, full_name, email, phone, auth_provider, password_hash, verified FROM citizens WHERE phone = ?').get(phone);
      }
    }

    if (!citizen) {
      throw new RequestError(401, msg(lang, 'citizenBadCreds'));
    }
    if (!citizen.password_hash) {
      throw new RequestError(401, msg(lang, 'googleAccountUseGoogle'));
    }
    if (!verifySecret(password, citizen.password_hash)) {
      throw new RequestError(401, msg(lang, 'citizenBadCreds'));
    }
    if (citizen.verified !== 1) {
      throw new RequestError(403, msg(lang, 'citizenNotVerified'));
    }

    createCitizenSession(db, citizen.id, res, secureCookies);
    return send(res, 200, {
      authenticated: true,
      citizen: formatCitizenPayload(db, citizen),
    });
  }

  if (path === '/api/auth/forgot-password') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 4096);
    const email = normalizeEmail(data.email);
    if (!email) throw new RequestError(400, msg(lang, 'badCitizenInput'));
    if (!emailSender && !devOtp) throw new RequestError(503, msg(lang, 'emailNotConfigured'));

    const blocked = limiter?.check(ip, 'reset:' + email);
    if (blocked) {
      throw new RequestError(429, msg(lang, blocked.reason === 'cooldown' ? 'otpCooldown' : 'otpLimit'),
        { 'Retry-After': String(blocked.retryAfter) });
    }

    const row = db.prepare('SELECT id, full_name, verified FROM citizens WHERE email = ?').get(email);
    if (!row) {
      throw new RequestError(404, msg(lang, 'citizenEmailNotFound'));
    }

    const payload = {
      sent: true,
      email,
      maskedEmail: maskEmail(email),
      expiresInSeconds: OTP_TTL_MS / 1000,
    };

    const code = String(randomInt(100000, 1000000));
    const codeHash = hashResetOtp(email, code);
    const expiresAt = Date.now() + OTP_TTL_MS;
    db.prepare(`
      INSERT INTO password_reset_otps(email, code_hash, expires_at, attempts)
      VALUES(?, ?, ?, 0)
      ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0
    `).run(email, codeHash, expiresAt);

    if (emailSender) {
      try {
        if (typeof emailSender.sendMail === 'function') {
          await emailSender.sendMail({ to: email, ...renderPasswordResetEmail(code, { lang, fullName: row.full_name }) });
        } else {
          await emailSender(email, code, { lang, fullName: row.full_name });
        }
        console.log('Password reset email sent to', maskEmail(email));
      } catch (error) {
        console.error('Password reset email failed:', error.message);
        db.prepare('DELETE FROM password_reset_otps WHERE email = ?').run(email);
        throw new RequestError(502, msg(lang, 'emailUnavailable'));
      }
    } else if (devOtp) {
      payload.devOtpCode = code;
    }

    return send(res, 200, payload);
  }

  if (path === '/api/auth/reset-password') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const data = await readJson(req, 4096);
    const email = normalizeEmail(data.email);
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    const newPassword = typeof data.newPassword === 'string' ? data.newPassword : '';
    if (newPassword.length < 6 || newPassword.length > 128) {
      throw new RequestError(400, msg(lang, 'badCitizenPassword'));
    }
    if (!email || !/^\d{6}$/u.test(code)) {
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const otp = db.prepare('SELECT code_hash, expires_at, attempts FROM password_reset_otps WHERE email = ?').get(email);
    if (!otp || otp.expires_at <= Date.now() || otp.attempts >= MAX_OTP_ATTEMPTS) {
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const providedHash = Buffer.from(hashResetOtp(email, code), 'hex');
    const expectedHash = Buffer.from(otp.code_hash, 'hex');
    if (providedHash.length !== expectedHash.length || !timingSafeEqual(providedHash, expectedHash)) {
      db.prepare('UPDATE password_reset_otps SET attempts = attempts + 1 WHERE email = ?').run(email);
      throw new RequestError(400, msg(lang, 'otpInvalid'));
    }

    const citizen = db.prepare('SELECT id, full_name, email, phone, auth_provider FROM citizens WHERE email = ?').get(email);
    if (!citizen) throw new RequestError(404, msg(lang, 'notFound'));

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE citizens SET password_hash = ?, verified = 1 WHERE id = ?')
        .run(hashSecret(newPassword), citizen.id);
      db.prepare('DELETE FROM password_reset_otps WHERE email = ?').run(email);
      db.prepare('DELETE FROM citizen_sessions WHERE citizen_id = ?').run(citizen.id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    createCitizenSession(db, citizen.id, res, secureCookies);
    return send(res, 200, {
      authenticated: true,
      reset: true,
      citizen: formatCitizenPayload(db, citizen),
    });
  }

  if (path === '/api/auth/google') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    if (!googleVerifier) throw new RequestError(503, msg(lang, 'googleNotConfigured'));
    const data = await readJson(req, 16384);
    if (typeof data.credential !== 'string' || !data.credential.trim()) {
      throw new RequestError(400, msg(lang, 'googleAuthFailed'));
    }

    let profile;
    try {
      profile = await googleVerifier(data.credential.trim());
    } catch {
      throw new RequestError(401, msg(lang, 'googleAuthFailed'));
    }

    let citizenId;
    db.exec('BEGIN IMMEDIATE');
    try {
      let existing = db.prepare('SELECT id, password_hash FROM citizens WHERE google_sub = ?').get(profile.sub);
      if (!existing) {
        existing = db.prepare('SELECT id, password_hash FROM citizens WHERE email = ?').get(profile.email);
      }
      if (existing) {
        citizenId = existing.id;
        db.prepare(`
          UPDATE citizens
          SET google_sub = ?,
              email = COALESCE(email, ?),
              verified = 1,
              auth_provider = CASE WHEN password_hash IS NULL THEN 'google' ELSE auth_provider END
          WHERE id = ?
        `).run(profile.sub, profile.email, citizenId);
      } else {
        citizenId = randomBytes(16).toString('hex');
        db.prepare(`
          INSERT INTO citizens(id, full_name, email, phone, google_sub, auth_provider, password_hash, verified, created)
          VALUES(?, ?, ?, NULL, ?, 'google', NULL, 1, ?)
        `).run(citizenId, profile.fullName, profile.email, profile.sub, new Date().toISOString());
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const row = db.prepare('SELECT id, full_name, email, phone, auth_provider FROM citizens WHERE id = ?').get(citizenId);
    createCitizenSession(db, citizenId, res, secureCookies);
    return send(res, 200, {
      authenticated: true,
      citizen: formatCitizenPayload(db, row),
    });
  }

  throw new RequestError(404, msg(lang, 'notFound'));
}
