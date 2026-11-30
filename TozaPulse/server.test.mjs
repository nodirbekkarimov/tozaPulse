import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from './server.mjs';

const password = 'integration-test-password';
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG2QAAAAASUVORK5CYII=';
const example = { address: 'Guliston, Navoiy 12', note: 'Konteyner to‘lgan', lat: 40.49, lng: 68.77, photo };

async function start(database, options) {
  const server = createApp({ password, database, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return {
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
    request: (path, method = 'GET', body, cookie) => fetch(base + path, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(cookie && { Cookie: cookie }),
      },
      body: body && JSON.stringify(body),
    }),
  };
}

test('resident submission, concurrent duplicates, operator decisions and persistence', async t => {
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
  assert.equal((await app.request('/api/reports')).status, 401);
  assert.equal((await app.request('/api/session', 'POST', { password: 'incorrect' })).status, 401);
  assert.equal((await app.request('/api/reports', 'POST', { ...example, photo: 'data:image/png;base64,YQ==' })).status, 400);
  assert.equal((await app.request('/api/reports', 'POST', { ...example, lng: 200 })).status, 400);

  const requests = await Promise.all([
    app.request('/api/reports', 'POST', example),
    app.request('/api/reports', 'POST', { ...example, address: ' guliston,  Navoiy 12 ' }),
  ]);
  assert.deepEqual(requests.map(result => result.status).sort(), [200, 201]);
  const [first, second] = await Promise.all(requests.map(result => result.json()));
  assert.equal(first.id, second.id);
  const path = '/api/reports/' + first.id;
  const tracking = '/api/tracking/' + first.id;
  const tracked = await (await app.request(tracking)).json();
  assert.deepEqual(Object.keys(tracked).sort(), ['status', 'updated']);
  assert.equal(tracked.status, 'new');
  assert.equal((await app.request(path + '/photo')).status, 401);

  const login = await app.request('/api/session', 'POST', { password });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const feed = await (await app.request('/api/reports', 'GET', undefined, cookie)).json();
  assert.equal(feed.reports.length, 1);
  assert.equal(feed.reports[0].reports, 2);
  assert.equal((await app.request(path + '/photo', 'GET', undefined, cookie)).headers.get('content-type'), 'image/png');
  assert.equal((await app.request(path + '/analysis', 'POST', undefined, cookie)).status, 409);
  const assessment = { type: 'household', size: 'large', version: 1 };
  assert.equal((await app.request(path, 'PATCH', { ...assessment, status: 'resolved' }, cookie)).status, 409);
  const review = await app.request(path, 'PATCH', { ...assessment, status: 'reviewed' }, cookie);
  assert.equal(review.status, 200);
  assert.equal((await app.request(path, 'PATCH', { ...assessment, status: 'resolved' }, cookie)).status, 409);
  const job='/api/jobs/'+first.id;
  assert.equal((await app.request(job+'/finish','POST',{version:2,photo},cookie)).status,409);
  const child=await (await app.request('/api/reports','POST',{...example,address:'Guliston, boshqa mo‘ljal',lat:example.lat+.0001})).json();
  assert.equal((await app.request('/api/jobs/'+child.id+'/merge','POST',{target:first.id,version:1},cookie)).status,200);
  assert.equal((await (await app.request('/api/tracking/'+child.id)).json()).status,'reviewed');
  assert.equal((await app.request(job+'/assign','POST',{version:3,crew:'Guliston 1'},cookie)).status,200);
  const pending=await (await app.request('/api/reports','GET',undefined,cookie)).json();
  const crewPath='/api/crew/'+pending.reports[0].crewToken;
  assert.equal((await app.request(crewPath)).status,200);
  const complete=await app.request(crewPath,'POST',{version:4,photo});
  assert.equal((await app.request(crewPath)).status,404);
  assert.equal((await app.request(job+'/proof','GET',undefined,cookie)).status,200);
  assert.equal((await app.request(job+'/proof')).status,401);
  const pilot={day:'2026-11-29',baseline:14,actual:12,stops:4,base_time:65,actual_time:54};
  assert.equal((await app.request('/api/pilots','POST',pilot,cookie)).status,201);
  assert.equal((await (await app.request('/api/pilots','GET',undefined,cookie)).json())[0].actual,12);
  assert.equal(complete.status, 200);
  const reopened = await app.request('/api/reports', 'POST', example);
  assert.equal(reopened.status, 201);
  assert.notEqual((await reopened.json()).id, first.id);

  await app.close();
  app = await start(database);
  assert.equal((await (await app.request(tracking)).json()).status, 'resolved');
  assert.equal((await app.request(path + '/photo', 'GET', undefined, cookie)).status, 401);
});


test('AI requires consent, allows retry after provider failure, and saves an unconfirmed suggestion', async t => {
  let calls = 0;
  const app = await start(':memory:', {
    visionKey: 'simulated-key',
    async visionFetch(url, options) {
      calls++;
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
      const payload = JSON.parse(options.body);
      assert.equal(options.headers['x-goog-api-key'], 'simulated-key');
      assert.equal(payload.contents[0].parts[0].inlineData.data, photo.split(',')[1]);
      assert.equal(payload.generationConfig.responseMimeType,'application/json');
      assert.equal(options.body.includes(example.address), false);
      if (calls === 1) return new Response(null, { status: 503 });
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"type":"construction","size":"medium"}' }] } }],
      });
    },
  });
  t.after(() => app.close());
  const login = await app.request('/api/session', 'POST', { password });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const noConsent = await (await app.request('/api/reports', 'POST', example)).json();
  const consent = await (await app.request('/api/reports', 'POST', { ...example, address: 'Guliston, Navoiy 15', consentProvider: 'gemini' })).json();
  assert.equal((await app.request('/api/reports/' + noConsent.id + '/analysis', 'POST', undefined, cookie)).status, 409);
  assert.equal(calls, 0);
  const path = '/api/reports/' + consent.id + '/analysis';
  assert.equal((await app.request(path, 'POST', undefined, cookie)).status, 502);
  const result = await app.request(path, 'POST', undefined, cookie);
  assert.equal(result.status, 200);
  const assessment = await result.json();
  assert.equal(assessment.ai_type, 'construction');
  assert.equal(assessment.ai_size, 'medium');
  assert.equal(assessment.type, 'unknown');
  assert.equal(assessment.status, 'new');
});
