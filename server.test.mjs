import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from './server.mjs';
import {
  createEskizSender,
  createPlayMobileSender,
  createTelegramGatewaySender,
  createSmsSender,
  createOtpLimiter,
} from './lib/sms.mjs';
import { safeParseJson } from './lib/ai.mjs';
import { tierForPoints } from './lib/cleanspot.mjs';
import { computeSeverity } from './lib/ai.mjs';
import { evaluateGeofence, verifyProofGeofence } from './lib/geofence.mjs';

const password = 'integration-test-password';
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG2QAAAAASUVORK5CYII=';
const otherPhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8zwAAAgEBAScY42YAAAAASUVORK5CYII=';
const example = { address: 'Guliston, Navoiy 12', note: 'Konteyner to‘lgan', lat: 40.49, lng: 68.77, photo };

async function start(database, options) {
  const server = createApp({ password, database, devOtp: true, autoAnalyze: false, retryDelayMs: 0, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return {
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
    request: (path, method = 'GET', body, cookie, headers = {}) => fetch(base + path, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(cookie && { Cookie: cookie }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  };
}

async function registerCitizen(app, { fullName = 'Azizbek Karimov', phone = '+998901234567', password: pw = 'secret12' } = {}) {
  const reg = await app.request('/api/auth/register', 'POST', { fullName, phone, password: pw });
  assert.equal(reg.status, 201);
  const regBody = await reg.json();
  assert(regBody.devOtpCode);
  const verify = await app.request('/api/auth/verify', 'POST', { phone, code: regBody.devOtpCode });
  assert.equal(verify.status, 200);
  const cookie = verify.headers.get('set-cookie').split(';')[0];
  const data = await verify.json();
  return { cookie, citizen: data.citizen };
}

test('unit: CleanSpot 4-tier thresholds, severity scoring, and geofence polygons', () => {
  assert.equal(tierForPoints(0).tier, 1);
  assert.equal(tierForPoints(99).tier, 1);
  assert.equal(tierForPoints(100).tier, 2);
  assert.equal(tierForPoints(300).tier, 3);
  assert.equal(tierForPoints(700).tier, 4);

  const crit = computeSeverity({ domain: 'waste', type: 'hazardous', size: 'large', reportsCount: 4, aiSeverity: 92 });
  assert.equal(crit.level, 'critical');
  assert(crit.score >= 80);

  const low = computeSeverity({ domain: 'waste', type: 'household', size: 'small', reportsCount: 1 });
  assert.equal(low.level, 'low');

  assert.equal(evaluateGeofence({ lat: 40.49, lng: 68.78 }, 'city').allowed, true);
  assert.equal(evaluateGeofence({ lat: 40.25, lng: 68.50 }, 'city').allowed, false);
  assert.equal(evaluateGeofence({ lat: 40.25, lng: 68.50 }, 'region').allowed, true);
  assert.equal(evaluateGeofence({ lat: 41.30, lng: 69.24 }, 'region').allowed, false);
  assert.equal(evaluateGeofence({ lat: 41.30, lng: 69.24 }, 'republic').allowed, true);
  assert.equal(evaluateGeofence({ lat: 10.0, lng: 10.0 }, 'republic').allowed, false);

  assert.equal(verifyProofGeofence({ lat: 40.49, lng: 68.78 }, { lat: 40.4905, lng: 68.7805 }, 150).ok, true);
  assert.equal(verifyProofGeofence({ lat: 40.49, lng: 68.78 }, { lat: 40.50, lng: 68.78 }, 150).ok, false);
});

test('citizen KYC identification blocks anonymous reports and avoids excessive PII', async t => {
  const app = await start(':memory:');
  t.after(() => app.close());

  // Anonymous report must be rejected
  const anon = await app.request('/api/reports', 'POST', example);
  assert.equal(anon.status, 401);

  // Register minimal citizen + verify OTP
  const { cookie, citizen } = await registerCitizen(app, { fullName: 'Nodira Alimova', phone: '+998 91 555 22 11' });
  assert.equal(citizen.fullName, 'Nodira Alimova');
  assert.equal(citizen.maskedPhone, '+998 91 ••• •• 11');

  const me = await (await app.request('/api/auth/me', 'GET', undefined, cookie)).json();
  assert.equal(me.authenticated, true);
  assert.equal('phone' in me.citizen, false);

  // Logout clears session, login restores it
  await app.request('/api/auth/session', 'DELETE', undefined, cookie);
  assert.equal((await (await app.request('/api/auth/me', 'GET', undefined, cookie)).json()).authenticated, false);
  const login = await app.request('/api/auth/login', 'POST', { phone: '915552211', password: 'secret12' });
  assert.equal(login.status, 200);
});

test('resident submission, geofencing, concurrent duplicates, operator Proof-of-Work review, CleanSpot rewards, and persistence', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'tozapulse-test-'));
  const database = join(directory, 'test.sqlite');
  let app = await start(database);
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const page = await app.request('/');
  assert.match(await page.text(), /Yangi murojaat/u);
  assert.equal((await app.request('/app.js')).status, 200);
  assert.equal((await app.request('/i18n.js')).status, 200);
  assert.equal((await app.request('/api/reports')).status, 401);

  const { cookie: citizenCookie } = await registerCitizen(app);

  // Out of geofence coordinate rejected
  const outOfZone = await app.request('/api/reports', 'POST', { ...example, lat: 41.31, lng: 69.24 }, citizenCookie);
  assert.equal(outOfZone.status, 400);

  // Bad photo / coords rejected
  assert.equal((await app.request('/api/reports', 'POST', { ...example, photo: 'data:image/png;base64,YQ==' }, citizenCookie)).status, 400);
  assert.equal((await app.request('/api/reports', 'POST', { ...example, lng: 200 }, citizenCookie)).status, 400);

  // Concurrent duplicate submission dedupes properly
  const requests = await Promise.all([
    app.request('/api/reports', 'POST', example, citizenCookie),
    app.request('/api/reports', 'POST', { ...example, address: ' guliston,  Navoiy 12 ' }, citizenCookie),
  ]);
  assert.deepEqual(requests.map(result => result.status).sort(), [200, 201]);
  const [first, second] = await Promise.all(requests.map(result => result.json()));
  assert.equal(first.id, second.id);
  assert.equal(first.regionId, 'guliston');
  assert.equal(first.geofenceStatus, 'in_city');

  const path = '/api/reports/' + first.id;
  const tracking = '/api/tracking/' + first.id;
  const tracked = await (await app.request(tracking)).json();
  assert.equal(tracked.status, 'new');

  // Operator login & verify -> awards CleanSpot +10 (and +15 severity bonus since hazardous/large => high/critical!)
  const opLogin = await app.request('/api/session', 'POST', { password });
  assert.equal(opLogin.status, 200);
  const opCookie = opLogin.headers.get('set-cookie').split(';')[0];

  const review = await app.request(path, 'PATCH', { domain: 'waste', type: 'hazardous', size: 'large', status: 'reviewed', version: 1 }, opCookie);
  assert.equal(review.status, 200);
  const reviewedDoc = await review.json();
  assert.equal(reviewedDoc.severity_level, 'critical');

  // Citizen earned 10 (verified) + 15 (severity_bonus) = 25 EcoBall
  let csProfile = await (await app.request('/api/cleanspot/me', 'GET', undefined, citizenCookie)).json();
  assert.equal(csProfile.totalPoints, 25);

  // Assign crew & test Proof-of-Work anti-fraud + geofence
  const job = '/api/jobs/' + first.id;
  assert.equal((await app.request(job + '/assign', 'POST', { version: 2, crew: 'Guliston 1' }, opCookie)).status, 200);
  const pending = await (await app.request('/api/reports', 'GET', undefined, opCookie)).json();
  const crewPath = '/api/crew/' + pending.reports[0].crewToken;
  assert.equal((await app.request(crewPath)).status, 200);

  // Identical photo hash rejected
  assert.equal((await app.request(crewPath, 'POST', { version: 3, photo, lat: example.lat, lng: example.lng })).status, 400);
  // Outside 150m proof geofence rejected
  assert.equal((await app.request(crewPath, 'POST', { version: 3, photo: otherPhoto, lat: example.lat + 0.01, lng: example.lng })).status, 400);

  // Valid in-geofence proof moves status to proof_submitted (NOT resolved yet)
  const submitProof = await app.request(crewPath, 'POST', { version: 3, photo: otherPhoto, lat: example.lat + 0.0002, lng: example.lng });
  assert.equal(submitProof.status, 200);
  assert.equal((await (await app.request(tracking)).json()).status, 'proof_submitted');

  // Operator rejects proof -> returns to reviewed with reason
  const rejectProof = await app.request(job + '/verify-proof', 'POST', { version: 4, approve: false, reason: 'Xira rasm, yaqinroqdan oling' }, opCookie);
  assert.equal(rejectProof.status, 200);
  assert.equal((await (await app.request(tracking)).json()).status, 'reviewed');

  // Crew resubmits valid proof & operator approves -> resolved + +25 EcoBall!
  assert.equal((await app.request(crewPath, 'POST', { version: 5, photo: otherPhoto, lat: example.lat, lng: example.lng })).status, 200);
  const approveProof = await app.request(job + '/verify-proof', 'POST', { version: 6, approve: true }, opCookie);
  assert.equal(approveProof.status, 200);
  assert.equal((await (await app.request(tracking)).json()).status, 'resolved');
  assert.equal((await app.request(crewPath)).status, 404);

  csProfile = await (await app.request('/api/cleanspot/me', 'GET', undefined, citizenCookie)).json();
  assert.equal(csProfile.totalPoints, 50); // 25 + 25 = 50!
  // Redeem tier-1 50-point reward
  const redeem = await app.request('/api/cleanspot/redeem', 'POST', { rewardCode: 'eco_certificate' }, citizenCookie);
  assert.equal(redeem.status, 200);
  assert.match((await redeem.json()).voucherCode, /^CS-[A-F0-9]{4}-[A-F0-9]{4}$/u);

  // Persistence check across DB restart
  await app.close();
  app = await start(database);
  assert.equal((await (await app.request(tracking)).json()).status, 'resolved');
});

test('multi-domain Open311 reports, Open Data API privacy, and CleanSpot corroboration', async t => {
  const app = await start(':memory:');
  t.after(() => app.close());

  const { cookie: c1 } = await registerCitizen(app, { fullName: 'Ali Valiyev', phone: '+998901112233' });
  const { cookie: c2 } = await registerCitizen(app, { fullName: 'Malika Toshmatova', phone: '+998904445566' });

  // Submit road damage report + street lighting report
  const roadRes = await app.request('/api/reports', 'POST', {
    ...example,
    domain: 'road_damage',
    category: 'curb_damage',
    address: 'Guliston, Mustaqillik ko‘chasi',
    submissionId: randomUUID(),
  }, c1);
  assert.equal(roadRes.status, 201);
  const road = await roadRes.json();

  const lightRes = await app.request('/api/reports', 'POST', {
    ...example,
    lat: 40.485,
    lng: 68.785,
    domain: 'street_lighting',
    category: 'lamp_out',
    address: 'Guliston, Bahor mahallasi',
    submissionId: randomUUID(),
  }, c1);
  assert.equal(lightRes.status, 201);

  // c2 corroborates road damage via nearby lookup -> earns +5 EcoBall
  const { matches } = await (await app.request('/api/reports/nearby', 'POST', {
    lat: example.lat + 0.0002,
    lng: example.lng,
    domain: 'road_damage',
    category: 'curb_damage',
  }, c2)).json();
  assert.equal(matches.length, 1);

  const joinRes = await app.request('/api/reports', 'POST', {
    address: 'Guliston, Mustaqillik ko‘chasi yonida',
    note: 'Bordyur sinib ketgan',
    lat: example.lat + 0.0002,
    lng: example.lng,
    domain: 'road_damage',
    category: 'curb_damage',
    photo: null,
    matchToken: matches[0].token,
    submissionId: randomUUID(),
  }, c2);
  assert.equal(joinRes.status, 200);
  assert.equal((await joinRes.json()).id, road.id);

  const c2Profile = await (await app.request('/api/cleanspot/me', 'GET', undefined, c2)).json();
  assert.equal(c2Profile.totalPoints, 5);

  // Open311 public endpoints expose zero PII and grid-rounded coordinates
  const services = await (await app.request('/api/open/v1/services?lang=en')).json();
  assert(services.some(s => s.service_code === 'road_damage:curb_damage'));
  assert(services.some(s => s.service_code === 'street_lighting:lamp_out'));

  const openReqs = await (await app.request('/api/open/v1/requests?domain=road_damage')).json();
  assert.equal(openReqs.requests.length, 1);
  assert.equal(openReqs.requests[0].service_code, 'road_damage:curb_damage');
  assert.equal('phone' in openReqs.requests[0], false);
  assert.equal('citizen_id' in openReqs.requests[0], false);

  const geojson = await (await app.request('/api/open/v1/requests.geojson')).json();
  assert.equal(geojson.type, 'FeatureCollection');
  assert.equal(geojson.features.length, 2);

  const stats = await (await app.request('/api/open/v1/stats')).json();
  assert.equal(stats.totalReports, 2);
});

test('ResNet-50 + Gemini AI ensemble, live validation endpoint, and severity calculation', async t => {
  let resnetCalls = 0;
  let geminiCalls = 0;
  const app = await start(':memory:', {
    resnetEndpoint: 'http://resnet.local',
    visionKey: 'simulated-key',
    async resnetFetch(url) {
      resnetCalls++;
      assert.equal(url, 'http://resnet.local/classify');
      return Response.json({
        model: 'resnet-50',
        domain: 'road_damage',
        type: 'curb_damage',
        size: 'large',
        is_valid_issue: true,
        confidence: 0.88,
        severity_hint: 72,
        top_labels: [{ label: 'curb', score: 0.72 }, { label: 'pavement', score: 0.21 }],
        validation_reason: 'ResNet-50 detected broken curb',
      });
    },
    async visionFetch(url, options) {
      geminiCalls++;
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
      assert.equal(options.headers['x-goog-api-key'], 'simulated-key');
      if (geminiCalls === 1) {
        return Response.json({
          candidates: [{
            finishReason: 'STOP',
            content: {
              parts: [{
                text: JSON.stringify({
                  is_valid_issue: true,
                  validation_reason: 'Broken curbstone clearly visible on roadside.',
                  domain: 'road_damage',
                  type: 'curb_damage',
                  size: 'large',
                  severity_hint: 80,
                  confidence: 0.94,
                  labels: ['broken curb', 'roadside'],
                }),
              }],
            },
          }],
        });
      }
      return Response.json({
        candidates: [{
          finishReason: 'STOP',
          content: {
            parts: [{
              text: JSON.stringify({
                is_valid_issue: true,
                validation_reason: 'Hazardous barrel detected.',
                domain: 'waste',
                type: 'hazardous',
                size: 'large',
                severity_hint: 90,
                confidence: 0.91,
                labels: ['chemical drum'],
              }),
            }],
          },
        }],
      });
    },
  });
  t.after(() => app.close());

  const { cookie: citizenCookie } = await registerCitizen(app);

  // Live pre-validation endpoint runs ResNet-50 + Gemini ensemble
  const precheck = await app.request('/api/ai/validate', 'POST', { photo, domain: 'waste', category: 'unknown' }, citizenCookie);
  assert.equal(precheck.status, 200);
  const preJson = await precheck.json();
  assert.equal(preJson.provider, 'resnet50+gemini');
  assert.equal(preJson.domain, 'road_damage');
  assert.equal(preJson.type, 'curb_damage');
  assert.equal(preJson.valid, true);
  assert(preJson.severityScore >= 60);

  // Operator report analysis endpoint uses ensemble too
  const created = await (await app.request('/api/reports', 'POST', { ...example, consentProvider: 'gemini' }, citizenCookie)).json();
  const opLogin = await app.request('/api/session', 'POST', { password });
  const opCookie = opLogin.headers.get('set-cookie').split(';')[0];
  const analyzed = await app.request('/api/reports/' + created.id + '/analysis', 'POST', undefined, opCookie);
  assert.equal(analyzed.status, 200);
  const report = await analyzed.json();
  assert.equal(report.ai_provider, 'resnet50+gemini');
  assert.equal(report.ai_type, 'hazardous');
  assert.equal(report.ai_valid, true);
  assert.equal(report.severity_level, 'critical');
  assert(resnetCalls >= 2 && geminiCalls >= 2);
});

test('trilingual API error localization (uz / ru / en) and Fly proxy rate limits', async t => {
  const app = await start(':memory:', { trustFlyProxy: true });
  t.after(() => app.close());

  const ruAnon = await app.request('/api/reports', 'POST', example, undefined, { 'X-Lang': 'ru' });
  assert.equal(ruAnon.status, 401);
  assert.match((await ruAnon.json()).error, /Анонимные/u);

  const enAnon = await app.request('/api/reports', 'POST', example, undefined, { 'X-Lang': 'en' });
  assert.equal(enAnon.status, 401);
  assert.match((await enAnon.json()).error, /Anonymous submissions are disabled/u);

  const { cookie } = await registerCitizen(app);
  const draft = { ...example, submissionId: randomUUID() };
  const submitAs = ip => app.request('/api/reports', 'POST', draft, cookie, { 'Fly-Client-IP': ip });
  assert.equal((await submitAs('192.0.2.10')).status, 201);
  for (let i = 0; i < 11; i++) assert.equal((await submitAs('192.0.2.10')).status, 200);
  const limited = await submitAs('192.0.2.10');
  assert.equal(limited.status, 429);
  assert(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await submitAs('192.0.2.11')).status, 200);
});

test('SMS delivery: code goes only to the phone, never into the API response; cooldown and outage are handled', async t => {
  const sent = [];
  let failNext = false;
  const app = await start(':memory:', {
    devOtp: false,
    async smsSender(phone, code) {
      if (failNext) throw new Error('gateway down');
      sent.push({ phone, code });
    },
  });
  t.after(() => app.close());

  const phone = '+998933334455';
  const reg = await app.request('/api/auth/register', 'POST', { fullName: 'Dilnoza Rahimova', phone, password: 'secret12' });
  assert.equal(reg.status, 201);
  const body = await reg.json();
  assert.equal('devOtpCode' in body, false);
  assert.equal('pilotOtpCode' in body, false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].phone, phone);
  assert.match(sent[0].code, /^\d{6}$/u);

  // Immediate re-request is throttled to protect the SMS budget
  const again = await app.request('/api/auth/register', 'POST', { fullName: 'Dilnoza Rahimova', phone, password: 'secret12' });
  assert.equal(again.status, 429);
  assert(Number(again.headers.get('retry-after')) > 0);

  // Wrong code rejected, right code (the one delivered by SMS) accepted
  assert.equal((await app.request('/api/auth/verify', 'POST', { phone, code: '000000' })).status, 400);
  const ok = await app.request('/api/auth/verify', 'POST', { phone, code: sent[0].code });
  assert.equal(ok.status, 200);

  // Gateway outage surfaces as 502 and leaves no usable code behind
  failNext = true;
  const outage = await app.request('/api/auth/register', 'POST', { fullName: 'Jasur Qodirov', phone: '+998941112233', password: 'secret12' });
  assert.equal(outage.status, 502);
  assert.equal((await app.request('/api/auth/verify', 'POST', { phone: '+998941112233', code: '123456' })).status, 400);
});

test('registration is refused (not faked) when no SMS gateway is configured outside dev mode', async t => {
  const app = await start(':memory:', { devOtp: false });
  t.after(() => app.close());
  const reg = await app.request('/api/auth/register', 'POST', { fullName: 'Test User', phone: '+998901112233', password: 'secret12' });
  assert.equal(reg.status, 503);
  const config = await (await app.request('/api/config')).json();
  assert.equal(config.smsEnabled, false);
  assert.equal(config.devOtp, false);
});

test('Eskiz sender logs in, sends, and refreshes an expired token; OTP limiter caps per phone', async () => {
  const calls = [];
  let tokens = 0;
  let rejectOnce = true;
  const sender = createEskizSender({
    email: 'ops@example.uz', password: 'pw', from: '4546', template: 'TozaPulse kodi: {code}',
    async fetchImpl(url, options) {
      calls.push(url);
      if (url.endsWith('/auth/login')) { tokens++; return Response.json({ data: { token: 'token-' + tokens } }); }
      assert.equal(options.body.get('mobile_phone'), '998901234567');
      assert.equal(options.body.get('message'), 'TozaPulse kodi: 123456');
      if (rejectOnce) { rejectOnce = false; return new Response(null, { status: 401 }); }
      assert.equal(options.headers.Authorization, 'Bearer token-2');
      return Response.json({ status: 'waiting' });
    },
  });
  await sender('+998901234567', '123456');
  assert.deepEqual(calls.map(u => u.split('/api')[1]), ['/auth/login', '/message/sms/send', '/auth/login', '/message/sms/send']);

  const limiter = createOtpLimiter({ cooldownMs: 10, perPhoneHour: 2, perIpHour: 100 });
  assert.equal(limiter.check('1.1.1.1', '+998900000001', 0), null);
  assert.equal(limiter.check('1.1.1.1', '+998900000001', 5)?.reason, 'cooldown');
  assert.equal(limiter.check('1.1.1.1', '+998900000001', 20), null);
  assert.equal(limiter.check('1.1.1.1', '+998900000001', 40)?.reason, 'limit');
});

test('AI analysis runs automatically after a consented report and updates severity', async t => {
  const app = await start(':memory:', {
    autoAnalyze: true,
    visionKey: 'simulated-key',
    async visionFetch() {
      return Response.json({
        candidates: [{
          finishReason: 'STOP',
          content: { parts: [{ text: JSON.stringify({
            is_valid_issue: true, validation_reason: 'Overflowing container.', domain: 'waste', type: 'household',
            size: 'large', severity_hint: 85, confidence: 0.9, labels: ['container'],
          }) }] },
        }],
      });
    },
  });
  t.after(() => app.close());
  const { cookie } = await registerCitizen(app);
  const created = await app.request('/api/reports', 'POST', { ...example, consentProvider: 'gemini' }, cookie);
  assert.equal(created.status, 201);
  const op = (await app.request('/api/session', 'POST', { password })).headers.get('set-cookie').split(';')[0];
  let report;
  for (let i = 0; i < 40 && !report?.ai_type; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    report = (await (await app.request('/api/reports', 'GET', undefined, op)).json()).reports[0];
  }
  assert.equal(report.ai_type, 'household');
  assert.equal(report.ai_valid, true);
  assert.equal(report.ai_provider, 'gemini');
  assert(report.severity_score > 30);
});

test('micro default scope (Guliston), /api/auth/resend-otp cooldown & PlayMobile sender', async t => {
  const sent = [];
  const app = await start(':memory:', {
    devOtp: false,
    async smsSender(phone, code) { sent.push({ phone, code }); },
  });
  t.after(() => app.close());

  const cfg = await (await app.request('/api/config')).json();
  assert.equal(cfg.serviceScope, 'city');
  assert.equal(cfg.regions.length, 1);
  assert.equal(cfg.regions[0].id, 'guliston');

  const phone = '+998907778899';
  const reg = await app.request('/api/auth/register', 'POST', { fullName: 'Bobur Karimov', phone, password: 'secret12' });
  assert.equal(reg.status, 201);

  // Cooldown enforced on immediate resend
  const resendBlocked = await app.request('/api/auth/resend-otp', 'POST', { phone });
  assert.equal(resendBlocked.status, 429);

  // Sirdaryo non-Guliston coordinate rejected under micro city scope
  const ver = await app.request('/api/auth/verify', 'POST', { phone, code: sent[0].code });
  const cookie = ver.headers.get('set-cookie').split(';')[0];
  const sirdaryoOut = await app.request('/api/reports', 'POST', { ...example, lat: 40.25, lng: 68.50 }, cookie);
  assert.equal(sirdaryoOut.status, 400);

  // PlayMobile sender + Eskiz error payload check
  const pmCalls = [];
  const pm = createPlayMobileSender({
    login: 'u', password: 'p', originator: '3700', template: 'Code: {code}',
    async fetchImpl(url, opts) {
      pmCalls.push({ url, body: JSON.parse(opts.body) });
      return Response.json({ status: 'ok' });
    },
  });
  await pm('+998901234567', '654321');
  assert.equal(pmCalls[0].body.messages[0].recipient, '998901234567');
  assert.equal(pmCalls[0].body.messages[0].sms.content.text, 'Code: 654321');

  const eskizErr = createEskizSender({
    email: 'a', password: 'b', template: '{code}',
    async fetchImpl(url) {
      if (url.endsWith('/auth/login')) return Response.json({ data: { token: 'tk' } });
      return Response.json({ status: 'error', message: 'Invalid template' });
    },
  });
  await assert.rejects(() => eskizErr('+998901234567', '111222'), /Invalid template/);
});

test('AI resilience: transient 503 retry, fallback model on 404, fenced JSON, hash cache, and failed status retry', async t => {
  const md = safeParseJson('```json\n{"type":"household","size":"small"}\n```');
  assert.equal(md.type, 'household');

  let calls = [];
  let failAll = false;
  const app = await start(':memory:', {
    autoAnalyze: true,
    visionKey: 'simulated-key',
    model: 'gemini-3.5-flash-lite',
    fallbackModel: 'gemini-3.5-flash',
    async visionFetch(url) {
      calls.push(url);
      if (failAll) return new Response(null, { status: 500 });
      // Call 1 returns transient 503, Call 2 returns 404 on primary, Call 3 succeeds on fallback with fenced JSON
      if (calls.length === 1) return new Response(null, { status: 503 });
      if (url.includes('gemini-3.5-flash-lite')) return new Response(null, { status: 404 });
      return Response.json({
        candidates: [{
          finishReason: 'STOP',
          content: {
            parts: [{
              text: '```json\n{"is_valid_issue":true,"validation_reason":"Broken lamp","domain":"street_lighting","type":"lamp_out","size":"medium","severity_hint":70,"confidence":0.9}\n```',
            }],
          },
        }],
      });
    },
  });
  t.after(() => app.close());

  const { cookie } = await registerCitizen(app);

  // Pre-validate triggers retry + fallback and caches result by photo hash
  const pre = await app.request('/api/ai/validate', 'POST', { photo, domain: 'waste', category: 'unknown' }, cookie);
  assert.equal(pre.status, 200);
  const preBody = await pre.json();
  assert.equal(preBody.domain, 'street_lighting');
  assert.equal(preBody.type, 'lamp_out');

  const countBeforeSecondValidate = calls.length;
  const preCached = await app.request('/api/ai/validate', 'POST', { photo, domain: 'waste', category: 'unknown' }, cookie);
  assert.equal(preCached.status, 200);
  assert.equal(calls.length, countBeforeSecondValidate, 'identical photo hash served from AI cache');

  // When background auto-analysis fails, ai_status becomes 'failed' and operator can retry
  failAll = true;
  const created = await (await app.request('/api/reports', 'POST', {
    ...example,
    photo: otherPhoto,
    consentProvider: 'gemini',
  }, cookie)).json();

  const op = (await app.request('/api/session', 'POST', { password })).headers.get('set-cookie').split(';')[0];
  let row;
  for (let i = 0; i < 40; i++) {
    await new Promise(resolve => setTimeout(resolve, 30));
    row = (await (await app.request('/api/reports', 'GET', undefined, op)).json()).reports[0];
    if (row.ai_status === 'failed') break;
  }
  assert.equal(row.ai_status, 'failed');

  // Recover and retry via operator button
  failAll = false;
  const retry = await app.request('/api/reports/' + created.id + '/analysis', 'POST', undefined, op);
  assert.equal(retry.status, 200);
  const retried = await retry.json();
  assert.equal(retried.ai_status, 'done');
  assert.equal(retried.ai_type, 'lamp_out');
});

test('Telegram Gateway sender sends verification codes and reports health states', async () => {
  const requests = [];
  let healthResponse = { ok: false, error: 'BALANCE_NOT_ENOUGH' };

  const sender = createTelegramGatewaySender({
    token: 'tg-test-token',
    ttl: 300,
    fetchImpl: async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ url, auth: init.headers?.Authorization, body });
      if (url.endsWith('/checkSendAbility')) {
        return new Response(JSON.stringify(healthResponse), { status: 200 });
      }
      if (url.endsWith('/sendVerificationMessage')) {
        return new Response(JSON.stringify({ ok: true, result: { request_id: 'req-42' } }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  assert.equal(sender.providerName, 'telegram_gateway');
  assert.equal(await sender.checkHealth(), 'low_balance');

  healthResponse = { ok: true, result: { request_id: 'check-1' } };
  assert.equal(await sender.checkHealth(), 'ok');

  healthResponse = { ok: false, error: 'UNAUTHORIZED' };
  assert.equal(await sender.checkHealth(), 'rejected');

  const delivery = await sender('+998901112233', '654321');
  assert.deepEqual(delivery, { channel: 'telegram', provider: 'telegram_gateway', requestId: 'req-42' });
  const sendReq = requests.find(r => r.url.endsWith('/sendVerificationMessage'));
  assert.equal(sendReq.auth, 'Bearer tg-test-token');
  assert.deepEqual(sendReq.body, { phone_number: '+998901112233', code: '654321', ttl: 300 });
});

test('hybrid auto OTP sender falls back from Telegram Gateway to Eskiz on error', async () => {
  const calls = [];
  const sender = createSmsSender(
    {
      SMS_PROVIDER: 'auto',
      TELEGRAM_GATEWAY_TOKEN: 'tg-token',
      ESKIZ_EMAIL: 'bot@eskiz.uz',
      ESKIZ_PASSWORD: 'secret',
      ESKIZ_FROM: '4546',
      SMS_TEMPLATE: 'Kod: {code}',
    },
    async (url, init = {}) => {
      calls.push(url);
      if (url.includes('gatewayapi.telegram.org/sendVerificationMessage')) {
        return new Response(JSON.stringify({ ok: false, error: 'BALANCE_NOT_ENOUGH' }), { status: 200 });
      }
      if (url.includes('gatewayapi.telegram.org/checkSendAbility')) {
        return new Response(JSON.stringify({ ok: false, error: 'BALANCE_NOT_ENOUGH' }), { status: 200 });
      }
      if (url.endsWith('/auth/login')) {
        return new Response(JSON.stringify({ data: { token: 'eskiz-jwt' } }), { status: 200 });
      }
      if (url.endsWith('/message/sms/send')) {
        assert.equal(init.headers.Authorization, 'Bearer eskiz-jwt');
        return new Response(JSON.stringify({ id: 'sms-1', status: 'waiting' }), { status: 200 });
      }
      if (url.endsWith('/auth/user')) {
        return new Response(JSON.stringify({ data: { id: 1 } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }
  );

  assert.equal(sender.providerName, 'telegram_gateway+eskiz');
  const delivery = await sender('+998901112233', '123456');
  assert.equal(delivery.channel, 'sms');
  assert.equal(delivery.provider, 'eskiz');
  assert.ok(calls.some(u => u.includes('gatewayapi.telegram.org/sendVerificationMessage')));
  assert.ok(calls.some(u => u.endsWith('/message/sms/send')));
  assert.equal(await sender.checkHealth(), 'ok');
});
