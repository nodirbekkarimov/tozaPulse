import { randomBytes } from 'node:crypto';
import { meters, verifyProofGeofence } from './lib/geofence.mjs';
import { computeSeverity, verifyProofPhotos } from './lib/ai.mjs';
import { POINT_EVENTS, awardPoints } from './lib/cleanspot.mjs';
import { msg } from './lib/i18n-server.mjs';

export { meters };

export function initOperations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs(
      id TEXT PRIMARY KEY,
      crew TEXT NOT NULL DEFAULT '',
      proof BLOB,
      mime TEXT,
      closed TEXT
    );
    CREATE TABLE IF NOT EXISTS merged(child TEXT PRIMARY KEY, parent TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS crew_links(id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS pilots(
      id INTEGER PRIMARY KEY,
      day TEXT NOT NULL,
      baseline REAL NOT NULL,
      actual REAL NOT NULL,
      stops INTEGER NOT NULL,
      base_time REAL NOT NULL,
      actual_time REAL NOT NULL
    );
  `);

  const existingCols = new Set(
    db.prepare("SELECT name FROM pragma_table_info('jobs')").all().map(c => c.name)
  );
  const migrations = [
    ['proof_lat', 'REAL'],
    ['proof_lng', 'REAL'],
    ['proof_accuracy', 'REAL'],
    ['proof_distance_m', 'INTEGER'],
    ['proof_geofence_ok', 'INTEGER'],
    ['proof_hash', 'TEXT'],
    ['proof_submitted_at', 'TEXT'],
    ['proof_ai_verified', 'INTEGER'],
    ['proof_ai_score', 'REAL'],
    ['proof_ai_note', 'TEXT'],
    ['proof_verified_by', 'TEXT'],
    ['proof_rejection_reason', 'TEXT'],
  ];
  for (const [col, def] of migrations) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${def}`);
    }
  }
}

function parseLabels(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function normalizeReport(row) {
  const activeCrew = row.status === 'reviewed' || row.status === 'proof_submitted';
  return {
    ...row,
    domain: row.domain ?? 'waste',
    region_id: row.region_id ?? 'guliston',
    geofence_status: row.geofence_status ?? 'in_city',
    severity_score: row.severity_score ?? 30,
    severity_level: row.severity_level ?? 'low',
    ai_valid: row.ai_valid === null || row.ai_valid === undefined ? null : Boolean(row.ai_valid),
    ai_labels: parseLabels(row.ai_labels),
    ai_status: row.ai_status ?? (row.ai_type ? 'done' : 'idle'),
    ai_error: row.ai_error ?? null,
    consent: row.consent === 2,
    reporter_name: row.reporter_name ?? null,
    reporter_verified: Boolean(row.reporter_verified ?? row.citizen_id),
    crewToken: activeCrew ? (row.crewToken ?? null) : null,
    crew: row.crew ?? '',
    closed: row.closed ?? null,
    proof_lat: row.proof_lat ?? null,
    proof_lng: row.proof_lng ?? null,
    proof_accuracy: row.proof_accuracy ?? null,
    proof_distance_m: row.proof_distance_m ?? null,
    proof_geofence_ok: row.proof_geofence_ok === null || row.proof_geofence_ok === undefined ? null : Boolean(row.proof_geofence_ok),
    proof_submitted_at: row.proof_submitted_at ?? null,
    proof_ai_verified: row.proof_ai_verified === null || row.proof_ai_verified === undefined ? null : Boolean(row.proof_ai_verified),
    proof_ai_score: row.proof_ai_score ?? null,
    proof_ai_note: row.proof_ai_note ?? null,
    proof_verified_by: row.proof_verified_by ?? null,
    proof_rejection_reason: row.proof_rejection_reason ?? null,
  };
}

export function decorate(db, row) {
  const job = db.prepare(`
    SELECT crew, closed, proof_lat, proof_lng, proof_accuracy, proof_distance_m,
      proof_geofence_ok, proof_submitted_at, proof_ai_verified, proof_ai_score,
      proof_ai_note, proof_verified_by, proof_rejection_reason
    FROM jobs WHERE id = ?
  `).get(row.id);
  const link = db.prepare('SELECT token FROM crew_links WHERE id = ?').get(row.id);
  const citizen = row.citizen_id
    ? db.prepare('SELECT full_name, verified FROM citizens WHERE id = ?').get(row.citizen_id)
    : null;
  return normalizeReport({
    ...row,
    reporter_name: citizen?.full_name ?? row.reporter_name ?? null,
    reporter_verified: citizen?.verified ?? row.reporter_verified ?? 0,
    crewToken: link?.token ?? null,
    crew: job?.crew ?? '',
    closed: job?.closed ?? null,
    proof_lat: job?.proof_lat ?? null,
    proof_lng: job?.proof_lng ?? null,
    proof_accuracy: job?.proof_accuracy ?? null,
    proof_distance_m: job?.proof_distance_m ?? null,
    proof_geofence_ok: job?.proof_geofence_ok ?? null,
    proof_submitted_at: job?.proof_submitted_at ?? null,
    proof_ai_verified: job?.proof_ai_verified ?? null,
    proof_ai_score: job?.proof_ai_score ?? null,
    proof_ai_note: job?.proof_ai_note ?? null,
    proof_verified_by: job?.proof_verified_by ?? null,
    proof_rejection_reason: job?.proof_rejection_reason ?? null,
  });
}

export function operations({
  db,
  path,
  method,
  readJson,
  req,
  res,
  send,
  readPhoto,
  requireValue,
  RequestError,
  getReport,
  aiConfig = {},
  lang = 'uz',
  isCrewSubmission = false,
  actor = null,
  onAudit = null,
  onStatusNotify = null,
}) {
  const fail = message => { throw new RequestError(409, message); };

  if (path === '/api/pilots') {
    if (method === 'GET') return send(res, 200, db.prepare('SELECT * FROM pilots ORDER BY id DESC').all());
    if (method !== 'POST') throw new RequestError(405, msg(lang, 'methodNotAllowed'), { Allow: 'GET, POST' });
  }

  return run();

  async function run() {
    if (path === '/api/pilots' && method === 'POST') {
      const d = await readJson(req);
      requireValue(
        /^\d{4}-\d{2}-\d{2}$/.test(d.day) &&
        [d.baseline, d.actual, d.base_time, d.actual_time].every(n => Number.isFinite(n) && n > 0) &&
        Number.isInteger(d.stops) && d.stops > 0,
        'Pilot o‘lchovlarini tekshiring.'
      );
      db.prepare('INSERT INTO pilots(day, baseline, actual, stops, base_time, actual_time) VALUES(?, ?, ?, ?, ?, ?)')
        .run(d.day, d.baseline, d.actual, d.stops, d.base_time, d.actual_time);
      onAudit?.({ action: 'pilot_record', targetType: 'pilot', targetId: d.day, details: `${d.stops} bekat` });
      return send(res, 201, { saved: true });
    }

    const [, id, action] = path.match(/^\/api\/jobs\/([a-f0-9-]{36})\/(assign|finish|proof|merge|verify-proof)$/) ?? [];
    if (!id) throw new RequestError(404, msg(lang, 'notFound'));

    if (action === 'proof' && method === 'GET') {
      const job = db.prepare('SELECT proof, mime FROM jobs WHERE id = ? AND proof IS NOT NULL').get(id);
      if (!job) throw new RequestError(404, 'Dalil topilmadi.');
      res.writeHead(200, { 'Content-Type': job.mime });
      return res.end(job.proof);
    }

    requireValue(method === 'POST', 'Amal uchun POST kerak.');
    const d = await readJson(req);
    const now = new Date().toISOString();

    // Pre-validate photos & run external AI comparison outside transaction lock
    let uploadedProof = null;
    let proofGeo = { ok: null, distanceM: null };
    let proofAi = { verified: null, score: null, reason: null };

    if ((isCrewSubmission && action === 'finish') || action === 'finish') {
      uploadedProof = readPhoto(d.photo);
      const snapshot = db.prepare('SELECT id, lat, lng, hash, photo, mime, status FROM reports WHERE id = ?').get(id);
      if (!snapshot || db.prepare('SELECT 1 FROM merged WHERE child = ?').get(id)) fail('Murojaat faol emas.');
      if (uploadedProof.hash === snapshot.hash) {
        throw new RequestError(400, msg(lang, 'proofSamePhoto'));
      }
      if (isCrewSubmission) {
        const hasCoords = snapshot.lat !== null && snapshot.lng !== null;
        if (hasCoords) {
          const proofLat = d.lat ?? null;
          const proofLng = d.lng ?? null;
          if (!Number.isFinite(proofLat) || !Number.isFinite(proofLng) || Math.abs(proofLat) > 90 || Math.abs(proofLng) > 180) {
            throw new RequestError(400, msg(lang, 'proofGpsRequired'));
          }
          proofGeo = verifyProofGeofence(snapshot, { lat: proofLat, lng: proofLng }, 150);
          if (!proofGeo.ok) {
            throw new RequestError(400, `${msg(lang, 'proofOutsideGeofence')} (${proofGeo.distanceM} m)`);
          }
        }
      }
      proofAi = await verifyProofPhotos(
        { bytes: snapshot.photo, mime: snapshot.mime, hash: snapshot.hash },
        uploadedProof,
        aiConfig
      );
    }

    let auditEntry = null;
    let notifyPayload = null;
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = getReport.get(id);
      if (!current || db.prepare('SELECT 1 FROM merged WHERE child = ?').get(id)) fail('Murojaat faol emas.');
      if (current.version !== d.version) fail('Murojaat o‘zgardi. Yangilang.');

      if (action === 'assign') {
        requireValue(
          (current.status === 'reviewed' || current.status === 'proof_submitted') &&
          typeof d.crew === 'string' && d.crew.trim().length > 1 && d.crew.length <= 80,
          'Tasdiqlangan murojaat va brigada nomi kerak.'
        );
        db.prepare('INSERT INTO jobs(id, crew) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET crew = excluded.crew')
          .run(id, d.crew.trim());
        db.prepare('INSERT INTO crew_links(id, token) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET token = excluded.token')
          .run(id, randomBytes(32).toString('hex'));
        auditEntry = { action: 'crew_assign', targetType: 'report', targetId: id, details: d.crew.trim() };
        if (current.citizen_id) {
          notifyPayload = {
            citizenId: current.citizen_id,
            event: 'assigned',
            address: current.address,
            reportId: id,
            crew: d.crew.trim(),
            pointsAwarded: 0,
          };
        }
      } else if (action === 'finish') {
        const job = db.prepare('SELECT crew FROM jobs WHERE id = ?').get(id);
        if (!job?.crew || current.status !== 'reviewed') fail('Avval brigada biriktiring.');
        if (isCrewSubmission) {
          db.prepare(`
            UPDATE jobs SET
              proof = ?, mime = ?, proof_lat = ?, proof_lng = ?, proof_accuracy = ?,
              proof_distance_m = ?, proof_geofence_ok = ?, proof_hash = ?, proof_submitted_at = ?,
              proof_ai_verified = ?, proof_ai_score = ?, proof_ai_note = ?, proof_rejection_reason = NULL
            WHERE id = ?
          `).run(
            uploadedProof.bytes,
            uploadedProof.mime,
            Number.isFinite(d.lat) ? d.lat : null,
            Number.isFinite(d.lng) ? d.lng : null,
            Number.isFinite(d.accuracy) ? Math.round(d.accuracy) : null,
            proofGeo.distanceM,
            proofGeo.ok === null ? null : Number(Boolean(proofGeo.ok)),
            uploadedProof.hash,
            now,
            proofAi.verified === null ? null : Number(Boolean(proofAi.verified)),
            proofAi.score,
            proofAi.reason,
            id
          );
          db.prepare("UPDATE reports SET status = 'proof_submitted' WHERE id = ?").run(id);
        } else {
          const verifierLabel = actor?.role === 'super_admin'
            ? 'Tizim moderatsiyasi'
            : (actor?.fullName || 'operator');
          db.prepare(`
            UPDATE jobs SET
              proof = ?, mime = ?, closed = ?, proof_hash = ?, proof_submitted_at = ?,
              proof_ai_verified = ?, proof_ai_score = ?, proof_ai_note = ?,
              proof_verified_by = ?, proof_rejection_reason = NULL
            WHERE id = ?
          `).run(
            uploadedProof.bytes,
            uploadedProof.mime,
            now,
            uploadedProof.hash,
            now,
            proofAi.verified === null ? null : Number(Boolean(proofAi.verified)),
            proofAi.score,
            proofAi.reason,
            verifierLabel,
            id
          );
          db.prepare("UPDATE reports SET status = 'resolved' WHERE id = ?").run(id);
          let resolvedPoints = 0;
          if (current.citizen_id) {
            resolvedPoints = awardPoints(db, {
              citizenId: current.citizen_id,
              eventType: 'report_resolved',
              points: POINT_EVENTS.report_resolved,
              reportId: id,
              note: current.address,
            }).awarded;
            notifyPayload = {
              citizenId: current.citizen_id,
              event: 'resolved',
              address: current.address,
              reportId: id,
              crew: job.crew,
              pointsAwarded: resolvedPoints,
            };
          }
          auditEntry = { action: 'report_finish', targetType: 'report', targetId: id, details: current.address };
        }
      } else if (action === 'verify-proof') {
        if (current.status !== 'proof_submitted') fail(msg(lang, 'proofNotSubmitted'));
        const approve = Boolean(d.approve);
        if (approve) {
          const verifierLabel = actor?.role === 'super_admin'
            ? 'Tizim moderatsiyasi'
            : (actor?.fullName || 'operator');
          db.prepare("UPDATE jobs SET closed = ?, proof_verified_by = ?, proof_rejection_reason = NULL WHERE id = ?")
            .run(now, verifierLabel, id);
          db.prepare("UPDATE reports SET status = 'resolved' WHERE id = ?").run(id);
          let resolvedPoints = 0;
          if (current.citizen_id) {
            resolvedPoints = awardPoints(db, {
              citizenId: current.citizen_id,
              eventType: 'report_resolved',
              points: POINT_EVENTS.report_resolved,
              reportId: id,
              note: current.address,
            }).awarded;
            const jobCrew = db.prepare('SELECT crew FROM jobs WHERE id = ?').get(id)?.crew || '';
            notifyPayload = {
              citizenId: current.citizen_id,
              event: 'resolved',
              address: current.address,
              reportId: id,
              crew: jobCrew,
              pointsAwarded: resolvedPoints,
            };
          }
          auditEntry = { action: 'proof_approve', targetType: 'report', targetId: id, details: current.address };
        } else {
          const reason = typeof d.reason === 'string' ? d.reason.trim() : '';
          requireValue(reason.length >= 3 && reason.length <= 300, msg(lang, 'proofRejectReasonRequired'));
          db.prepare(`
            UPDATE jobs SET proof = NULL, mime = NULL, proof_submitted_at = NULL,
              proof_rejection_reason = ?, proof_verified_by = 'rejected'
            WHERE id = ?
          `).run(reason, id);
          db.prepare("UPDATE reports SET status = 'reviewed' WHERE id = ?").run(id);
          auditEntry = { action: 'proof_reject', targetType: 'report', targetId: id, details: reason };
        }
      } else if (action === 'merge') {
        const target = typeof d.target === 'string' && getReport.get(d.target);
        if (
          !target ||
          id === target.id ||
          current.status !== 'new' ||
          target.status === 'resolved' ||
          db.prepare('SELECT 1 FROM merged WHERE child = ?').get(target.id)
        ) {
          fail('Birlashtirish mumkin emas.');
        }
        requireValue(
          current.lat !== null && target.lat !== null &&
          meters(current, target) <= 100 &&
          Math.abs(Date.parse(current.created) - Date.parse(target.created)) <= 86400000,
          'Joy yoki vaqt mos kelmaydi.'
        );
        db.prepare('INSERT INTO merged(child, parent) VALUES(?, ?)').run(id, target.id);
        db.prepare('UPDATE merged SET parent = ? WHERE parent = ?').run(target.id, id);
        const nextReportsCount = target.reports + current.reports;
        const sev = computeSeverity({
          domain: target.domain,
          type: target.type !== 'unknown' ? target.type : (target.reported_type ?? 'unknown'),
          size: target.size,
          reportsCount: nextReportsCount,
        });
        db.prepare('UPDATE reports SET reports = ?, severity_score = ?, severity_level = ?, updated = ?, version = version + 1 WHERE id = ?')
          .run(nextReportsCount, sev.score, sev.level, now, target.id);
        auditEntry = { action: 'report_merge', targetType: 'report', targetId: id, details: '-> ' + target.id };
      } else {
        throw new RequestError(404, msg(lang, 'notFound'));
      }

      db.prepare('UPDATE reports SET updated = ?, version = version + 1 WHERE id = ?').run(now, id);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    if (auditEntry && !isCrewSubmission) {
      onAudit?.(auditEntry);
    }
    if (notifyPayload && !isCrewSubmission) {
      onStatusNotify?.(notifyPayload);
    }

    return send(res, 200, {
      saved: true,
      status: isCrewSubmission ? 'proof_submitted' : undefined,
      proofDistanceM: proofGeo.distanceM,
      proofGeofenceOk: proofGeo.ok,
      proofAiVerified: proofAi.verified,
      proofAiScore: proofAi.score,
    });
  }
}
