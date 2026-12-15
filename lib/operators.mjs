// Stage 4: Operator accounts, Super Admin approval, RBAC, persistent SQLite sessions, and audit log.
// No SMS verification is required for operator onboarding.

import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { normalizeEmail, normalizeUzPhone, hashSecret, verifySecret } from './auth.mjs';
import { renderOperatorDecisionEmail } from './email.mjs';
import { msg } from './i18n-server.mjs';

const OPERATOR_SESSION_AGE_MS = 12 * 60 * 60 * 1000;
const ADMIN_LOGIN_LIMIT = 5;
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const SUPER_ADMIN_ID = 'super_admin';

const SUPER_ADMIN_PUBLIC = {
  id: SUPER_ADMIN_ID,
  fullName: 'Tizim Moderatori',
  email: null,
  organization: 'TozaPulse',
  position: 'Moderator',
  role: 'super_admin',
  status: 'active',
};

const digest = value => createHash('sha256').update(value).digest();
const hashIp = ip => createHash('sha256').update('tp-ip:' + String(ip || '')).digest('hex').slice(0, 24);

export function initOperators(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS operators (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      phone TEXT,
      organization TEXT NOT NULL,
      position TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'operator',
      status TEXT NOT NULL DEFAULT 'pending',
      rejection_reason TEXT,
      approved_by TEXT,
      approved_at TEXT,
      last_login_at TEXT,
      created TEXT NOT NULL,
      updated TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS operator_sessions (
      token TEXT PRIMARY KEY,
      operator_id TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      ip TEXT
    );
    CREATE INDEX IF NOT EXISTS operator_sessions_exp ON operator_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS operator_sessions_op ON operator_sessions(operator_id);
    CREATE TABLE IF NOT EXISTS operator_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operator_id TEXT NOT NULL,
      operator_name TEXT NOT NULL,
      operator_role TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_by_op ON operator_audit_log(operator_id, created DESC);
    CREATE INDEX IF NOT EXISTS audit_by_time ON operator_audit_log(created DESC);
  `);
}

export function sanitizeOperator(row, { includeAdminMeta = false } = {}) {
  if (!row) return null;
  const clean = {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone || null,
    organization: row.organization,
    position: row.position || '',
    role: row.role,
    status: row.status,
    rejectionReason: row.rejection_reason || null,
    approved: Boolean(row.approved_at),
    approvedAt: row.approved_at || null,
    lastLoginAt: row.last_login_at || null,
    created: row.created,
    updated: row.updated,
  };
  if (includeAdminMeta) {
    clean.approvedBy = row.approved_by ? 'Tizim moderatsiyasi' : null;
  }
  return clean;
}

export function getOperatorFromRequest(db, req) {
  const token = req.headers.cookie?.match(/(?:^|;\s*)tozapulse=([a-f0-9]{64})(?:;|$)/u)?.[1];
  if (!token) return null;
  const session = db.prepare('SELECT token, operator_id, role, expires_at FROM operator_sessions WHERE token = ?').get(token);
  if (!session) return null;
  if (session.expires_at <= Date.now()) {
    db.prepare('DELETE FROM operator_sessions WHERE token = ?').run(token);
    return null;
  }
  if (session.operator_id === SUPER_ADMIN_ID) {
    return { token, ...SUPER_ADMIN_PUBLIC };
  }
  const op = db.prepare('SELECT * FROM operators WHERE id = ?').get(session.operator_id);
  if (!op || op.status !== 'active') {
    // Immediate lockout if operator was suspended, rejected, or removed.
    db.prepare('DELETE FROM operator_sessions WHERE token = ?').run(token);
    return null;
  }
  return { token, ...sanitizeOperator(op) };
}

export function createOperatorSession(db, actor, ip, res, secureCookies) {
  const now = Date.now();
  db.prepare('DELETE FROM operator_sessions WHERE expires_at <= ?').run(now);
  const token = randomBytes(32).toString('hex');
  db.prepare(
    'INSERT INTO operator_sessions(token, operator_id, role, expires_at, created_at, ip) VALUES(?, ?, ?, ?, ?, ?)'
  ).run(token, actor.id, actor.role, now + OPERATOR_SESSION_AGE_MS, now, hashIp(ip));
  const cookieSuffix = '; Path=/; HttpOnly; SameSite=Strict' + (secureCookies ? '; Secure' : '');
  res.setHeader('Set-Cookie', `tozapulse=${token}; Max-Age=${OPERATOR_SESSION_AGE_MS / 1000}${cookieSuffix}`);
  return token;
}

export function clearOperatorSession(db, req, res, secureCookies) {
  const token = req.headers.cookie?.match(/(?:^|;\s*)tozapulse=([a-f0-9]{64})(?:;|$)/u)?.[1];
  if (token) db.prepare('DELETE FROM operator_sessions WHERE token = ?').run(token);
  const cookieSuffix = '; Path=/; HttpOnly; SameSite=Strict' + (secureCookies ? '; Secure' : '');
  res.setHeader('Set-Cookie', `tozapulse=; Max-Age=0${cookieSuffix}`);
}

export function logOperatorAction(db, actor, { action, targetType, targetId, details = '' }) {
  if (!actor) return;
  db.prepare(`
    INSERT INTO operator_audit_log(operator_id, operator_name, operator_role, action, target_type, target_id, details, created)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    actor.id,
    actor.fullName || 'Operator',
    actor.role || 'operator',
    action,
    targetType,
    String(targetId ?? ''),
    String(details ?? '').slice(0, 300),
    new Date().toISOString()
  );
}

function checkIpRateLimit(loginAttempts, ip, loginLimit, loginWindowMs, RequestError, lang) {
  const now = Date.now();
  for (const [key, entry] of loginAttempts) if (now >= entry.resetAt) loginAttempts.delete(key);
  let entry = loginAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    entry = { count: 0, resetAt: now + loginWindowMs };
    loginAttempts.set(ip, entry);
  }
  if (entry.count >= loginLimit) {
    const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    throw new RequestError(429, msg(lang, 'loginRateLimit'), { 'Retry-After': String(retryAfter) });
  }
  return entry;
}

export async function handleOperatorSessionRoutes({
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
  masterPassword,
  loginAttempts,
  adminLoginAttempts = loginAttempts,
  loginLimit = 10,
  loginWindowMs = 60_000,
  ip = 'unknown',
}) {
  if (path === '/api/operators/status') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    checkIpRateLimit(loginAttempts, ip, loginLimit, loginWindowMs, RequestError, lang);
    const data = await readJson(req, 4096);
    const email = normalizeEmail(data.email);
    if (!email) throw new RequestError(400, msg(lang, 'badCitizenInput'));
    const row = db.prepare('SELECT status, organization, rejection_reason, created, approved_at FROM operators WHERE email = ?').get(email);
    if (!row) {
      return send(res, 200, { found: false, status: 'not_found' });
    }
    return send(res, 200, {
      found: true,
      status: row.status,
      organization: row.organization,
      rejectionReason: row.status === 'rejected' ? (row.rejection_reason || null) : null,
      created: row.created,
      approvedAt: row.approved_at || null,
    });
  }

  if (path === '/api/operators/register') {
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
    const entry = checkIpRateLimit(loginAttempts, ip, loginLimit, loginWindowMs, RequestError, lang);
    const data = await readJson(req, 8192);
    const fullName = typeof data.fullName === 'string' ? data.fullName.trim().replace(/\s+/gu, ' ') : '';
    const email = normalizeEmail(data.email);
    const rawPhone = typeof data.phone === 'string' ? data.phone.trim() : '';
    const phone = rawPhone ? normalizeUzPhone(rawPhone) : null;
    const organization = typeof data.organization === 'string' ? data.organization.trim().replace(/\s+/gu, ' ') : '';
    const position = typeof data.position === 'string' ? data.position.trim().replace(/\s+/gu, ' ') : '';
    const password = typeof data.password === 'string' ? data.password : '';

    if (
      fullName.length < 2 ||
      fullName.length > 80 ||
      !/^[\p{L}\s'ʻ‘’ʼ.-]+$/u.test(fullName) ||
      !email ||
      (rawPhone && !phone) ||
      organization.length < 2 ||
      organization.length > 120 ||
      position.length > 80 ||
      password.length < 8 ||
      password.length > 128
    ) {
      entry.count++;
      throw new RequestError(400, msg(lang, 'badOperatorInput'));
    }

    const existing = db.prepare('SELECT id FROM operators WHERE email = ?').get(email);
    if (existing) {
      throw new RequestError(409, msg(lang, 'operatorEmailExists'));
    }

    const id = randomBytes(16).toString('hex');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO operators(
        id, full_name, email, phone, organization, position, password_hash,
        role, status, created, updated
      )
      VALUES(?, ?, ?, ?, ?, ?, ?, 'operator', 'pending', ?, ?)
    `).run(id, fullName, email, phone, organization, position, hashSecret(password), now, now);

    const row = db.prepare('SELECT * FROM operators WHERE id = ?').get(id);
    return send(res, 201, { pendingApproval: true, operator: sanitizeOperator(row) });
  }

  if (path === '/api/session') {
    if (method === 'GET') {
      const op = getOperatorFromRequest(db, req);
      return send(res, 200, {
        authenticated: Boolean(op),
        operator: op ? {
          id: op.id,
          fullName: op.fullName,
          email: op.email,
          role: op.role,
          organization: op.organization,
          position: op.position,
        } : null,
      });
    }

    if (method === 'DELETE') {
      clearOperatorSession(db, req, res, secureCookies);
      return send(res, 200, { authenticated: false, operator: null });
    }

    if (method === 'POST') {
      const data = await readJson(req, 4096);
      const emailInput = typeof data.email === 'string' ? data.email.trim() : '';
      const passwordInput = typeof data.password === 'string' ? data.password : '';
      const isAdminAttempt = Boolean(data.adminMode) || !emailInput || emailInput.toLowerCase() === 'admin';

      // Empty email, 'admin', or explicit adminMode targets the confidential moderator login (stricter limit).
      if (isAdminAttempt) {
        const adminEntry = checkIpRateLimit(adminLoginAttempts, ip, ADMIN_LOGIN_LIMIT, ADMIN_LOGIN_WINDOW_MS, RequestError, lang);
        if (!passwordInput || !timingSafeEqual(digest(masterPassword), digest(passwordInput))) {
          adminEntry.count++;
          throw new RequestError(401, msg(lang, 'badLogin'));
        }
        adminLoginAttempts.delete(ip);
        loginAttempts.delete(ip);
        clearOperatorSession(db, req, res, secureCookies);
        const superAdmin = { ...SUPER_ADMIN_PUBLIC };
        createOperatorSession(db, superAdmin, ip, res, secureCookies);
        return send(res, 200, { authenticated: true, operator: superAdmin });
      }

      const entry = checkIpRateLimit(loginAttempts, ip, loginLimit, loginWindowMs, RequestError, lang);

      const email = normalizeEmail(emailInput);
      const op = email ? db.prepare('SELECT * FROM operators WHERE email = ?').get(email) : null;
      if (!op || !verifySecret(passwordInput, op.password_hash)) {
        entry.count++;
        throw new RequestError(401, msg(lang, 'badLogin'));
      }
      if (op.status === 'pending') {
        throw new RequestError(403, msg(lang, 'operatorPending'));
      }
      if (op.status === 'rejected') {
        const suffix = op.rejection_reason ? ': ' + op.rejection_reason : '';
        throw new RequestError(403, msg(lang, 'operatorRejected') + suffix);
      }
      if (op.status === 'suspended') {
        throw new RequestError(403, msg(lang, 'operatorSuspended'));
      }

      loginAttempts.delete(ip);
      clearOperatorSession(db, req, res, secureCookies);
      const nowIso = new Date().toISOString();
      db.prepare('UPDATE operators SET last_login_at = ? WHERE id = ?').run(nowIso, op.id);
      const safe = sanitizeOperator({ ...op, last_login_at: nowIso });
      createOperatorSession(db, safe, ip, res, secureCookies);
      return send(res, 200, {
        authenticated: true,
        operator: {
          id: safe.id,
          fullName: safe.fullName,
          email: safe.email,
          role: safe.role,
          organization: safe.organization,
          position: safe.position,
        },
      });
    }

    throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'GET, POST, DELETE' });
  }

  return null;
}

export async function handleOperatorAdminRoutes({
  db,
  actor,
  path,
  method,
  urlObj,
  req,
  res,
  readJson,
  send,
  RequestError,
  lang,
  emailSender = null,
  appUrl = 'https://tozapulse.fly.dev/',
}) {
  if (!actor || actor.role !== 'super_admin') {
    throw new RequestError(403, msg(lang, 'superAdminRequired'));
  }

  async function notifyDecision(row, decision, reason = '') {
    if (!emailSender?.sendMail || !row?.email) return false;
    try {
      const mail = renderOperatorDecisionEmail({
        decision,
        fullName: row.full_name,
        organization: row.organization,
        reason,
        appUrl,
        lang,
      });
      await emailSender.sendMail({ to: row.email, ...mail });
      return true;
    } catch (err) {
      console.error('Operator decision email failed:', err.message);
      return false;
    }
  }

  if (method === 'GET' && path === '/api/operators') {
    const nowMs = Date.now();
    const rows = db.prepare(`
      SELECT * FROM operators
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 WHEN 'suspended' THEN 2 ELSE 3 END, created DESC
    `).all();

    const statsRows = db.prepare(`
      SELECT
        operator_id,
        COUNT(*) AS total_actions,
        SUM(CASE WHEN action = 'report_review' THEN 1 ELSE 0 END) AS reviewed,
        SUM(CASE WHEN action = 'crew_assign' THEN 1 ELSE 0 END) AS assigned,
        SUM(CASE WHEN action IN ('proof_approve', 'report_finish') THEN 1 ELSE 0 END) AS resolved,
        SUM(CASE WHEN action = 'proof_reject' THEN 1 ELSE 0 END) AS rejected_proof
      FROM operator_audit_log
      GROUP BY operator_id
    `).all();
    const statsByOp = new Map(statsRows.map(r => [r.operator_id, r]));

    const sessRows = db.prepare(`
      SELECT operator_id, COUNT(*) AS active_sessions
      FROM operator_sessions
      WHERE expires_at > ?
      GROUP BY operator_id
    `).all(nowMs);
    const sessByOp = new Map(sessRows.map(r => [r.operator_id, r.active_sessions]));

    const operators = rows.map(row => {
      const s = statsByOp.get(row.id);
      return {
        ...sanitizeOperator(row, { includeAdminMeta: true }),
        stats: {
          reviewed: s?.reviewed ?? 0,
          assigned: s?.assigned ?? 0,
          resolved: s?.resolved ?? 0,
          rejectedProof: s?.rejected_proof ?? 0,
          totalActions: s?.total_actions ?? 0,
          activeSessions: sessByOp.get(row.id) ?? 0,
        },
      };
    });

    const summary = {
      total: operators.length,
      pending: operators.filter(o => o.status === 'pending').length,
      active: operators.filter(o => o.status === 'active').length,
      suspended: operators.filter(o => o.status === 'suspended').length,
      rejected: operators.filter(o => o.status === 'rejected').length,
    };

    return send(res, 200, { summary, operators });
  }

  if (method === 'GET' && path === '/api/operators/audit') {
    const operatorId = urlObj.searchParams.get('operatorId') || '';
    const action = urlObj.searchParams.get('action') || '';
    const rawLimit = Number(urlObj.searchParams.get('limit') || 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.round(rawLimit))) : 50;

    const clauses = [];
    const params = [];
    if (operatorId) {
      clauses.push('operator_id = ?');
      params.push(operatorId);
    }
    if (action) {
      clauses.push('action = ?');
      params.push(action);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const entries = db.prepare(
      `SELECT id, operator_id AS operatorId, operator_name AS operatorName, operator_role AS operatorRole,
        action, target_type AS targetType, target_id AS targetId, details, created
       FROM operator_audit_log ${where}
       ORDER BY id DESC LIMIT ?`
    ).all(...params, limit);
    return send(res, 200, { entries });
  }

  if (method === 'POST' && path === '/api/operators/create') {
    const data = await readJson(req, 8192);
    const fullName = typeof data.fullName === 'string' ? data.fullName.trim().replace(/\s+/gu, ' ') : '';
    const email = normalizeEmail(data.email);
    const rawPhone = typeof data.phone === 'string' ? data.phone.trim() : '';
    const phone = rawPhone ? normalizeUzPhone(rawPhone) : null;
    const organization = typeof data.organization === 'string' ? data.organization.trim().replace(/\s+/gu, ' ') : '';
    const position = typeof data.position === 'string' ? data.position.trim().replace(/\s+/gu, ' ') : '';
    const password = typeof data.password === 'string' ? data.password : '';

    if (
      fullName.length < 2 ||
      fullName.length > 80 ||
      !/^[\p{L}\s'ʻ‘’ʼ.-]+$/u.test(fullName) ||
      !email ||
      (rawPhone && !phone) ||
      organization.length < 2 ||
      organization.length > 120 ||
      position.length > 80 ||
      password.length < 8 ||
      password.length > 128
    ) {
      throw new RequestError(400, msg(lang, 'badOperatorInput'));
    }

    const existing = db.prepare('SELECT id FROM operators WHERE email = ?').get(email);
    if (existing) {
      throw new RequestError(409, msg(lang, 'operatorEmailExists'));
    }

    const id = randomBytes(16).toString('hex');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO operators(
        id, full_name, email, phone, organization, position, password_hash,
        role, status, approved_by, approved_at, created, updated
      )
      VALUES(?, ?, ?, ?, ?, ?, ?, 'operator', 'active', ?, ?, ?, ?)
    `).run(id, fullName, email, phone, organization, position, hashSecret(password), SUPER_ADMIN_ID, now, now, now);

    const createdRow = db.prepare('SELECT * FROM operators WHERE id = ?').get(id);
    logOperatorAction(db, actor, {
      action: 'operator_create',
      targetType: 'operator',
      targetId: id,
      details: `${fullName} (${email})`,
    });
    const emailNotified = await notifyDecision(createdRow, 'approved');
    return send(res, 201, { operator: sanitizeOperator(createdRow, { includeAdminMeta: true }), emailNotified });
  }

  const actionMatch = /^\/api\/operators\/([a-f0-9]{32})\/(approve|reject|suspend|revoke-sessions|reset-password)$/u.exec(path);
  if (!actionMatch) throw new RequestError(404, msg(lang, 'notFound'));
  if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });

  const [, opId, action] = actionMatch;
  const target = db.prepare('SELECT * FROM operators WHERE id = ?').get(opId);
  if (!target) throw new RequestError(404, msg(lang, 'notFound'));

  const now = new Date().toISOString();

  if (action === 'approve') {
    const auditAction = target.status === 'suspended' ? 'operator_activate' : 'operator_approve';
    db.prepare(`
      UPDATE operators
      SET status = 'active', approved_by = ?, approved_at = ?, rejection_reason = NULL, updated = ?
      WHERE id = ?
    `).run(actor.id, now, now, opId);
    const updated = db.prepare('SELECT * FROM operators WHERE id = ?').get(opId);
    logOperatorAction(db, actor, {
      action: auditAction,
      targetType: 'operator',
      targetId: opId,
      details: `${updated.full_name} (${updated.email})`,
    });
    const shouldNotify = target.status === 'pending' || target.status === 'rejected';
    const emailNotified = shouldNotify ? await notifyDecision(updated, 'approved') : false;
    return send(res, 200, { operator: sanitizeOperator(updated, { includeAdminMeta: true }), emailNotified });
  }

  if (action === 'reject' || action === 'suspend') {
    const data = await readJson(req, 4096).catch(() => ({}));
    const reason = typeof data?.reason === 'string' ? data.reason.trim().slice(0, 300) : '';
    const nextStatus = action === 'reject' ? 'rejected' : 'suspended';
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE operators SET status = ?, rejection_reason = ?, updated = ? WHERE id = ?')
        .run(nextStatus, reason || null, now, opId);
      db.prepare('DELETE FROM operator_sessions WHERE operator_id = ?').run(opId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const updated = db.prepare('SELECT * FROM operators WHERE id = ?').get(opId);
    logOperatorAction(db, actor, {
      action: action === 'reject' ? 'operator_reject' : 'operator_suspend',
      targetType: 'operator',
      targetId: opId,
      details: `${updated.full_name}${reason ? ': ' + reason : ''}`,
    });
    const emailNotified = action === 'reject' ? await notifyDecision(updated, 'rejected', reason) : false;
    return send(res, 200, { operator: sanitizeOperator(updated, { includeAdminMeta: true }), emailNotified });
  }

  if (action === 'revoke-sessions') {
    const result = db.prepare('DELETE FROM operator_sessions WHERE operator_id = ?').run(opId);
    logOperatorAction(db, actor, {
      action: 'operator_revoke_sessions',
      targetType: 'operator',
      targetId: opId,
      details: `${target.full_name} (${result.changes} sessiya)`,
    });
    return send(res, 200, { revoked: result.changes });
  }

  if (action === 'reset-password') {
    const data = await readJson(req, 4096);
    const newPassword = typeof data?.newPassword === 'string' ? data.newPassword : '';
    if (newPassword.length < 8 || newPassword.length > 128) {
      throw new RequestError(400, msg(lang, 'badNewPassword'));
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE operators SET password_hash = ?, updated = ? WHERE id = ?')
        .run(hashSecret(newPassword), now, opId);
      db.prepare('DELETE FROM operator_sessions WHERE operator_id = ?').run(opId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    logOperatorAction(db, actor, {
      action: 'operator_reset_password',
      targetType: 'operator',
      targetId: opId,
      details: `${target.full_name} (${target.email})`,
    });
    return send(res, 200, { updated: true });
  }

  throw new RequestError(404, msg(lang, 'notFound'));
}
