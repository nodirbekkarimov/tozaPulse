import { initOperations, decorate, normalizeReport, operations, meters } from './operations.mjs';
import { DOMAINS, ALL_TYPES, SIZES, STATUSES, SEVERITY_LEVELS, isValidDomain, normalizeDomainAndType, getOpen311Services, publicDomains } from './lib/taxonomy.mjs';
import { evaluateGeofence, extractJpegExifGps, publicRegions } from './lib/geofence.mjs';
import { analyzeCivicPhoto, computeSeverity, inspectPhotoBuffer, createAiCache } from './lib/ai.mjs';
import { initAuth, getCitizenFromRequest, handleAuthRoutes } from './lib/auth.mjs';
import { createEmailSender, renderReportStatusEmail } from './lib/email.mjs';
import { createGoogleTokenVerifier } from './lib/google-auth.mjs';
import { initOperators, getOperatorFromRequest, logOperatorAction, handleOperatorSessionRoutes, handleOperatorAdminRoutes } from './lib/operators.mjs';
import { createOtpLimiter } from './lib/sms.mjs';
import { initCleanSpot, POINT_EVENTS, awardPoints, getCitizenCleanSpotProfile, redeemReward, getLeaderboard } from './lib/cleanspot.mjs';
import { resolveLang, msg } from './lib/i18n-server.mjs';
import { createServer } from 'node:http';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const suggestionRadius = 60;
const automaticRadius = 15;
const suggestionLifetime = 15 * 60_000;
const publicGrid = 5000;
const addressKeyFor = address => address.toLocaleLowerCase('uz').replace(/[ʻ‘’ʼ]/gu, "'");

function approximatePoint({ lat, lng }) {
  return { lat: Math.round(lat * publicGrid) / publicGrid, lng: Math.round(lng * publicGrid) / publicGrid };
}

const maxPhoto = 4 * 1024 * 1024;
const favicon = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
  '<rect width="64" height="64" rx="16" fill="#103c2c"/>' +
  '<path d="M18 36c0-11 9-20 24-20 0 15-9 24-20 24-2 0-3-.2-4-.5V36z" fill="#34d399"/>' +
  '<path d="M18 46c4-9 11-15 20-18" stroke="#ecfdf5" stroke-width="3.5" stroke-linecap="round" fill="none"/>' +
  '</svg>'
);

const assets = new Map([
  ['/map.js', ['map.js', 'text/javascript; charset=utf-8']],
  ['/dispatch.js', ['dispatch.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['i18n.js', 'text/javascript; charset=utf-8']],
  ['/guide.js', ['guide.js', 'text/javascript; charset=utf-8']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
].map(([url, [file, mime]]) => [url, [readFileSync(new URL('public/' + file, import.meta.url)), mime]]));
assets.set('/favicon.svg', [favicon, 'image/svg+xml; charset=utf-8']);
assets.set('/favicon.ico', [favicon, 'image/svg+xml; charset=utf-8']);

class RequestError extends Error {
  constructor(status, message, headers) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function requireValue(condition, message) {
  if (!condition) throw new RequestError(400, message);
}

function readLocation(data, lang = 'uz') {
  const { lat = null, lng = null } = data;
  requireValue(
    (lat === null && lng === null) ||
    (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180),
    msg(lang, 'badCoords')
  );
  return { lat, lng };
}

async function readJson(req, limit = Math.ceil(maxPhoto * 4 / 3) + 16384, lang = 'uz') {
  requireValue(req.headers['content-type']?.split(';')[0] === 'application/json', msg(lang, 'invalidJson'));
  const limitMessage = limit < maxPhoto ? msg(lang, 'payloadTooLarge') : msg(lang, 'photoTooLarge');
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw new RequestError(413, limitMessage);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      req.resume();
      throw new RequestError(413, limitMessage);
    }
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  throw new RequestError(400, msg(lang, 'badBody'));
}

function readPhoto(data, lang = 'uz') {
  const parts = typeof data === 'string' && /^data:(image\/(?:jpeg|png|webp));base64,([\w+/=]+)$/u.exec(data);
  requireValue(parts, msg(lang, 'badPhoto'));
  const [, mime, encoded] = parts;
  const bytes = Buffer.from(encoded, 'base64');
  requireValue(bytes.length <= maxPhoto && bytes.toString('base64') === encoded, msg(lang, 'badPhotoFormat'));
  const jpeg = bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  requireValue({ 'image/jpeg': jpeg, 'image/png': png, 'image/webp': webp }[mime], msg(lang, 'badPhotoFormat'));
  return { bytes, mime, hash: createHash('sha256').update(bytes).digest('hex') };
}

const digest = value => createHash('sha256').update(value).digest();
const reportColumns = [
  'id', 'address', 'note', 'lat', 'lng', 'domain', 'type', 'size', 'status', 'reports',
  'created', 'updated', 'version', 'ai_provider', 'ai_domain', 'ai_type', 'ai_size',
  'ai_valid', 'ai_confidence', 'ai_validation_note', 'ai_labels', 'ai_status', 'ai_error',
  'consent', 'reported_type', 'region_id', 'geofence_status', 'citizen_id',
  'severity_score', 'severity_level', 'exif_lat', 'exif_lng', 'exif_distance_m',
];
const fields = reportColumns.join(', ');
const qualifiedFields = reportColumns.map(column => 'r.' + column).join(', ');

export function createApp({
  database = ':memory:',
  password,
  visionKey = '',
  model = 'gemini-3.5-flash-lite',
  fallbackModel = 'gemini-3.5-flash',
  resnetEndpoint = '',
  hfToken = '',
  serviceScope = 'city',
  emailSender = null,
  googleClientId = '',
  verifyGoogleToken = null,
  devOtp = false,
  autoAnalyze = true,
  retryDelayMs = 350,
  secureCookies = false,
  trustFlyProxy = false,
  visionFetch = fetch,
  resnetFetch = fetch,
} = {}) {
  if (typeof password !== 'string' || password.length < 12) {
    throw new Error('Operator paroli kamida 12 belgidan iborat bo‘lishi kerak.');
  }
  if (database !== ':memory:') mkdirSync(dirname(database), { recursive: true });
  const db = new DatabaseSync(database);

  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY, address TEXT NOT NULL, address_key TEXT NOT NULL, note TEXT NOT NULL,
      lat REAL, lng REAL, photo BLOB NOT NULL, mime TEXT NOT NULL, hash TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'unknown', size TEXT NOT NULL DEFAULT 'unknown',
      status TEXT NOT NULL DEFAULT 'new', reports INTEGER NOT NULL DEFAULT 1,
      created TEXT NOT NULL, updated TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      ai_type TEXT, ai_size TEXT, consent INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS report_lookup ON reports(hash, address_key, status);
  `);

  initOperations(db);
  initAuth(db);
  initCleanSpot(db);
  initOperators(db);

  db.exec('BEGIN IMMEDIATE');
  try {
    const existingReportCols = new Set(
      db.prepare("SELECT name FROM pragma_table_info('reports')").all().map(c => c.name)
    );
    const reportMigrations = [
      ['reported_type', 'TEXT'],
      ['domain', "TEXT NOT NULL DEFAULT 'waste'"],
      ['region_id', "TEXT NOT NULL DEFAULT 'guliston'"],
      ['geofence_status', "TEXT NOT NULL DEFAULT 'in_city'"],
      ['citizen_id', 'TEXT'],
      ['severity_score', 'INTEGER NOT NULL DEFAULT 30'],
      ['severity_level', "TEXT NOT NULL DEFAULT 'low'"],
      ['ai_provider', 'TEXT'],
      ['ai_domain', 'TEXT'],
      ['ai_valid', 'INTEGER'],
      ['ai_confidence', 'REAL'],
      ['ai_validation_note', 'TEXT'],
      ['ai_labels', 'TEXT'],
      ['ai_status', "TEXT NOT NULL DEFAULT 'idle'"],
      ['ai_error', 'TEXT'],
      ['exif_lat', 'REAL'],
      ['exif_lng', 'REAL'],
      ['exif_distance_m', 'REAL'],
    ];
    for (const [col, def] of reportMigrations) {
      if (!existingReportCols.has(col)) {
        db.exec(`ALTER TABLE reports ADD COLUMN ${col} ${def}`);
      }
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS active_report_location ON reports(lat, lng) WHERE status IN ('new', 'reviewed', 'proof_submitted');
      CREATE INDEX IF NOT EXISTS merged_parent ON merged(parent);
      CREATE INDEX IF NOT EXISTS reports_citizen_idx ON reports(citizen_id);
      CREATE TABLE IF NOT EXISTS report_observations (
        id TEXT PRIMARY KEY, report_id TEXT NOT NULL REFERENCES reports(id), created TEXT NOT NULL,
        address TEXT NOT NULL, note TEXT NOT NULL, lat REAL, lng REAL, photo BLOB, mime TEXT,
        duplicate INTEGER NOT NULL, request_hash TEXT, citizen_id TEXT
      );
      CREATE INDEX IF NOT EXISTS observations_report ON report_observations(report_id);
    `);

    const obsCols = new Set(
      db.prepare("SELECT name FROM pragma_table_info('report_observations')").all().map(c => c.name)
    );
    if (!obsCols.has('citizen_id')) {
      db.exec('ALTER TABLE report_observations ADD COLUMN citizen_id TEXT');
    }

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }

  const getReport = db.prepare('SELECT ' + fields + ' FROM reports WHERE id = ?');
  const activeInBounds = db.prepare(`
    SELECT id, address_key, lat, lng, status, hash, citizen_id, domain
    FROM reports
    WHERE status IN ('new', 'reviewed', 'proof_submitted') AND lat BETWEEN ? AND ?
      AND (lng BETWEEN ? AND ? OR lng BETWEEN ? AND ? OR lng BETWEEN ? AND ?)
      AND domain = ?
      AND CASE WHEN status IN ('reviewed', 'proof_submitted') AND type != 'unknown' THEN type ELSE reported_type END = ?
      AND NOT EXISTS (SELECT 1 FROM merged WHERE child = reports.id)
    ORDER BY created, id
  `);

  function nearbyReports(point, domain, category, publicLookup = false) {
    if (point.lat === null || !category) return [];
    if (publicLookup) point = approximatePoint(point);
    const latitudeRange = suggestionRadius / 110_000 + (publicLookup ? 0.5 / publicGrid : 0);
    const poleward = Math.min(90, Math.abs(point.lat) + latitudeRange);
    const longitudeRange = Math.min(180, latitudeRange / Math.cos(poleward * Math.PI / 180));
    const west = point.lng - longitudeRange;
    const east = point.lng + longitudeRange;
    const candidates = [];
    for (const row of activeInBounds.iterate(
      point.lat - latitudeRange, point.lat + latitudeRange,
      west, east, west + 360, east + 360, west - 360, east - 360,
      domain, category
    )) {
      const distance = meters(point, publicLookup ? approximatePoint(row) : row);
      if (distance <= suggestionRadius) candidates.push({ ...row, distance });
    }
    return candidates.sort((a, b) => a.distance - b.distance);
  }

  const suggestionKey = randomBytes(32);
  function suggestionToken(id, point, domain, category, expires) {
    const signature = createHmac('sha256', suggestionKey)
      .update(JSON.stringify([id, point.lat, point.lng, domain, category, expires])).digest('hex');
    return expires + '.' + signature;
  }

  function chosenReport(token, candidates, point, domain, category) {
    const expires = Number(token.split('.')[0]);
    if (Date.now() >= expires || expires > Date.now() + suggestionLifetime) return undefined;
    return candidates.find(candidate => {
      const expected = Buffer.from(suggestionToken(candidate.id, point, domain, category, expires));
      const actual = Buffer.from(token);
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    });
  }

  const exactMatch = db.prepare(`
    SELECT id, hash, citizen_id FROM reports
    WHERE hash = ? AND address_key = ? AND domain = ? AND status IN ('new', 'reviewed', 'proof_submitted')
      AND (lat IS NULL OR ? IS NULL OR (abs(lat - ?) <= 0.0003 AND abs(lng - ?) <= 0.0003))
      AND (? IS NULL OR COALESCE(CASE WHEN status IN ('reviewed', 'proof_submitted') AND type != 'unknown' THEN type ELSE reported_type END, ?) = ?)
      AND NOT EXISTS (SELECT 1 FROM merged WHERE child = reports.id)
    ORDER BY created, id LIMIT 2
  `);

  const analyzeInProgress = new Set();
  const loginAttempts = new Map();
  const adminLoginAttempts = new Map();
  const residentAttempts = new Map();
  let residentWindow = 0;
  let residentTotal = 0;

  function clientIp(req) {
    const flyIp = trustFlyProxy && req.headers['fly-client-ip'];
    return typeof flyIp === 'string' && isIP(flyIp) ? flyIp : req.socket.remoteAddress;
  }

  function limitResidentRequest(req, isLookup, lang) {
    const now = Date.now();
    if (now >= residentWindow) {
      residentWindow = now + 60_000;
      residentTotal = 0;
      residentAttempts.clear();
    }
    const ip = clientIp(req);
    const counters = residentAttempts.get(ip) ?? [0, 0];
    const bucket = isLookup ? 0 : 1;
    if (residentTotal >= 600 || counters[bucket] >= (isLookup ? 30 : 12)) {
      req.resume();
      throw new RequestError(429, msg(lang, 'rateLimit'), {
        'Retry-After': String(Math.ceil((residentWindow - now) / 1000)),
      });
    }
    counters[bucket]++;
    residentTotal++;
    residentAttempts.set(ip, counters);
  }

  const loginLimit = 15;
  const loginWindowMs = 60_000;
  let nextAttemptPrune = 0;
  function pruneLoginAttempts(now) {
    if (now < nextAttemptPrune && loginAttempts.size < 1000 && adminLoginAttempts.size < 1000) return;
    nextAttemptPrune = now + loginWindowMs;
    for (const [ip, entry] of loginAttempts) {
      if (entry.resetAt <= now) loginAttempts.delete(ip);
    }
    for (const [ip, entry] of adminLoginAttempts) {
      if (entry.resetAt <= now) adminLoginAttempts.delete(ip);
    }
    try { db.prepare('DELETE FROM operator_sessions WHERE expires_at <= ?').run(now); } catch {}
  }
  const pruneTimer = setInterval(() => pruneLoginAttempts(Date.now()), loginWindowMs);
  pruneTimer.unref();

  const send = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };

  const aiCache = createAiCache();
  const aiConfig = { visionKey, model, fallbackModel, resnetEndpoint, hfToken, visionFetch, resnetFetch, RequestError, cache: aiCache, retryDelayMs };
  const hasAi = Boolean(visionKey || resnetEndpoint || hfToken);
  const otpLimiter = createOtpLimiter();
  const googleVerifier = verifyGoogleToken || (googleClientId ? createGoogleTokenVerifier({ clientId: googleClientId }) : null);
  const appPublicUrl = process.env.PUBLIC_URL || 'https://tozapulse.fly.dev/';

  async function notifyCitizenStatus(payload) {
    if (!emailSender?.sendMail || !payload?.citizenId) return;
    try {
      const recipient = db.prepare('SELECT full_name, email FROM citizens WHERE id = ? AND verified = 1').get(payload.citizenId);
      if (!recipient?.email) return;
      const mail = renderReportStatusEmail({
        ...payload,
        fullName: recipient.full_name,
        appUrl: appPublicUrl,
        lang: payload.lang || 'uz',
      });
      await emailSender.sendMail({ to: recipient.email, ...mail });
    } catch (err) {
      console.error('Citizen status email failed:', err.message);
    }
  }

  // Runs the AI ensemble in the background right after a report is stored, so operators
  // see classification, validity and severity without pressing any button.
  async function autoAnalyzeReport(id) {
    if (!autoAnalyze || !hasAi || analyzeInProgress.has(id)) return;
    analyzeInProgress.add(id);
    try {
      const row = db.prepare('SELECT photo, mime, hash, domain, reports, created, consent, ai_type, status FROM reports WHERE id = ?').get(id);
      if (!row || row.consent !== 2 || row.ai_type || row.status !== 'new') return;
      db.prepare("UPDATE reports SET ai_status = 'pending', ai_error = NULL WHERE id = ? AND status = 'new'").run(id);
      const ageHours = Math.max(0, (Date.now() - Date.parse(row.created)) / 3_600_000);
      const a = await analyzeCivicPhoto({ photo: row.photo, mime: row.mime, hash: row.hash }, { domain: row.domain, reportsCount: row.reports, ageHours }, aiConfig);
      if (!a) return;
      db.prepare(`UPDATE reports SET ai_provider = ?, ai_domain = ?, ai_type = ?, ai_size = ?, ai_valid = ?,
        ai_confidence = ?, ai_validation_note = ?, ai_labels = ?, ai_status = 'done', ai_error = NULL,
        severity_score = ?, severity_level = ?
        WHERE id = ? AND ai_type IS NULL AND status = 'new'`).run(
        a.provider, a.domain, a.type, a.size, Number(Boolean(a.is_valid_issue)), a.confidence,
        a.validation_reason, JSON.stringify(a.labels), a.severity_score, a.severity_level, id
      );
    } catch (error) {
      console.error('Auto AI analysis failed for', id, error.message);
      try {
        db.prepare("UPDATE reports SET ai_status = 'failed', ai_error = ? WHERE id = ? AND status = 'new'")
          .run(String(error.message || 'AI error').slice(0, 200), id);
      } catch {}
    } finally {
      analyzeInProgress.delete(id);
    }
  }

  const server = createServer(async (req, res) => {
    const lang = resolveLang(req);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://router.project-osrm.org https://accounts.google.com/gsi/; img-src 'self' data: https://tile.openstreetmap.org https://lh3.googleusercontent.com; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    );

    try {
      const urlObj = new URL(req.url, 'http://localhost');
      const path = urlObj.pathname;
      const method = req.method;

      if (method === 'GET' && assets.has(path)) {
        const [body, mime] = assets.get(path);
        res.writeHead(200, { 'Content-Type': mime });
        return res.end(body);
      }

      if (method === 'GET' && path === '/healthz') {
        return send(res, 200, { ok: db.prepare('SELECT 1 AS ok').get().ok === 1 });
      }

      if (method === 'GET' && path === '/api/config') {
        return send(res, 200, {
          vision: Boolean(visionKey),
          resnet50: Boolean(resnetEndpoint || hfToken),
          aiEnabled: hasAi,
          provider: resnetEndpoint || hfToken
            ? (visionKey ? 'resnet50+gemini' : 'resnet50')
            : (visionKey ? 'gemini' : null),
          providers: {
            gemini: Boolean(visionKey),
            resnet50: Boolean(resnetEndpoint || hfToken),
          },
          serviceScope,
          emailEnabled: Boolean(emailSender),
          emailProvider: emailSender?.providerName ?? null,
          googleEnabled: Boolean(googleVerifier),
          googleClientId: googleClientId || null,
          devOtp: Boolean(devOtp && !emailSender),
          regions: publicRegions(serviceScope),
          domains: publicDomains(),
        });
      }

      // Citizen Identification routes (minimal legal KYC, no anonymous reports)
      if (path.startsWith('/api/auth/')) {
        return await handleAuthRoutes({
          db,
          path,
          method,
          req,
          res,
          readJson: (r, lim) => readJson(r, lim, lang),
          send,
          RequestError,
          lang,
          secureCookies,
          emailSender,
          googleVerifier,
          devOtp,
          limiter: otpLimiter,
          ip: clientIp(req) || 'unknown',
        });
      }

      // Open311-compatible Public Open Data API (privacy-safe, grid-rounded coords, zero PII)
      if (method === 'GET' && path === '/api/open/v1/services') {
        const qLang = urlObj.searchParams.get('lang') || lang;
        return send(res, 200, getOpen311Services(qLang));
      }

      if (method === 'GET' && path === '/api/open/v1/stats') {
        const total = db.prepare('SELECT count(*) AS count FROM reports WHERE id NOT IN (SELECT child FROM merged)').get().count;
        const byStatus = db.prepare('SELECT status, count(*) AS count FROM reports WHERE id NOT IN (SELECT child FROM merged) GROUP BY status').all();
        const byDomain = db.prepare('SELECT domain, count(*) AS count FROM reports WHERE id NOT IN (SELECT child FROM merged) GROUP BY domain').all();
        const bySeverity = db.prepare('SELECT severity_level AS level, count(*) AS count FROM reports WHERE id NOT IN (SELECT child FROM merged) GROUP BY severity_level').all();
        const byRegion = db.prepare('SELECT region_id AS region, count(*) AS count FROM reports WHERE id NOT IN (SELECT child FROM merged) GROUP BY region_id').all();
        const avgRes = db.prepare(`
          SELECT AVG((julianday(j.closed) - julianday(r.created)) * 24.0) AS avg_hours
          FROM reports r JOIN jobs j ON j.id = r.id
          WHERE r.status = 'resolved' AND j.closed IS NOT NULL
        `).get();
        const resolvedCount = byStatus.find(s => s.status === 'resolved')?.count ?? 0;
        return send(res, 200, {
          standard: 'Open311-GeoReport-v2-Compatible',
          scope: serviceScope,
          totalReports: total,
          resolvedCount,
          resolutionRatePct: total > 0 ? Math.round((resolvedCount / total) * 1000) / 10 : 0,
          avgResolutionHours: avgRes?.avg_hours ? Math.round(avgRes.avg_hours * 10) / 10 : null,
          byStatus,
          byDomain,
          bySeverity,
          byRegion,
        });
      }

      if (method === 'GET' && (path === '/api/open/v1/requests' || path === '/api/open/v1/requests.geojson')) {
        const statusFilter = urlObj.searchParams.get('status');
        const domainFilter = urlObj.searchParams.get('domain');
        const regionFilter = urlObj.searchParams.get('region');
        const severityFilter = urlObj.searchParams.get('severity');
        const clauses = ['r.id NOT IN (SELECT child FROM merged)'];
        const params = [];
        if (statusFilter && STATUSES.includes(statusFilter)) { clauses.push('r.status = ?'); params.push(statusFilter); }
        if (domainFilter && isValidDomain(domainFilter)) { clauses.push('r.domain = ?'); params.push(domainFilter); }
        if (regionFilter) { clauses.push('r.region_id = ?'); params.push(regionFilter); }
        if (severityFilter && SEVERITY_LEVELS.includes(severityFilter)) { clauses.push('r.severity_level = ?'); params.push(severityFilter); }

        const rows = db.prepare(`
          SELECT r.id, r.domain, r.type, r.reported_type, r.size, r.status, r.reports,
            r.lat, r.lng, r.region_id, r.geofence_status, r.severity_score, r.severity_level,
            r.created, r.updated, j.closed
          FROM reports r
          LEFT JOIN jobs j ON j.id = r.id
          WHERE ${clauses.join(' AND ')}
          ORDER BY r.created DESC
          LIMIT 250
        `).all(...params);

        const sanitized = rows.map(row => {
          const coords = row.lat !== null && row.lng !== null ? approximatePoint({ lat: row.lat, lng: row.lng }) : null;
          const activeType = row.type !== 'unknown' ? row.type : (row.reported_type ?? 'unknown');
          return {
            service_request_id: row.id,
            service_code: `${row.domain}:${activeType}`,
            domain: row.domain,
            category: activeType,
            size: row.size,
            status: row.status === 'resolved' ? 'closed' : 'open',
            lifecycle_status: row.status,
            severity_score: row.severity_score,
            severity_level: row.severity_level,
            region_id: row.region_id,
            geofence_status: row.geofence_status,
            confirmations: row.reports,
            lat: coords?.lat ?? null,
            lng: coords?.lng ?? null,
            requested_datetime: row.created,
            updated_datetime: row.updated,
            closed_datetime: row.closed ?? null,
          };
        });

        if (path.endsWith('.geojson')) {
          return send(res, 200, {
            type: 'FeatureCollection',
            features: sanitized
              .filter(r => r.lat !== null && r.lng !== null)
              .map(r => ({
                type: 'Feature',
                id: r.service_request_id,
                geometry: { type: 'Point', coordinates: [r.lng, r.lat] },
                properties: r,
              })),
          });
        }
        return send(res, 200, { requests: sanitized });
      }

      // CleanSpot public leaderboard
      if (method === 'GET' && path === '/api/cleanspot/leaderboard') {
        const region = urlObj.searchParams.get('region') || null;
        return send(res, 200, { leaderboard: getLeaderboard(db, region, 10) });
      }

      // CleanSpot citizen profile & reward redemption (Citizen auth required)
      if (path === '/api/cleanspot/me' || path === '/api/cleanspot/redeem') {
        const citizen = getCitizenFromRequest(db, req);
        if (!citizen) throw new RequestError(401, msg(lang, 'authRequired'));
        if (path === '/api/cleanspot/me') {
          if (method !== 'GET') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'GET' });
          return send(res, 200, getCitizenCleanSpotProfile(db, citizen.id, lang));
        }
        if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'POST' });
        const body = await readJson(req, 2048, lang);
        const receipt = redeemReward(db, citizen.id, body.rewardCode, RequestError, lang);
        return send(res, 200, receipt);
      }

      // Live Citizen AI Pre-Validation (ResNet-50 + Gemini)
      if (method === 'POST' && path === '/api/ai/validate') {
        const citizen = getCitizenFromRequest(db, req);
        if (!citizen) throw new RequestError(401, msg(lang, 'authRequired'));
        limitResidentRequest(req, true, lang);
        const data = await readJson(req, Math.ceil(maxPhoto * 4 / 3) + 16384, lang);
        const photo = readPhoto(data.photo, lang);
        const inspection = inspectPhotoBuffer(photo.bytes, photo.mime);
        const { domain, type } = normalizeDomainAndType(data.domain, data.category || 'unknown');
        if (!hasAi) {
          const sev = computeSeverity({ domain, type: type || 'unknown', size: 'unknown', reportsCount: 1 });
          return send(res, 200, {
            valid: true,
            provider: 'heuristic',
            domain,
            type: type || 'unknown',
            size: 'unknown',
            severityScore: sev.score,
            severityLevel: sev.level,
            confidence: null,
            labels: [],
            reason: inspection.lowRes ? 'Low resolution detected; operator will inspect.' : 'Photo format verified locally.',
            inspection,
          });
        }
        const result = await analyzeCivicPhoto(photo, { domain, reportsCount: 1 }, aiConfig);
        return send(res, 200, {
          valid: result.is_valid_issue,
          provider: result.provider,
          domain: result.domain,
          type: result.type,
          size: result.size,
          severityScore: result.severity_score,
          severityLevel: result.severity_level,
          confidence: result.confidence,
          labels: result.labels,
          reason: result.validation_reason,
          inspection: result.inspection,
        });
      }

      if (method === 'POST' && path === '/api/reports/nearby') {
        const citizen = getCitizenFromRequest(db, req);
        if (!citizen) throw new RequestError(401, msg(lang, 'authRequired'));
        limitResidentRequest(req, true, lang);
        const data = await readJson(req, 2048, lang);
        const point = readLocation(data, lang);
        const { domain, type } = normalizeDomainAndType(data.domain, data.category);
        requireValue(point.lat !== null && type && type !== 'unknown', msg(lang, 'badDomainOrType'));
        const expires = Date.now() + suggestionLifetime;
        const matches = nearbyReports(point, domain, type, true).slice(0, 5).map(candidate => ({
          token: suggestionToken(candidate.id, point, domain, type, expires),
          status: candidate.status,
          distanceBand: candidate.distance <= 15 ? 15 : candidate.distance <= 30 ? 30 : 60,
        }));
        return send(res, 200, { matches });
      }

      if (method === 'POST' && path === '/api/reports') {
        const citizen = getCitizenFromRequest(db, req);
        if (!citizen) throw new RequestError(401, msg(lang, 'authRequired'));
        limitResidentRequest(req, false, lang);
        const data = await readJson(req, Math.ceil(maxPhoto * 4 / 3) + 16384, lang);
        const address = typeof data.address === 'string' ? data.address.trim().replace(/\s+/gu, ' ') : '';
        const note = typeof data.note === 'string' ? data.note.trim() : '';
        requireValue(address.length >= 5 && address.length <= 180 && note.length <= 600, msg(lang, 'badAddress'));
        const point = readLocation(data, lang);
        const { lat, lng } = point;

        // Enforce active geofencing!
        const geofence = evaluateGeofence(point, serviceScope);
        if (!geofence.allowed) {
          const errKey = geofence.code === 'location_required'
            ? 'locationRequired'
            : geofence.code === 'outside_country' ? 'outsideCountry' : 'outsidePilotZone';
          throw new RequestError(400, msg(lang, errKey));
        }

        const { domain: reqDomain, category = 'unknown', submissionId = null, matchToken = null, separate = false } = data;
        const { domain, type: resolvedCategory } = normalizeDomainAndType(reqDomain, category);
        requireValue(isValidDomain(domain) && resolvedCategory !== null, msg(lang, 'badDomainOrType'));
        requireValue(submissionId === null || (typeof submissionId === 'string' && uuid.test(submissionId)), msg(lang, 'badId'));
        requireValue(
          typeof separate === 'boolean' &&
          (matchToken === null || (typeof matchToken === 'string' && /^\d{13}\.[a-f0-9]{64}$/u.test(matchToken) && !separate && submissionId !== null)),
          msg(lang, 'badMatchChoice')
        );

        const photo = matchToken && data.photo == null ? null : readPhoto(data.photo, lang);
        const exifGps = photo && photo.mime === 'image/jpeg' ? extractJpegExifGps(photo.bytes) : null;
        const exifDistanceM = exifGps && lat !== null ? Math.round(meters(point, exifGps)) : null;

        const addressKey = addressKeyFor(address);
        const now = new Date().toISOString();
        const consent = hasAi && (data.consentProvider === 'gemini' || data.consentProvider === 'ai') ? 2 : 0;
        const requestHash = submissionId ? digest(JSON.stringify([
          address, note, lat, lng, domain, resolvedCategory, matchToken, separate, photo?.hash, Boolean(consent),
        ])).toString('hex') : null;

        // Run optional instant AI validation/severity hint before opening DB lock if AI pre-result was requested and available
        const initialSev = computeSeverity({
          domain,
          type: resolvedCategory,
          size: 'unknown',
          reportsCount: 1,
        });

        db.exec('BEGIN IMMEDIATE');
        try {
          const receipt = submissionId && db.prepare(`
            SELECT COALESCE(m.parent, o.report_id) AS id, o.duplicate, o.request_hash,
              r.region_id, r.geofence_status, r.severity_score, r.severity_level
            FROM report_observations o
            LEFT JOIN merged m ON m.child = o.report_id
            LEFT JOIN reports r ON r.id = COALESCE(m.parent, o.report_id)
            WHERE o.id = ?
          `).get(submissionId);
          if (receipt) {
            if (receipt.request_hash !== requestHash) throw new RequestError(409, msg(lang, 'duplicatePayloadMismatch'));
            db.exec('COMMIT');
            return send(res, 200, {
              id: receipt.id,
              duplicate: Boolean(receipt.duplicate),
              regionId: receipt.region_id,
              geofenceStatus: receipt.geofence_status,
              severityScore: receipt.severity_score,
              severityLevel: receipt.severity_level,
            });
          }

          const knownCategory = resolvedCategory === 'unknown' ? null : resolvedCategory;
          let match;
          if (matchToken) {
            match = chosenReport(matchToken, nearbyReports(point, domain, knownCategory, true), point, domain, resolvedCategory);
            if (!match) throw new RequestError(409, msg(lang, 'matchChanged'));
          } else if (!separate) {
            const exact = exactMatch.all(photo.hash, addressKey, domain, lat, lat, lng, knownCategory, knownCategory, knownCategory);
            if (exact.length === 1) match = exact[0];
            if (exact.length === 0 && knownCategory) {
              const candidates = nearbyReports(point, domain, knownCategory);
              if (candidates.length === 1 && candidates[0].distance <= automaticRadius && candidates[0].address_key === addressKey) {
                match = candidates[0];
              }
            }
          }

          const id = match?.id ?? randomUUID();
          let finalSev = initialSev;
          if (match) {
            const existingRow = getReport.get(id);
            const nextCount = (existingRow?.reports ?? 1) + 1;
            finalSev = computeSeverity({
              domain: existingRow.domain,
              type: existingRow.type !== 'unknown' ? existingRow.type : (existingRow.reported_type ?? 'unknown'),
              size: existingRow.size,
              reportsCount: nextCount,
            });
            db.prepare('UPDATE reports SET reports = reports + 1, severity_score = ?, severity_level = ?, updated = ?, lat = COALESCE(lat, ?), lng = COALESCE(lng, ?) WHERE id = ?')
              .run(finalSev.score, finalSev.level, now, lat, lng, id);

            // Reward corroborating citizen (different citizen than original reporter)
            if (existingRow.citizen_id && existingRow.citizen_id !== citizen.id) {
              awardPoints(db, {
                citizenId: citizen.id,
                eventType: 'nearby_corroboration',
                points: POINT_EVENTS.nearby_corroboration,
                reportId: id,
                note: address,
              });
            }
          } else {
            db.prepare(`
              INSERT INTO reports (
                id, address, address_key, note, lat, lng, photo, mime, hash,
                created, updated, consent, reported_type, domain, region_id,
                geofence_status, citizen_id, severity_score, severity_level,
                exif_lat, exif_lng, exif_distance_m
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              id, address, addressKey, note, lat, lng, photo.bytes, photo.mime, photo.hash,
              now, now, consent, resolvedCategory, domain, geofence.regionId,
              geofence.geofenceStatus, citizen.id, initialSev.score, initialSev.level,
              exifGps?.lat ?? null, exifGps?.lng ?? null, exifDistanceM
            );
          }

          if (submissionId || match) {
            const evidence = match && photo && photo.hash !== match.hash ? photo : null;
            db.prepare(`
              INSERT INTO report_observations (id, report_id, created, address, note, lat, lng, photo, mime, duplicate, request_hash, citizen_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              submissionId ?? randomUUID(), id, now, match ? address : '', match ? note : '',
              match ? lat : null, match ? lng : null, evidence?.bytes ?? null, evidence?.mime ?? null,
              Number(Boolean(match)), requestHash, citizen.id
            );
          }

          db.exec('COMMIT');
          if (!match && consent === 2) setImmediate(() => { void autoAnalyzeReport(id); });
          return send(res, match ? 200 : 201, {
            id,
            duplicate: Boolean(match),
            regionId: geofence.regionId,
            geofenceStatus: geofence.geofenceStatus,
            severityScore: finalSev.score,
            severityLevel: finalSev.level,
          });
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }

      const tracking = /^\/api\/tracking\/([a-f0-9-]{36})$/u.exec(path);
      if (method === 'GET' && tracking) {
        const report = db.prepare(`
          SELECT r.status, r.updated, r.domain, r.severity_score, r.severity_level, r.region_id,
            j.proof_submitted_at IS NOT NULL AS proofSubmitted,
            j.closed IS NOT NULL AS hasClosedProof
          FROM reports r
          LEFT JOIN jobs j ON j.id = r.id
          WHERE r.id = COALESCE((SELECT parent FROM merged WHERE child = ?), ?)
        `).get(tracking[1], tracking[1]);
        if (!report) throw new RequestError(404, msg(lang, 'trackingNotFound'));
        return send(res, 200, report);
      }

      if (method === 'GET' && path === '/api/reports/mine') {
        const citizen = getCitizenFromRequest(db, req);
        if (!citizen) throw new RequestError(401, msg(lang, 'authRequired'));
        const rows = db.prepare(`
          WITH mine_ids(canonical_id) AS (
            SELECT COALESCE(m.parent, r0.id)
            FROM reports r0
            LEFT JOIN merged m ON m.child = r0.id
            WHERE r0.citizen_id = ?
            UNION
            SELECT COALESCE(m.parent, o.report_id)
            FROM report_observations o
            LEFT JOIN merged m ON m.child = o.report_id
            WHERE o.citizen_id = ?
          )
          SELECT DISTINCT r.id, r.address, r.note, r.domain, r.type, r.reported_type AS reportedType,
            r.status, r.severity_score AS severityScore, r.severity_level AS severityLevel,
            r.reports, COALESCE(j.crew, '') AS crew, r.created, r.updated, j.closed,
            (j.proof IS NOT NULL AND r.status IN ('proof_submitted', 'resolved')) AS hasProof,
            j.proof_submitted_at AS proofSubmittedAt
          FROM mine_ids
          JOIN reports r ON r.id = mine_ids.canonical_id
          LEFT JOIN jobs j ON j.id = r.id
          ORDER BY r.created DESC
          LIMIT 50
        `).all(citizen.id, citizen.id).map(row => ({
          ...row,
          hasProof: Boolean(row.hasProof),
          proofSubmittedAt: row.proofSubmittedAt || null,
          closed: row.closed || null,
        }));
        return send(res, 200, { reports: rows });
      }

      const myReportMedia = /^\/api\/reports\/mine\/([a-f0-9-]{36})\/(photo|proof)$/u.exec(path);
      if (method === 'GET' && myReportMedia) {
        const citizen = getCitizenFromRequest(db, req);
        if (!citizen) throw new RequestError(401, msg(lang, 'authRequired'));
        const [, targetId, mediaKind] = myReportMedia;
        const owns = db.prepare(`
          SELECT 1 FROM reports r0 LEFT JOIN merged m ON m.child = r0.id
          WHERE r0.citizen_id = ? AND COALESCE(m.parent, r0.id) = ?
          UNION
          SELECT 1 FROM report_observations o LEFT JOIN merged m ON m.child = o.report_id
          WHERE o.citizen_id = ? AND COALESCE(m.parent, o.report_id) = ?
          LIMIT 1
        `).get(citizen.id, targetId, citizen.id, targetId);
        if (!owns) throw new RequestError(404, msg(lang, 'reportNotFound'));

        if (mediaKind === 'photo') {
          const photo = db.prepare('SELECT photo, mime FROM reports WHERE id = ?').get(targetId);
          if (!photo) throw new RequestError(404, msg(lang, 'reportNotFound'));
          res.writeHead(200, { 'Content-Type': photo.mime });
          return res.end(photo.photo);
        }

        const proof = db.prepare(`
          SELECT j.proof, j.mime FROM jobs j
          JOIN reports r ON r.id = j.id
          WHERE j.id = ? AND j.proof IS NOT NULL AND r.status IN ('proof_submitted', 'resolved')
        `).get(targetId);
        if (!proof) throw new RequestError(404, msg(lang, 'notFound'));
        res.writeHead(200, { 'Content-Type': proof.mime });
        return res.end(proof.proof);
      }

      const crewRoute = /^\/api\/crew\/([a-f0-9]{64})(?:\/(photo))?$/u.exec(path);
      if (crewRoute) {
        const [, crewToken, crewAction] = crewRoute;
        if (crewAction === 'photo') {
          if (method !== 'GET') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'GET' });
          const photo = db.prepare("SELECT r.photo, r.mime FROM reports r JOIN crew_links l ON l.id = r.id JOIN jobs j ON j.id = r.id WHERE l.token = ? AND r.status IN ('reviewed', 'proof_submitted')")
            .get(crewToken);
          if (!photo) throw new RequestError(404, msg(lang, 'crewNotFound'));
          res.writeHead(200, { 'Content-Type': photo.mime });
          return res.end(photo.photo);
        }
        if (method !== 'GET' && method !== 'POST') {
          throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'GET, POST' });
        }
        const job = db.prepare(`
          SELECT r.id, r.address, r.note, r.lat, r.lng, r.domain, r.type, r.severity_score, r.severity_level,
            r.status, r.version, j.crew, j.proof_rejection_reason
          FROM reports r
          JOIN crew_links l ON l.id = r.id
          JOIN jobs j ON j.id = r.id
          WHERE l.token = ? AND r.status IN ('reviewed', 'proof_submitted')
        `).get(crewToken);
        if (!job) throw new RequestError(404, msg(lang, 'crewNotFound'));
        if (method === 'GET') return send(res, 200, { ...job, geofenceRadiusM: 150 });
        return await operations({
          db,
          path: '/api/jobs/' + job.id + '/finish',
          method,
          readJson: (r, lim) => readJson(r, lim, lang),
          req,
          res,
          send,
          readPhoto: d => readPhoto(d, lang),
          requireValue,
          RequestError,
          getReport,
          aiConfig,
          lang,
          isCrewSubmission: true,
        });
      }

      // Operator Authentication, Registration & Self-Service Status (no SMS required)
      if (path === '/api/operators/register' || path === '/api/operators/status' || path === '/api/session') {
        return await handleOperatorSessionRoutes({
          db,
          path,
          method,
          req,
          res,
          readJson: (r, lim) => readJson(r, lim, lang),
          send,
          RequestError,
          lang,
          secureCookies,
          masterPassword: password,
          loginAttempts,
          adminLoginAttempts,
          loginLimit,
          loginWindowMs,
          ip: clientIp(req) || 'unknown',
        });
      }

      const operator = getOperatorFromRequest(db, req);
      if (!operator && path.startsWith('/api/')) throw new RequestError(401, msg(lang, 'operatorAuthRequired'));

      if (path === '/api/operators' || path.startsWith('/api/operators/')) {
        return await handleOperatorAdminRoutes({
          db,
          actor: operator,
          path,
          method,
          urlObj,
          req,
          res,
          readJson: (r, lim) => readJson(r, lim, lang),
          send,
          RequestError,
          lang,
          emailSender,
          appUrl: process.env.PUBLIC_URL || 'https://tozapulse.fly.dev/',
        });
      }

      if (method === 'GET' && path === '/api/services') {
        async function check(url, options = {}) {
          try {
            const result = await fetch(url, { ...options, signal: AbortSignal.timeout(4500) });
            await result.body?.cancel();
            return result.ok ? 'ok' : 'rejected';
          } catch {
            return 'unavailable';
          }
        }
        const checkResnet = async () => {
          if (resnetEndpoint) {
            try {
              const r = await resnetFetch(resnetEndpoint.replace(/\/+$/u, '') + '/health', { signal: AbortSignal.timeout(4500) });
              await r.body?.cancel();
              return r.ok ? 'ok' : 'rejected';
            } catch {
              return 'unavailable';
            }
          }
          if (hfToken) {
            try {
              const r = await resnetFetch('https://huggingface.co/api/models/microsoft/resnet-50', {
                headers: { Authorization: `Bearer ${hfToken}` },
                signal: AbortSignal.timeout(4500),
              });
              await r.body?.cancel();
              return r.ok ? 'ok' : 'rejected';
            } catch {
              return 'unavailable';
            }
          }
          return 'unconfigured';
        };

        const [gemini, resnet50, email, routing] = await Promise.all([
          visionKey ? check('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model), { headers: { 'x-goog-api-key': visionKey } }) : 'unconfigured',
          checkResnet(),
          emailSender?.checkHealth ? emailSender.checkHealth() : (emailSender ? 'ok' : 'unconfigured'),
          check('https://router.project-osrm.org/route/v1/driving/68.78,40.49;68.79,40.50?overview=false'),
        ]);
        const google = googleVerifier ? 'ok' : 'unconfigured';
        return send(res, 200, { gemini, resnet50, email, google, routing });
      }

      if (path.startsWith('/api/jobs/') || path === '/api/pilots') {
        return await operations({
          db,
          path,
          method,
          readJson: (r, lim) => readJson(r, lim, lang),
          req,
          res,
          send,
          readPhoto: d => readPhoto(d, lang),
          requireValue,
          RequestError,
          getReport,
          aiConfig,
          lang,
          isCrewSubmission: false,
          actor: operator,
          onAudit: entry => logOperatorAction(db, operator, entry),
          onStatusNotify: payload => { void notifyCitizenStatus({ ...payload, lang }); },
        });
      }

      if (method === 'GET' && path === '/api/reports') {
        const summary = db.prepare('SELECT status, count(*) AS count FROM reports WHERE id NOT IN (SELECT child FROM merged) GROUP BY status').all();
        const rows = db.prepare(
          'SELECT ' + qualifiedFields +
          ", c.full_name AS reporter_name, COALESCE(c.verified, 0) AS reporter_verified" +
          ", COALESCE(j.crew, '') AS crew, j.closed AS closed" +
          ", j.proof_lat, j.proof_lng, j.proof_accuracy, j.proof_distance_m, j.proof_geofence_ok" +
          ", j.proof_submitted_at, j.proof_ai_verified, j.proof_ai_score, j.proof_ai_note" +
          ", j.proof_verified_by, j.proof_rejection_reason" +
          ", CASE WHEN r.status IN ('reviewed', 'proof_submitted') THEN l.token ELSE NULL END AS crewToken" +
          ' FROM reports r' +
          ' LEFT JOIN citizens c ON c.id = r.citizen_id' +
          ' LEFT JOIN jobs j ON j.id = r.id' +
          ' LEFT JOIN crew_links l ON l.id = r.id' +
          ' WHERE r.id NOT IN (SELECT child FROM merged)' +
          " ORDER BY CASE r.status WHEN 'proof_submitted' THEN 0 WHEN 'new' THEN 1 WHEN 'reviewed' THEN 2 ELSE 3 END, r.severity_score DESC, r.created DESC"
        ).all();
        return send(res, 200, { summary, reports: rows.map(normalizeReport) });
      }

      const evidenceRoute = /^\/api\/reports\/([a-f0-9-]{36})\/observations(?:\/([a-f0-9-]{36})\/photo)?$/u.exec(path);
      if (method === 'GET' && evidenceRoute) {
        const [, reportId, observationId] = evidenceRoute;
        if (!getReport.get(reportId) || db.prepare('SELECT 1 FROM merged WHERE child=?').get(reportId)) {
          throw new RequestError(404, msg(lang, 'reportNotFound'));
        }
        if (observationId) {
          const evidence = db.prepare(`
            SELECT o.photo, o.mime FROM report_observations o
            LEFT JOIN merged m ON m.child = o.report_id
            WHERE o.id = ? AND o.photo IS NOT NULL AND COALESCE(m.parent, o.report_id) = ?
          `).get(observationId, reportId);
          if (!evidence) throw new RequestError(404, 'Rasm topilmadi.');
          res.writeHead(200, { 'Content-Type': evidence.mime });
          return res.end(evidence.photo);
        }
        const observations = db.prepare(`
          WITH members(id) AS (SELECT ? UNION ALL SELECT child FROM merged WHERE parent = ?)
          SELECT o.id, 0 AS merged, o.created, o.address, o.note, o.lat, o.lng, o.photo IS NOT NULL AS hasPhoto,
            c.full_name AS reporter_name
            FROM members
            JOIN report_observations o ON o.report_id = members.id
            LEFT JOIN citizens c ON c.id = o.citizen_id
            WHERE o.duplicate = 1
          UNION ALL
          SELECT r.id, 1, r.created, r.address, r.note, r.lat, r.lng, 1,
            c2.full_name AS reporter_name
            FROM merged m
            JOIN reports r ON r.id = m.child
            LEFT JOIN citizens c2 ON c2.id = r.citizen_id
            WHERE m.parent = ?
          ORDER BY created DESC, id
        `).all(reportId, reportId, reportId);
        return send(res, 200, { observations });
      }

      const match = /^\/api\/reports\/([a-f0-9-]{36})(?:\/(photo|analysis))?$/u.exec(path);
      if (!match) throw new RequestError(404, msg(lang, 'notFound'));
      const [, id, action] = match;
      if (db.prepare('SELECT 1 FROM merged WHERE child = ?').get(id) && action !== 'photo') {
        throw new RequestError(409, 'Murojaat birlashtirilgan.');
      }
      const report = getReport.get(id);
      if (!report) throw new RequestError(404, msg(lang, 'reportNotFound'));

      if (method === 'GET' && action === 'photo') {
        const photo = db.prepare('SELECT photo, mime FROM reports WHERE id = ?').get(id);
        res.writeHead(200, { 'Content-Type': photo.mime });
        return res.end(photo.photo);
      }

      if (method === 'POST' && action === 'analysis') {
        if (!hasAi || report.consent !== 2) throw new RequestError(409, msg(lang, 'aiUnconfigured'));
        if (report.status !== 'new' || (report.ai_type && report.ai_status !== 'failed') || analyzeInProgress.has(id)) {
          throw new RequestError(409, 'Murojaatni hozir AI orqali tahlil qilib bo‘lmaydi.');
        }
        analyzeInProgress.add(id);
        try {
          const photo = db.prepare('SELECT photo, mime, hash FROM reports WHERE id = ?').get(id);
          const ageHours = Math.max(0, (Date.now() - Date.parse(report.created)) / 3_600_000);
          const assessment = await analyzeCivicPhoto(photo, {
            domain: report.domain,
            reportsCount: report.reports,
            ageHours,
          }, { ...aiConfig, bypassCache: true });
          const result = db.prepare(`
            UPDATE reports
            SET ai_provider = ?, ai_domain = ?, ai_type = ?, ai_size = ?,
                ai_valid = ?, ai_confidence = ?, ai_validation_note = ?, ai_labels = ?,
                ai_status = 'done', ai_error = NULL,
                severity_score = ?, severity_level = ?,
                version = version + 1
            WHERE id = ? AND version = ?
          `).run(
            assessment.provider,
            assessment.domain,
            assessment.type,
            assessment.size,
            Number(Boolean(assessment.is_valid_issue)),
            assessment.confidence,
            assessment.validation_reason,
            JSON.stringify(assessment.labels),
            assessment.severity_score,
            assessment.severity_level,
            id,
            report.version
          );
          if (!result.changes) throw new RequestError(409, 'Murojaat yangilandi. Ro‘yxatni qayta yuklang.');
          logOperatorAction(db, operator, {
            action: 'ai_retry',
            targetType: 'report',
            targetId: id,
            details: `${assessment.domain}:${assessment.type}`,
          });
          return send(res, 200, decorate(db, getReport.get(id)));
        } catch (error) {
          if (!(error instanceof RequestError)) {
            db.prepare("UPDATE reports SET ai_status = 'failed', ai_error = ? WHERE id = ?")
              .run(String(error.message || 'AI error').slice(0, 200), id);
          }
          if (error instanceof RequestError) throw error;
          throw new RequestError(502, msg(lang, 'aiUnavailable'));
        } finally {
          analyzeInProgress.delete(id);
        }
      }

      if (method === 'PATCH' && !action) {
        const data = await readJson(req, 8192, lang);
        const { domain, type } = normalizeDomainAndType(data.domain ?? report.domain, data.type);
        requireValue(
          isValidDomain(domain) && type !== null && ALL_TYPES.includes(type) &&
          SIZES.includes(data.size) && STATUSES.includes(data.status) && Number.isInteger(data.version),
          'Holat, tur yoki ko‘lam qiymati noto‘g‘ri.'
        );
        if (data.status === 'resolved') throw new RequestError(409, 'Yakunlash uchun brigada va dalil rasmi kerak.');
        if (data.status === 'proof_submitted') throw new RequestError(409, 'Dalil holatini brigada yuklaydi.');
        if (data.version !== report.version) throw new RequestError(409, 'Murojaat yangilandi. Ro‘yxatni qayta yuklang.');
        if (report.status === 'resolved' || report.status === 'proof_submitted' || data.status === 'new' || (report.status === 'new' && data.status !== 'reviewed')) {
          throw new RequestError(409, 'Avval murojaatni tasdiqlang, keyin bartaraf etilganini belgilang.');
        }

        const ageHours = Math.max(0, (Date.now() - Date.parse(report.created)) / 3_600_000);
        const sev = computeSeverity({
          domain,
          type,
          size: data.size,
          reportsCount: report.reports,
          ageHours,
        });
        const now = new Date().toISOString();

        let awardedTotal = 0;
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = db.prepare(`
            UPDATE reports
            SET domain = ?, type = ?, size = ?, status = ?, severity_score = ?, severity_level = ?, updated = ?, version = version + 1
            WHERE id = ? AND version = ?
          `).run(domain, type, data.size, data.status, sev.score, sev.level, now, id, data.version);
          if (!result.changes) throw new RequestError(409, 'Murojaat yangilandi. Ro‘yxatni qayta yuklang.');

          // CleanSpot reward on first verification (`new` -> `reviewed`)
          if (report.status === 'new' && data.status === 'reviewed' && report.citizen_id) {
            awardedTotal += awardPoints(db, {
              citizenId: report.citizen_id,
              eventType: 'report_verified',
              points: POINT_EVENTS.report_verified,
              reportId: id,
              note: report.address,
            }).awarded;
            if (sev.level === 'high' || sev.level === 'critical' || type === 'hazardous') {
              awardedTotal += awardPoints(db, {
                citizenId: report.citizen_id,
                eventType: 'severity_bonus',
                points: POINT_EVENTS.severity_bonus,
                reportId: id,
                note: `${domain}:${type} (${sev.level})`,
              }).awarded;
            }
          }

          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        if (report.status === 'new' && data.status === 'reviewed' && report.citizen_id) {
          void notifyCitizenStatus({
            citizenId: report.citizen_id,
            event: 'reviewed',
            address: report.address,
            reportId: id,
            pointsAwarded: awardedTotal,
            lang,
          });
        }
        logOperatorAction(db, operator, {
          action: 'report_review',
          targetType: 'report',
          targetId: id,
          details: `${domain}:${type} (${data.status})`,
        });
        return send(res, 200, decorate(db, getReport.get(id)));
      }

      throw new RequestError(404, msg(lang, 'notFound'));
    } catch (error) {
      if (!(error instanceof RequestError)) console.error(error);
      if (!res.headersSent) {
        if (error.headers) for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
        send(res, error.status ?? 500, { error: error.status ? error.message : msg(lang, 'serverError') });
      }
    }
  });

  server.on('close', () => {
    clearInterval(pruneTimer);
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    db.close();
  });

  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 4177);
  const password = process.env.OPERATOR_PASSWORD || randomBytes(12).toString('hex');
  const trustFlyProxy = process.env.TOZAPULSE_TRUST_FLY_PROXY === '1';
  if (!['localhost', '127.0.0.1', '::1'].includes(host) && (!process.env.OPERATOR_PASSWORD || process.env.SECURE_COOKIES !== '1')) {
    throw new Error('Tarmoqda ishga tushirish uchun OPERATOR_PASSWORD va SECURE_COOKIES=1 sozlang, HTTPS proksi ishlating.');
  }
  if (trustFlyProxy && (!process.env.FLY_APP_NAME || host !== '0.0.0.0' || process.env.SECURE_COOKIES !== '1')) {
    throw new Error('Fly Proxy sozlamasi Fly.io va IPv4 tinglovchisini talab qiladi.');
  }
  const server = createApp({
    password,
    database: resolve(process.env.TOZAPULSE_DB || 'data/tozapulse.sqlite'),
    visionKey: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    resnetEndpoint: process.env.RESNET50_ENDPOINT || '',
    hfToken: process.env.HF_API_TOKEN || '',
    serviceScope: process.env.TOZAPULSE_SCOPE || 'city',
    emailSender: createEmailSender(process.env),
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    devOtp: process.env.TOZAPULSE_DEV_OTP === '1',
    secureCookies: process.env.SECURE_COOKIES === '1',
    trustFlyProxy,
  });
  server.listen(port, host, () => {
    console.log('TozaPulse: http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port);
    if (!process.env.OPERATOR_PASSWORD) console.log('Joriy seans uchun operator paroli: ' + password);
  });
}
