import { randomBytes } from 'node:crypto';
import { msg } from './i18n-server.mjs';

export const CLEANSPOT_TIERS = [
  {
    tier: 1,
    key: 'observer',
    minPoints: 0,
    maxPoints: 99,
    labels: { uz: 'Eko-Kuzatuvchi', ru: 'Эко-Наблюдатель', en: 'Eco Observer' },
  },
  {
    tier: 2,
    key: 'guardian',
    minPoints: 100,
    maxPoints: 299,
    labels: { uz: 'Mahalla Himoyachisi', ru: 'Защитник махалли', en: 'Neighborhood Guardian' },
  },
  {
    tier: 3,
    key: 'hero',
    minPoints: 300,
    maxPoints: 699,
    labels: { uz: 'Shahar Qahramoni', ru: 'Герой города', en: 'City Hero' },
  },
  {
    tier: 4,
    key: 'ambassador',
    minPoints: 700,
    maxPoints: null,
    labels: { uz: 'CleanSpot Elchisi', ru: 'Посол CleanSpot', en: 'CleanSpot Ambassador' },
  },
];

export const POINT_EVENTS = {
  report_verified: 10,
  severity_bonus: 15,
  report_resolved: 25,
  nearby_corroboration: 5,
};

export const DAILY_POINT_CAP = 150;

const DEFAULT_REWARDS = [
  {
    code: 'eco_certificate',
    cost: 50,
    min_tier: 1,
    titles: {
      uz: 'Raqamli "Toza Shahar" tashakkurnomasi',
      ru: 'Цифровой сертификат «Чистый город»',
      en: 'Digital "Clean City" Appreciation Certificate',
    },
    descriptions: {
      uz: 'Guliston shahar obodonlashtirish tashabbusidan rasmiy raqamli e’tirof.',
      ru: 'Официальное цифровое признание от инициативы благоустройства.',
      en: 'Official digital recognition from the city cleanliness initiative.',
    },
  },
  {
    code: 'tree_planting',
    cost: 150,
    min_tier: 2,
    titles: {
      uz: 'Sizning nomingizga daraxt ekish sertifikati',
      ru: 'Сертификат на посадку дерева от вашего имени',
      en: 'Tree Planting Certificate in Your Name',
    },
    descriptions: {
      uz: 'Mavsumiy ko‘chat ekish aksiyasida nomli daraxt va GPS pasporti.',
      ru: 'Именное дерево и GPS-паспорт во время сезонной акции озеленения.',
      en: 'Named sapling and GPS record during seasonal greening campaign.',
    },
  },
  {
    code: 'transit_bonus',
    cost: 300,
    min_tier: 3,
    titles: {
      uz: 'Jamoat transporti / kommunal chegirma kuponi',
      ru: 'Купон на городской транспорт / коммунальные услуги',
      en: 'Public Transit / Municipal Utility Discount Voucher',
    },
    descriptions: {
      uz: 'Hamkor shahar xizmatlari uchun 1 martalik chegirma kodi.',
      ru: 'Разовый промокод на городские сервисы-партнёры.',
      en: 'Single-use partner voucher for city transit or municipal services.',
    },
  },
  {
    code: 'ambassador_kit',
    cost: 700,
    min_tier: 4,
    titles: {
      uz: 'CleanSpot Elchisi rasmiy maqomi va to‘plami',
      ru: 'Официальный статус посла CleanSpot и набор',
      en: 'Official CleanSpot Ambassador Status & Kit',
    },
    descriptions: {
      uz: 'Shahar jamoatchilik kengashi e’tirofi va eko-hamjamiyat sovg‘a to‘plami.',
      ru: 'Признание общественного совета и подарочный эко-набор.',
      en: 'Civic council recognition and CleanSpot ambassador eco-kit.',
    },
  },
];

export function tierForPoints(totalPoints) {
  let current = CLEANSPOT_TIERS[0];
  for (const t of CLEANSPOT_TIERS) {
    if (totalPoints >= t.minPoints) current = t;
  }
  const next = CLEANSPOT_TIERS.find(t => t.tier === current.tier + 1) ?? null;
  const progressPct = next
    ? Math.min(100, Math.max(0, Math.round(((totalPoints - current.minPoints) / (next.minPoints - current.minPoints)) * 100)))
    : 100;
  return {
    ...current,
    nextTier: next ? { tier: next.tier, key: next.key, minPoints: next.minPoints, labels: next.labels } : null,
    pointsToNext: next ? Math.max(0, next.minPoints - totalPoints) : 0,
    progressPct,
  };
}

export function initCleanSpot(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cleanspot_ledger (
      id TEXT PRIMARY KEY,
      citizen_id TEXT NOT NULL REFERENCES citizens(id),
      event_type TEXT NOT NULL,
      report_id TEXT,
      points INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS cleanspot_idempotent
      ON cleanspot_ledger(citizen_id, event_type, COALESCE(report_id, ''));
    CREATE INDEX IF NOT EXISTS cleanspot_citizen_date
      ON cleanspot_ledger(citizen_id, created);
    CREATE TABLE IF NOT EXISTS rewards (
      code TEXT PRIMARY KEY,
      cost INTEGER NOT NULL,
      min_tier INTEGER NOT NULL DEFAULT 1,
      titles_json TEXT NOT NULL,
      descriptions_json TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS reward_redemptions (
      id TEXT PRIMARY KEY,
      citizen_id TEXT NOT NULL REFERENCES citizens(id),
      reward_code TEXT NOT NULL REFERENCES rewards(code),
      cost INTEGER NOT NULL,
      voucher_code TEXT NOT NULL,
      created TEXT NOT NULL
    );
  `);

  const upsertReward = db.prepare(`
    INSERT INTO rewards(code, cost, min_tier, titles_json, descriptions_json, active)
    VALUES(?, ?, ?, ?, ?, 1)
    ON CONFLICT(code) DO UPDATE SET
      cost = excluded.cost,
      min_tier = excluded.min_tier,
      titles_json = excluded.titles_json,
      descriptions_json = excluded.descriptions_json
  `);
  for (const r of DEFAULT_REWARDS) {
    upsertReward.run(r.code, r.cost, r.min_tier, JSON.stringify(r.titles), JSON.stringify(r.descriptions));
  }
}

export function awardPoints(db, { citizenId, eventType, points, reportId = null, note = '' }) {
  if (!citizenId || !Number.isInteger(points) || points <= 0) return { awarded: 0, reason: 'invalid' };
  const citizen = db.prepare('SELECT id, verified FROM citizens WHERE id = ?').get(citizenId);
  if (!citizen || citizen.verified !== 1) return { awarded: 0, reason: 'unverified' };

  const existing = db.prepare(`
    SELECT 1 FROM cleanspot_ledger
    WHERE citizen_id = ? AND event_type = ? AND COALESCE(report_id, '') = COALESCE(?, '')
  `).get(citizenId, eventType, reportId ?? '');
  if (existing) return { awarded: 0, reason: 'already_awarded' };

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const dailyRow = db.prepare(`
    SELECT COALESCE(SUM(points), 0) AS today_total
    FROM cleanspot_ledger
    WHERE citizen_id = ? AND points > 0 AND created LIKE ?
  `).get(citizenId, `${todayPrefix}%`);
  const remainingCap = Math.max(0, DAILY_POINT_CAP - (dailyRow?.today_total ?? 0));
  const grant = Math.min(points, remainingCap);
  if (grant <= 0) return { awarded: 0, reason: 'daily_cap_reached' };

  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO cleanspot_ledger(id, citizen_id, event_type, report_id, points, note, created)
    VALUES(?, ?, ?, ?, ?, ?, ?)
  `).run(randomBytes(12).toString('hex'), citizenId, eventType, reportId, grant, note, now);

  db.prepare(`
    UPDATE citizens
    SET total_points = total_points + ?, available_points = available_points + ?
    WHERE id = ?
  `).run(grant, grant, citizenId);

  return { awarded: grant, reason: 'ok' };
}

export function computeBadges(db, citizenId, totalPoints) {
  const counts = db.prepare(`
    SELECT
      COUNT(*) AS total_reports,
      SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved_reports,
      SUM(CASE WHEN type = 'hazardous' OR ai_type = 'hazardous' OR severity_level = 'critical' THEN 1 ELSE 0 END) AS critical_reports
    FROM reports
    WHERE citizen_id = ?
  `).get(citizenId) || { total_reports: 0, resolved_reports: 0, critical_reports: 0 };

  const badges = [];
  if ((counts.total_reports ?? 0) >= 1) badges.push('first_report');
  if ((counts.critical_reports ?? 0) >= 1) badges.push('hazard_spotter');
  if ((counts.resolved_reports ?? 0) >= 3) badges.push('community_cleaner');
  if (totalPoints >= 700) badges.push('tier4_ambassador');
  return badges;
}

export function getCitizenStatsForAuth(db, citizenId) {
  const row = db.prepare('SELECT total_points, available_points FROM citizens WHERE id = ?').get(citizenId);
  const totalPoints = row?.total_points ?? 0;
  const availablePoints = row?.available_points ?? 0;
  return {
    totalPoints,
    availablePoints,
    tier: tierForPoints(totalPoints),
    badges: computeBadges(db, citizenId, totalPoints),
  };
}

export function getCitizenCleanSpotProfile(db, citizenId, lang = 'uz') {
  const safeLang = ['uz', 'ru', 'en'].includes(lang) ? lang : 'uz';
  const stats = getCitizenStatsForAuth(db, citizenId);
  const ledger = db.prepare(`
    SELECT id, event_type, report_id, points, note, created
    FROM cleanspot_ledger
    WHERE citizen_id = ?
    ORDER BY created DESC
    LIMIT 20
  `).all(citizenId);

  const rewards = db.prepare('SELECT code, cost, min_tier, titles_json, descriptions_json FROM rewards WHERE active = 1 ORDER BY cost ASC').all().map(r => {
    const titles = JSON.parse(r.titles_json);
    const descriptions = JSON.parse(r.descriptions_json);
    return {
      code: r.code,
      cost: r.cost,
      minTier: r.min_tier,
      title: titles[safeLang] ?? titles.uz,
      description: descriptions[safeLang] ?? descriptions.uz,
      eligible: stats.tier.tier >= r.min_tier && stats.availablePoints >= r.cost,
    };
  });

  const redemptions = db.prepare(`
    SELECT rr.id, rr.reward_code, rr.cost, rr.voucher_code, rr.created, r.titles_json
    FROM reward_redemptions rr
    JOIN rewards r ON r.code = rr.reward_code
    WHERE rr.citizen_id = ?
    ORDER BY rr.created DESC
    LIMIT 15
  `).all(citizenId).map(item => {
    const titles = JSON.parse(item.titles_json);
    return {
      id: item.id,
      rewardCode: item.reward_code,
      title: titles[safeLang] ?? titles.uz,
      cost: item.cost,
      voucherCode: item.voucher_code,
      created: item.created,
    };
  });

  return {
    ...stats,
    tiers: CLEANSPOT_TIERS.map(t => ({ ...t, name: t.labels[safeLang] ?? t.labels.uz })),
    ledger,
    rewards,
    redemptions,
  };
}

export function redeemReward(db, citizenId, rewardCode, RequestError, lang = 'uz') {
  if (typeof rewardCode !== 'string' || !rewardCode.trim()) {
    throw new RequestError(400, msg(lang, 'rewardNotFound'));
  }
  const reward = db.prepare('SELECT code, cost, min_tier, titles_json FROM rewards WHERE code = ? AND active = 1').get(rewardCode.trim());
  if (!reward) throw new RequestError(404, msg(lang, 'rewardNotFound'));

  const voucherCode = 'CS-' + randomBytes(2).toString('hex').toUpperCase() + '-' + randomBytes(2).toString('hex').toUpperCase();
  const now = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    const citizen = db.prepare('SELECT id, total_points, available_points FROM citizens WHERE id = ?').get(citizenId);
    if (!citizen) throw new RequestError(401, msg(lang, 'authRequired'));
    const tier = tierForPoints(citizen.total_points);
    if (tier.tier < reward.min_tier) {
      throw new RequestError(409, msg(lang, 'rewardNeedTier'));
    }
    if (citizen.available_points < reward.cost) {
      throw new RequestError(409, msg(lang, 'rewardNeedPoints'));
    }
    db.prepare('UPDATE citizens SET available_points = available_points - ? WHERE id = ?')
      .run(reward.cost, citizenId);
    db.prepare('INSERT INTO reward_redemptions(id, citizen_id, reward_code, cost, voucher_code, created) VALUES(?, ?, ?, ?, ?, ?)')
      .run(randomBytes(12).toString('hex'), citizenId, reward.code, reward.cost, voucherCode, now);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return {
    redeemed: true,
    rewardCode: reward.code,
    cost: reward.cost,
    voucherCode,
    created: now,
  };
}

function publicDisplayName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/u).filter(Boolean);
  if (parts.length <= 1) return parts[0] || 'Fuqaro';
  return parts[0] + ' ' + parts[1][0] + '.';
}

export function getLeaderboard(db, regionId = null, limit = 10) {
  const rows = regionId
    ? db.prepare(`
        SELECT c.id, c.full_name, c.total_points,
          (SELECT COUNT(*) FROM reports r WHERE r.citizen_id = c.id AND r.status = 'resolved') AS resolved_count
        FROM citizens c
        WHERE c.verified = 1 AND EXISTS (SELECT 1 FROM reports r WHERE r.citizen_id = c.id AND r.region_id = ?)
        ORDER BY c.total_points DESC, resolved_count DESC
        LIMIT ?
      `).all(regionId, limit)
    : db.prepare(`
        SELECT c.id, c.full_name, c.total_points,
          (SELECT COUNT(*) FROM reports r WHERE r.citizen_id = c.id AND r.status = 'resolved') AS resolved_count
        FROM citizens c
        WHERE c.verified = 1
        ORDER BY c.total_points DESC, resolved_count DESC
        LIMIT ?
      `).all(limit);

  return rows.map((row, index) => {
    const t = tierForPoints(row.total_points);
    return {
      rank: index + 1,
      displayName: publicDisplayName(row.full_name),
      totalPoints: row.total_points,
      resolvedCount: row.resolved_count,
      tier: t.tier,
      tierKey: t.key,
      tierLabels: t.labels,
    };
  });
}
