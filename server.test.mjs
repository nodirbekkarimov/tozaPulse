import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApp } from './server.mjs';
import { initAuth } from './lib/auth.mjs';
import { createResendSender, createBrevoSender, createEmailWebhookSender, createEmailSender, buildMimeMessage } from './lib/email.mjs';
import { createGoogleTokenVerifier } from './lib/google-auth.mjs';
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

async function registerCitizen(app, { fullName = 'Azizbek Karimov', email = 'azizbek@example.com', phone = '', password: pw = 'secret12' } = {}) {
  const reg = await app.request('/api/auth/register', 'POST', { fullName, email, phone, password: pw });
  assert.equal(reg.status, 201);
  const regBody = await reg.json();
  assert(regBody.devOtpCode);
  const verify = await app.request('/api/auth/verify', 'POST', { email, code: regBody.devOtpCode });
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

  // Register minimal citizen via Email OTP (optional phone, no SMS)
  const { cookie, citizen } = await registerCitizen(app, {
    fullName: 'Nodira Alimova',
    email: 'nodira@example.uz',
    phone: '+998 91 555 22 11',
  });
  assert.equal(citizen.fullName, 'Nodira Alimova');
  assert.equal(citizen.maskedEmail, 'no***@example.uz');
  assert.equal(citizen.maskedPhone, '+998 91 ••• •• 11');

  const me = await (await app.request('/api/auth/me', 'GET', undefined, cookie)).json();
  assert.equal(me.authenticated, true);
  assert.equal('email' in me.citizen, false);
  assert.equal('phone' in me.citizen, false);

  // Logout clears session, login restores it via email
  await app.request('/api/auth/session', 'DELETE', undefined, cookie);
  assert.equal((await (await app.request('/api/auth/me', 'GET', undefined, cookie)).json()).authenticated, false);
  const login = await app.request('/api/auth/login', 'POST', { identifier: 'nodira@example.uz', password: 'secret12' });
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

  const { cookie: c1 } = await registerCitizen(app, { fullName: 'Ali Valiyev', email: 'ali@example.uz' });
  const { cookie: c2 } = await registerCitizen(app, { fullName: 'Malika Toshmatova', email: 'malika@example.uz' });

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

test('Email OTP delivery: code goes only to email, never into the API response; cooldown and outage are handled', async t => {
  const sent = [];
  let failNext = false;
  const app = await start(':memory:', {
    devOtp: false,
    async emailSender(email, code, opts) {
      if (failNext) throw new Error('mail server down');
      sent.push({ email, code, opts });
    },
  });
  t.after(() => app.close());

  const email = 'dilnoza@example.uz';
  const reg = await app.request('/api/auth/register', 'POST', { fullName: 'Dilnoza Rahimova', email, password: 'secret12' });
  assert.equal(reg.status, 201);
  const body = await reg.json();
  assert.equal('devOtpCode' in body, false);
  assert.equal(body.channel, 'email');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].email, email);
  assert.match(sent[0].code, /^\d{6}$/u);

  // Immediate re-request is throttled
  const again = await app.request('/api/auth/register', 'POST', { fullName: 'Dilnoza Rahimova', email, password: 'secret12' });
  assert.equal(again.status, 429);
  assert(Number(again.headers.get('retry-after')) > 0);

  // Wrong code rejected, right code accepted
  assert.equal((await app.request('/api/auth/verify', 'POST', { email, code: '000000' })).status, 400);
  const ok = await app.request('/api/auth/verify', 'POST', { email, code: sent[0].code });
  assert.equal(ok.status, 200);

  // Email outage surfaces as 502 and leaves no usable code behind
  failNext = true;
  const outage = await app.request('/api/auth/register', 'POST', { fullName: 'Jasur Qodirov', email: 'jasur@example.uz', password: 'secret12' });
  assert.equal(outage.status, 502);
  assert.equal((await app.request('/api/auth/verify', 'POST', { email: 'jasur@example.uz', code: '123456' })).status, 400);
});

test('registration is refused (not faked) when no email gateway is configured outside dev mode', async t => {
  const app = await start(':memory:', { devOtp: false });
  t.after(() => app.close());
  const reg = await app.request('/api/auth/register', 'POST', { fullName: 'Test User', email: 'test@example.uz', password: 'secret12' });
  assert.equal(reg.status, 503);
  const config = await (await app.request('/api/config')).json();
  assert.equal(config.emailEnabled, false);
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
    async emailSender(email, code) { sent.push({ email, code }); },
  });
  t.after(() => app.close());

  const cfg = await (await app.request('/api/config')).json();
  assert.equal(cfg.serviceScope, 'city');
  assert.equal(cfg.regions.length, 1);
  assert.equal(cfg.regions[0].id, 'guliston');

  const email = 'bobur@example.uz';
  const reg = await app.request('/api/auth/register', 'POST', { fullName: 'Bobur Karimov', email, password: 'secret12' });
  assert.equal(reg.status, 201);

  // Cooldown enforced on immediate resend
  const resendBlocked = await app.request('/api/auth/resend-otp', 'POST', { email });
  assert.equal(resendBlocked.status, 429);

  // Sirdaryo non-Guliston coordinate rejected under micro city scope
  const ver = await app.request('/api/auth/verify', 'POST', { email, code: sent[0].code });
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

test('Email OTP senders (Resend, Brevo, Webhook) and auto provider selection', async () => {
  const calls = [];
  const resend = createResendSender({
    apiKey: 're_test_123',
    from: 'TozaPulse <no-reply@tozapulse.uz>',
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/domains')) return new Response('{}', { status: 200 });
      return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 });
    },
  });
  const rRes = await resend('user@example.uz', '482910', { lang: 'uz', fullName: 'Aziz' });
  assert.deepEqual(rRes, { channel: 'email', provider: 'resend' });
  assert.equal(calls[0].body.to[0], 'user@example.uz');
  assert.match(calls[0].body.text, /482910/);
  assert.equal(await resend.checkHealth(), 'ok');

  const brevo = createBrevoSender({
    apiKey: 'xkeysib-test',
    from: 'no-reply@tozapulse.uz',
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/account')) return new Response('{}', { status: 401 });
      const body = JSON.parse(init.body);
      assert.equal(init.headers['api-key'], 'xkeysib-test');
      assert.equal(body.to[0].email, 'user@example.uz');
      return new Response(JSON.stringify({ messageId: 'b-1' }), { status: 201 });
    },
  });
  assert.deepEqual(await brevo('user@example.uz', '112233'), { channel: 'email', provider: 'brevo' });
  assert.equal(await brevo.checkHealth(), 'rejected');

  const hook = createEmailWebhookSender({
    url: 'https://mail.hook.local/send',
    fetchImpl: async () => new Response('{}', { status: 200 }),
  });
  assert.deepEqual(await hook('user@example.uz', '998877'), { channel: 'email', provider: 'webhook' });

  const autoSender = createEmailSender({ RESEND_API_KEY: 're_auto_key' });
  assert.equal(autoSender.providerName, 'resend');
  assert.equal(createEmailSender({}), null);
});

function signJwtRs256(privateKey, header, payload) {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${h}.${p}`);
  signer.end();
  const s = signer.sign(privateKey).toString('base64url');
  return `${h}.${p}.${s}`;
}

test('Google ID Token verifier validates RS256 JWKS and /api/auth/google creates & links verified citizen', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', use: 'sig', alg: 'RS256' };
  const clientId = '12345.apps.googleusercontent.com';
  const nowSec = 1_800_000_000;

  const verifyToken = createGoogleTokenVerifier({
    clientId,
    fetchImpl: async () => new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { 'cache-control': 'public, max-age=300' },
    }),
  });

  const validJwt = signJwtRs256(
    privateKey,
    { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' },
    {
      iss: 'https://accounts.google.com',
      aud: clientId,
      sub: 'google-user-101',
      email: 'Dilshod@gmail.com',
      email_verified: true,
      name: 'Dilshod Karimov',
      exp: nowSec + 300,
    }
  );
  const profile = await verifyToken(validJwt, { nowSec });
  assert.deepEqual(profile, {
    sub: 'google-user-101',
    email: 'dilshod@gmail.com',
    fullName: 'Dilshod Karimov',
    picture: null,
  });

  const wrongAud = signJwtRs256(
    privateKey,
    { alg: 'RS256', kid: 'test-kid-1' },
    { iss: 'https://accounts.google.com', aud: 'other-client', sub: '1', email: 'a@b.com', email_verified: true, exp: nowSec + 300 }
  );
  await assert.rejects(() => verifyToken(wrongAud, { nowSec }), /audience/);

  const unverifiedEmail = signJwtRs256(
    privateKey,
    { alg: 'RS256', kid: 'test-kid-1' },
    { iss: 'https://accounts.google.com', aud: clientId, sub: '1', email: 'a@b.com', email_verified: false, exp: nowSec + 300 }
  );
  await assert.rejects(() => verifyToken(unverifiedEmail, { nowSec }), /not verified/);

  const app = await start(':memory:', {
    googleClientId: clientId,
    verifyGoogleToken: async cred => verifyToken(cred, { nowSec }),
  });
  t.after(() => app.close());

  const cfg = await (await app.request('/api/config')).json();
  assert.equal(cfg.googleEnabled, true);
  assert.equal(cfg.googleClientId, clientId);

  const gLogin = await app.request('/api/auth/google', 'POST', { credential: validJwt });
  assert.equal(gLogin.status, 200);
  const gCookie = gLogin.headers.get('set-cookie').split(';')[0];
  const gBody = await gLogin.json();
  assert.equal(gBody.authenticated, true);
  assert.equal(gBody.citizen.authProvider, 'google');
  assert.equal(gBody.citizen.maskedEmail, 'di***@gmail.com');

  // Google-authenticated citizen can submit a civic report without SMS or phone
  const rep = await app.request('/api/reports', 'POST', { ...example, address: 'Guliston, Amir Temur 5' }, gCookie);
  assert.equal(rep.status, 201);

  // Password login explains to use Google when password_hash is NULL
  const pwAttempt = await app.request('/api/auth/login', 'POST', { identifier: 'dilshod@gmail.com', password: 'anypassword' });
  assert.equal(pwAttempt.status, 401);
});

test('Legacy SQLite citizens table migration preserves existing residents and supports NULL phone', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE citizens (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      phone TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 0,
      total_points INTEGER NOT NULL DEFAULT 0,
      available_points INTEGER NOT NULL DEFAULT 0,
      created TEXT NOT NULL
    );
    CREATE TABLE citizen_sessions (
      token TEXT PRIMARY KEY,
      citizen_id TEXT NOT NULL REFERENCES citizens(id),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE cleanspot_ledger (
      id TEXT PRIMARY KEY,
      citizen_id TEXT NOT NULL REFERENCES citizens(id),
      event_type TEXT NOT NULL,
      report_id TEXT,
      points INTEGER NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created TEXT NOT NULL
    );
    CREATE TABLE reward_redemptions (
      id TEXT PRIMARY KEY,
      citizen_id TEXT NOT NULL REFERENCES citizens(id),
      reward_code TEXT NOT NULL,
      cost INTEGER NOT NULL,
      voucher_code TEXT NOT NULL,
      created TEXT NOT NULL
    );
    INSERT INTO citizens(id, full_name, phone, password_hash, verified, total_points, available_points, created)
    VALUES('c1', 'Eski Fuqaro', '+998901234567', 'salt:hash', 1, 50, 50, '2026-01-01T00:00:00.000Z');
    INSERT INTO citizen_sessions(token, citizen_id, expires_at) VALUES('tok-1', 'c1', 9999999999999);
    INSERT INTO cleanspot_ledger(id, citizen_id, event_type, points, created) VALUES('led-1', 'c1', 'report_verified', 10, '2026-01-01T00:00:00.000Z');
    INSERT INTO reward_redemptions(id, citizen_id, reward_code, cost, voucher_code, created) VALUES('red-1', 'c1', 'eco_certificate', 50, 'CS-1111-2222', '2026-01-01T00:00:00.000Z');
  `);

  initAuth(db);

  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  const migrated = db.prepare('SELECT id, full_name, phone, auth_provider, total_points FROM citizens WHERE id = ?').get('c1');
  assert.equal(migrated.full_name, 'Eski Fuqaro');
  assert.equal(migrated.phone, '+998901234567');
  assert.equal(migrated.auth_provider, 'phone');
  assert.equal(migrated.total_points, 50);

  db.prepare(`
    INSERT INTO citizens(id, full_name, email, phone, google_sub, auth_provider, password_hash, verified, created)
    VALUES('c2', 'Google Fuqaro', 'google@example.com', NULL, 'sub-2', 'google', NULL, 1, '2026-12-15T00:00:00.000Z')
  `).run();
  const gRow = db.prepare('SELECT email, phone FROM citizens WHERE id = ?').get('c2');
  assert.equal(gRow.email, 'google@example.com');
  assert.equal(gRow.phone, null);
  db.close();
});

test('Stage 4 Operator RBAC: register without SMS, pending block, Super Admin approval, audit KPIs, instant suspend, password reset', async t => {
  const app = await start(':memory:');
  t.after(() => app.close());

  const { cookie: citizenCookie } = await registerCitizen(app, { fullName: 'Murodjon', email: 'murod@example.uz' });
  const created = await (await app.request('/api/reports', 'POST', { ...example, address: 'Guliston, Navoiy 99' }, citizenCookie)).json();

  // Operator submits application without any phone/SMS
  const reg = await app.request('/api/operators/register', 'POST', {
    fullName: 'Sardorbek Operator',
    email: 'sardor.op@guliston.uz',
    organization: 'Guliston obodonlashtirish',
    position: 'Dispetcher',
    password: 'op-password-123',
  });
  assert.equal(reg.status, 201);
  const regJson = await reg.json();
  assert.equal(regJson.pendingApproval, true);
  assert.equal(regJson.operator.status, 'pending');
  const opId = regJson.operator.id;

  // Pending operator cannot log in yet
  const pendingLogin = await app.request('/api/session', 'POST', {
    email: 'sardor.op@guliston.uz',
    password: 'op-password-123',
  });
  assert.equal(pendingLogin.status, 403);

  // Super Admin logs in with master password and approves the operator
  const adminLogin = await app.request('/api/session', 'POST', { password });
  assert.equal(adminLogin.status, 200);
  assert.equal((await adminLogin.json()).operator.role, 'super_admin');
  const adminCookie = adminLogin.headers.get('set-cookie').split(';')[0];

  const approve = await app.request(`/api/operators/${opId}/approve`, 'POST', {}, adminCookie);
  assert.equal(approve.status, 200);
  assert.equal((await approve.json()).operator.status, 'active');

  // Approved operator logs in, gets blocked from admin routes (403), and handles reports
  const opLogin = await app.request('/api/session', 'POST', {
    email: 'sardor.op@guliston.uz',
    password: 'op-password-123',
  });
  assert.equal(opLogin.status, 200);
  const opBody = await opLogin.json();
  assert.equal(opBody.operator.role, 'operator');
  const opCookie = opLogin.headers.get('set-cookie').split(';')[0];

  assert.equal((await app.request('/api/operators', 'GET', undefined, opCookie)).status, 403);

  const reviewRes = await app.request('/api/reports/' + created.id, 'PATCH', {
    domain: 'waste',
    type: 'household',
    size: 'medium',
    status: 'reviewed',
    version: 1,
  }, opCookie);
  assert.equal(reviewRes.status, 200);

  const assignRes = await app.request('/api/jobs/' + created.id + '/assign', 'POST', {
    version: 2,
    crew: 'Brigada 7',
  }, opCookie);
  assert.equal(assignRes.status, 200);

  // Super Admin sees operator KPI stats and audit log entries
  const opsList = await (await app.request('/api/operators', 'GET', undefined, adminCookie)).json();
  const sardor = opsList.operators.find(o => o.id === opId);
  assert.equal(sardor.stats.reviewed, 1);
  assert.equal(sardor.stats.assigned, 1);
  assert.equal(sardor.stats.activeSessions, 1);

  const audit = await (await app.request(`/api/operators/audit?operatorId=${opId}`, 'GET', undefined, adminCookie)).json();
  assert.equal(audit.entries.some(e => e.action === 'report_review' && e.targetId === created.id), true);
  assert.equal(audit.entries.some(e => e.action === 'crew_assign' && e.details === 'Brigada 7'), true);

  // Super Admin suspends operator -> existing cookie is immediately rejected (401)
  const suspendRes = await app.request(`/api/operators/${opId}/suspend`, 'POST', { reason: 'Ta‘tilga chiqdi' }, adminCookie);
  assert.equal(suspendRes.status, 200);
  assert.equal((await app.request('/api/reports', 'GET', undefined, opCookie)).status, 401);

  // Reactivate + reset password -> new password works
  assert.equal((await app.request(`/api/operators/${opId}/approve`, 'POST', {}, adminCookie)).status, 200);
  assert.equal((await app.request(`/api/operators/${opId}/reset-password`, 'POST', { newPassword: 'new-strong-password-99' }, adminCookie)).status, 200);
  assert.equal((await app.request('/api/session', 'POST', { email: 'sardor.op@guliston.uz', password: 'op-password-123' })).status, 401);
  assert.equal((await app.request('/api/session', 'POST', { email: 'sardor.op@guliston.uz', password: 'new-strong-password-99' })).status, 200);
});

test('Stage 4 Admin confidentiality, decision emails, status checker, direct create, and brute-force lockout', async t => {
  const sentEmails = [];
  const emailSender = async () => {};
  emailSender.providerName = 'mock';
  emailSender.sendMail = async mail => {
    sentEmails.push(mail);
    return { channel: 'email', provider: 'mock' };
  };

  const app = await start(':memory:', { trustFlyProxy: true, emailSender });
  t.after(() => app.close());

  // 1. Unknown email on /api/operators/status
  const missingStatus = await app.request('/api/operators/status', 'POST', { email: 'nobody@guliston.uz' });
  assert.equal(missingStatus.status, 200);
  assert.deepEqual(await missingStatus.json(), { found: false, status: 'not_found' });

  // 2. Register operator -> check pending status + zero approvedBy leak
  const reg = await app.request('/api/operators/register', 'POST', {
    fullName: 'Madina Oper',
    email: 'madina.op@guliston.uz',
    organization: 'Guliston Eko',
    password: 'op-password-123',
  }, undefined, { 'Fly-Client-IP': '198.51.100.20' });
  assert.equal(reg.status, 201);
  const regBody = await reg.json();
  assert.equal('approvedBy' in regBody.operator, false);

  const pendingCheck = await app.request('/api/operators/status', 'POST', { email: 'madina.op@guliston.uz' });
  assert.equal(pendingCheck.status, 200);
  const pJson = await pendingCheck.json();
  assert.equal(pJson.found, true);
  assert.equal(pJson.status, 'pending');
  assert.equal('approvedBy' in pJson, false);

  // 3. Stricter admin brute-force lockout: 5 failures from one IP -> 6th returns 429
  for (let i = 0; i < 5; i++) {
    const failRes = await app.request('/api/session', 'POST', { adminMode: true, password: 'wrong-password-' + i }, undefined, { 'Fly-Client-IP': '203.0.113.9' });
    assert.equal(failRes.status, 401);
  }
  const lockedOut = await app.request('/api/session', 'POST', { adminMode: true, password }, undefined, { 'Fly-Client-IP': '203.0.113.9' });
  assert.equal(lockedOut.status, 429);

  // 4. Clean IP logs in as moderator; response never reveals an admin email
  const modLogin = await app.request('/api/session', 'POST', { adminMode: true, password }, undefined, { 'Fly-Client-IP': '203.0.113.10' });
  assert.equal(modLogin.status, 200);
  const modBody = await modLogin.json();
  assert.equal(modBody.operator.role, 'super_admin');
  assert.equal(modBody.operator.email, null);
  const modCookie = modLogin.headers.get('set-cookie').split(';')[0];

  // 5. Approve sends decision email with zero admin identity
  const appRes = await app.request(`/api/operators/${regBody.operator.id}/approve`, 'POST', {}, modCookie);
  assert.equal(appRes.status, 200);
  const appJson = await appRes.json();
  assert.equal(appJson.emailNotified, true);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, 'madina.op@guliston.uz');
  assert.equal(sentEmails[0].text.includes('super_admin'), false);

  const activeCheck = await (await app.request('/api/operators/status', 'POST', { email: 'madina.op@guliston.uz' })).json();
  assert.equal(activeCheck.status, 'active');

  // 6. Moderator creates an immediately active operator in 1 step
  const directCreate = await app.request('/api/operators/create', 'POST', {
    fullName: 'Farruh Oper',
    email: 'farruh.op@guliston.uz',
    organization: 'Guliston Yo‘llari',
    position: 'Inspektor',
    password: 'op-password-456',
  }, modCookie);
  assert.equal(directCreate.status, 201);
  const createdJson = await directCreate.json();
  assert.equal(createdJson.operator.status, 'active');
  assert.equal(createdJson.emailNotified, true);
  assert.equal(sentEmails.length, 2);

  // 7. Direct-created operator can sign in immediately
  const directLogin = await app.request('/api/session', 'POST', { email: 'farruh.op@guliston.uz', password: 'op-password-456' });
  assert.equal(directLogin.status, 200);
});

test('Citizen My Reports (Before/After photos), auto status emails, and forgot/reset password flow', async t => {
  const sent = [];
  const emailSender = async (email, code) => {
    sent.push({ kind: 'otp', to: email, code });
    return { channel: 'email', provider: 'mock' };
  };
  emailSender.providerName = 'mock';
  emailSender.sendMail = async mail => {
    const codeMatch = /\b(\d{6})\b/u.exec(mail.text || '');
    sent.push({ kind: 'mail', ...mail, code: codeMatch?.[1] || null });
    return { channel: 'email', provider: 'mock' };
  };

  const app = await start(':memory:', { devOtp: false, emailSender });
  t.after(() => app.close());

  // Register & verify citizen 1 via Email OTP
  const email = 'shahlo@example.uz';
  const reg1 = await app.request('/api/auth/register', 'POST', { fullName: 'Shahlo Karimova', email, password: 'old-password-1' });
  assert.equal(reg1.status, 201);
  const otp1 = sent.find(x => x.kind === 'otp' && x.to === email);
  const ver1 = await app.request('/api/auth/verify', 'POST', { email, code: otp1.code });
  assert.equal(ver1.status, 200);
  const c1Cookie = ver1.headers.get('set-cookie').split(';')[0];

  // Register & verify citizen 2
  const email2 = 'other@example.uz';
  await app.request('/api/auth/register', 'POST', { fullName: 'Boshqa Fuqaro', email: email2, password: 'other-password-1' });
  const otp2 = sent.find(x => x.kind === 'otp' && x.to === email2);
  const ver2 = await app.request('/api/auth/verify', 'POST', { email: email2, code: otp2.code });
  const c2Cookie = ver2.headers.get('set-cookie').split(';')[0];

  // Citizen 1 submits a report
  const repRes = await app.request('/api/reports', 'POST', { ...example, address: 'Guliston, Navbahor 7' }, c1Cookie);
  assert.equal(repRes.status, 201);
  const { id } = await repRes.json();

  // /api/reports/mine lists it without proof yet; Before photo returns 200, After proof returns 404
  const mine1 = await (await app.request('/api/reports/mine', 'GET', undefined, c1Cookie)).json();
  assert.equal(mine1.reports.length, 1);
  assert.equal(mine1.reports[0].id, id);
  assert.equal(mine1.reports[0].hasProof, false);
  assert.equal((await app.request(`/api/reports/mine/${id}/photo`, 'GET', undefined, c1Cookie)).status, 200);
  assert.equal((await app.request(`/api/reports/mine/${id}/proof`, 'GET', undefined, c1Cookie)).status, 404);

  // Ownership check: citizen 2 cannot access citizen 1's /api/reports/mine/:id/photo
  assert.equal((await app.request(`/api/reports/mine/${id}/photo`, 'GET', undefined, c2Cookie)).status, 404);

  // Moderator reviews -> assigns crew -> resolves with proof -> triggers 3 status emails
  const opCookie = (await app.request('/api/session', 'POST', { adminMode: true, password })).headers.get('set-cookie').split(';')[0];
  assert.equal((await app.request('/api/reports/' + id, 'PATCH', {
    domain: 'waste',
    type: 'household',
    size: 'medium',
    status: 'reviewed',
    version: 1,
  }, opCookie)).status, 200);
  assert.equal((await app.request(`/api/jobs/${id}/assign`, 'POST', { version: 2, crew: 'Brigada 3' }, opCookie)).status, 200);
  assert.equal((await app.request(`/api/jobs/${id}/finish`, 'POST', { version: 3, photo: otherPhoto }, opCookie)).status, 200);

  await new Promise(r => setTimeout(r, 30));
  const statusMails = sent.filter(x => x.kind === 'mail' && x.to === email && !x.subject.includes('parol'));
  assert.equal(statusMails.length, 3);
  assert.match(statusMails[0].text, /\+10 EcoBall/);
  assert.match(statusMails[1].text, /Brigada 3/);
  assert.match(statusMails[2].text, /\+25 EcoBall/);

  // Now My Reports shows resolved + hasProof: true + Proof photo returns 200
  const mine2 = await (await app.request('/api/reports/mine', 'GET', undefined, c1Cookie)).json();
  assert.equal(mine2.reports[0].status, 'resolved');
  assert.equal(mine2.reports[0].hasProof, true);
  assert.equal((await app.request(`/api/reports/mine/${id}/proof`, 'GET', undefined, c1Cookie)).status, 200);

  // Unregistered email on forgot-password returns clear 404 and sends no mail
  const unknownForgot = await app.request('/api/auth/forgot-password', 'POST', { email: 'unknown@example.uz' });
  assert.equal(unknownForgot.status, 404);
  const unknownJson = await unknownForgot.json();
  assert.match(unknownJson.error, /topilmadi/i);
  assert.equal(sent.some(x => x.to === 'unknown@example.uz'), false);

  // Unverified email citizen can also reset password & auto-verify
  const unverifiedEmail = 'unverified@example.uz';
  await app.request('/api/auth/register', 'POST', { fullName: 'Tasdiqlanmagan Fuqaro', email: unverifiedEmail, password: 'init-password-1' });
  const unvForgot = await app.request('/api/auth/forgot-password', 'POST', { email: unverifiedEmail });
  assert.equal(unvForgot.status, 200);
  const unvResetMail = sent.find(x => x.kind === 'mail' && x.to === unverifiedEmail && x.code);
  assert(unvResetMail?.code);
  const unvResetRes = await app.request('/api/auth/reset-password', 'POST', {
    email: unverifiedEmail,
    code: unvResetMail.code,
    newPassword: 'verified-password-2',
  });
  assert.equal(unvResetRes.status, 200);
  assert.equal((await unvResetRes.json()).authenticated, true);

  // RFC 5322 MIME builder check (Date, Message-ID, multipart/alternative, SMTP DATA end)
  const mime = buildMimeMessage({
    fromHeader: 'TozaPulse <nodirk193@gmail.com>',
    to: 'citizen@example.uz',
    subject: 'TozaPulse — Parolni tiklash kodi: 123456',
    text: 'Kodingiz: 123456',
    html: '<p>Kodingiz: <strong>123456</strong></p>',
    hostDomain: 'gmail.com',
  });
  assert.match(mime, /^Date: /m);
  assert.match(mime, /^Message-ID: <[^>]+@gmail\.com>/m);
  assert.match(mime, /^MIME-Version: 1\.0/m);
  assert.match(mime, /^Content-Type: multipart\/alternative; boundary="tp_/m);
  assert.match(mime, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(mime, /Content-Type: text\/html; charset=utf-8/);
  assert.equal(mime.endsWith('\r\n.\r\n'), true);

  // Forgot password -> 6-digit code sent via email -> reset invalidates old session & password
  const forgot = await app.request('/api/auth/forgot-password', 'POST', { email });
  assert.equal(forgot.status, 200);
  const resetMail = sent.find(x => x.kind === 'mail' && x.to === email && x.code);
  assert(resetMail?.code);

  const resetRes = await app.request('/api/auth/reset-password', 'POST', {
    email,
    code: resetMail.code,
    newPassword: 'new-citizen-password-2',
  });
  assert.equal(resetRes.status, 200);
  assert.equal((await resetRes.json()).reset, true);

  // Old cookie & old password rejected; new password succeeds
  assert.equal((await (await app.request('/api/auth/me', 'GET', undefined, c1Cookie)).json()).authenticated, false);
  assert.equal((await app.request('/api/auth/login', 'POST', { identifier: email, password: 'old-password-1' })).status, 401);
  assert.equal((await app.request('/api/auth/login', 'POST', { identifier: email, password: 'new-citizen-password-2' })).status, 200);
});
