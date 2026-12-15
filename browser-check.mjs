import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from './server.mjs';

const browserRoot = mkdtempSync(join(tmpdir(), 'tp-browser-'));
const uploadBefore = join(browserRoot, 'before.png');
const uploadAfter = join(browserRoot, 'after.png');
writeFileSync(uploadBefore, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG2QAAAAASUVORK5CYII=', 'base64'));
writeFileSync(uploadAfter, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8zwAAAgEBAScY42YAAAAASUVORK5CYII=', 'base64'));

const password = 'browser-test-password';
const app = createApp({
  password,
  devOtp: true,
  visionKey: 'fixture',
  resnetEndpoint: 'http://resnet.fixture',
  resnetFetch: async () => Response.json({
    model: 'resnet-50',
    domain: 'road_damage',
    type: 'curb_damage',
    size: 'medium',
    is_valid_issue: true,
    confidence: 0.9,
    severity_hint: 70,
    top_labels: [{ label: 'curb', score: 0.8 }],
    validation_reason: 'ResNet-50 curb match',
  }),
  visionFetch: async () => Response.json({
    candidates: [{
      finishReason: 'STOP',
      content: {
        parts: [{
          text: JSON.stringify({
            is_valid_issue: true,
            validation_reason: 'Verified civic issue photo.',
            domain: 'road_damage',
            type: 'curb_damage',
            size: 'medium',
            severity_hint: 75,
            confidence: 0.92,
            labels: ['curb damage'],
          }),
        }],
      },
    }],
  }),
});

app.listen(0, '127.0.0.1');
await once(app, 'listening');
const base = 'http://127.0.0.1:' + app.address().port;
const chrome = spawn(
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ['--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=9230', '--user-data-dir=' + browserRoot, 'about:blank'],
  { windowsHide: true, stdio: 'ignore' }
);

let socket;
const exceptions = [];
try {
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    try {
      target = (await (await fetch('http://127.0.0.1:9230/json/list')).json()).find(x => x.type === 'page');
    } catch {
      await delay(250);
    }
  }
  assert(target, 'Chrome debugging target');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, 'open');

  let seq = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const data = JSON.parse(event.data);
    if (data.method === 'Runtime.exceptionThrown') exceptions.push(data.params.exceptionDetails);
    if (pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(Error(JSON.stringify(data.error)));
      else resolve(data.result);
    }
  });

  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });

  async function evaluate(expression) {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  async function until(expression) {
    for (let i = 0; i < 60; i++) {
      if (await evaluate(expression)) return;
      await delay(150);
    }
    throw Error('Timed out: ' + expression + ' / ' + await evaluate('document.body?.innerText.slice(-600)'));
  }

  const q = s => 'document.querySelector(' + JSON.stringify(s) + ')';
  const click = async selector => { await until(q(selector) + ' !== null'); await evaluate(q(selector) + '.click()'); };
  const fill = (selector, value) => evaluate(`${q(selector)}.value = ${JSON.stringify(value)}; ${q(selector)}.dispatchEvent(new Event('input', { bubbles: true }));`);
  const selectVal = (selector, value) => evaluate(`${q(selector)}.value = ${JSON.stringify(value)}; ${q(selector)}.dispatchEvent(new Event('change', { bubbles: true }));`);
  const visible = selector => q(selector) + '?.getClientRects().length > 0';

  async function file(selector, filePath = uploadBefore) {
    const { root } = await call('DOM.getDocument');
    const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId, selector });
    assert(nodeId, 'Missing file input ' + selector);
    await call('DOM.setFileInputFiles', { nodeId, files: [filePath] });
  }

  await call('Runtime.enable');
  await call('Page.enable');
  await call('Page.navigate', { url: base });
  await until('document.documentElement.dataset.appReady === "1"');
  await until(visible('#citizen-auth-panel'));

  // 1. Trilingual switcher check (UZ -> RU -> EN -> UZ)
  await click('button[data-lang="en"]');
  await until('document.documentElement.lang === "en"');
  await click('button[data-lang="ru"]');
  await until('document.documentElement.lang === "ru"');
  await click('button[data-lang="uz"]');
  await until('document.documentElement.lang === "uz"');
  console.log('Trilingual switcher: OK');

  // 1b. First-visit onboarding guide: opens automatically, walks through every step, then stays closed
  await until(visible('#guide-card'));
  const guideSteps = await evaluate(q('#guide-progress') + '.textContent.split(" / ")[1]');
  assert(Number(guideSteps) >= 6, 'resident guide has the full walkthrough');
  for (let i = 0; i < Number(guideSteps); i++) await click('#guide-next');
  await until('document.querySelector("#guide-card").hidden === true');
  await click('#help-btn');
  await until(visible('#guide-card'));
  await click('#guide-close');
  await until('document.querySelector("#guide-card").hidden === true');
  console.log('Onboarding guide (auto-start, step-through, re-open from help button): OK');

  // 2. Citizen KYC registration & Email OTP verification (no SMS)
  await fill('#auth-name', 'Sardor Karimov');
  await fill('#auth-email', 'sardor@example.uz');
  await fill('#auth-password', 'citizen123');
  await click('#auth-submit-btn');
  await until(visible('#citizen-otp-form'));
  await click('#citizen-otp-form button[type="submit"]');
  await until(visible('#report-form'));
  await until(visible('#resident-map canvas'));
  console.log('Citizen KYC registration & Email OTP verification: OK');

  // 3. Geofence & Map & Multi-domain & AI Precheck
  await selectVal('#resident-domain', 'road_damage');
  await selectVal('#resident-category', 'curb_damage');
  await fill('#address', 'Guliston, Mustaqillik 14');
  await fill('#manual-point', '40.490, 68.780');
  await until(q('#geofence-badge') + '.classList.contains("is-ok")');
  await file('#photo', uploadBefore);
  await until(visible('#ai-precheck'));
  await click('#ai-precheck');
  await until(q('#ai-precheck-result') + '.textContent.includes("RESNET50+GEMINI")');
  await click('#send');
  await until(q('#tracking-id') + '.value.length === 36');
  await until(visible('#my-reports-panel .my-report-card'));
  const tracking = await evaluate(q('#tracking-id') + '.value');
  console.log('Geofence, AI ResNet-50/Gemini precheck, and My Reports submit: OK');

  // 4. Multi-viewport responsive check across all 4 tabs (zero horizontal overflow)
  async function assertFitsViewport(label) {
    for (const [w, h, mob] of [[360, 780, true], [390, 844, true], [768, 1024, false], [1280, 900, false]]) {
      await call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: mob });
      await delay(120);
      const fit = await evaluate(`(() => {
        const header = document.querySelector('.top-inner')?.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          headerRight: header ? Math.round(header.right) : 0,
        };
      })()`);
      assert.equal(fit.overflow, false, `Horizontal overflow on ${label} at ${w}px (${fit.scrollWidth} > ${fit.innerWidth})`);
      assert(fit.headerRight <= w + 2, `Header overflow on ${label} at ${w}px (${fit.headerRight} > ${w})`);
    }
    await call('Emulation.clearDeviceMetricsOverride');
  }
  await assertFitsViewport('resident');

  // 5. Open Data & CleanSpot tabs (plus responsive checks)
  await click('#opendata-tab');
  await until(visible('#opendata-kpis .stat'));
  await until(visible('#opendata-domains .roadmap-card'));
  await assertFitsViewport('opendata');
  await click('#cleanspot-tab');
  await until(visible('.tier-card'));
  await assertFitsViewport('cleanspot');
  console.log('Responsive layout (360px, 390px, 768px, 1280px across tabs) & OpenData/CleanSpot: OK');

  // 6. Operator registration, self-service status check, confidential #admin login, 1-click approval, AI review, Crew Proof-of-Work upload + GPS, Operator verification -> CleanSpot points!
  await click('#operator-tab');
  await until(visible('#login-form'));
  // Public operator login must require email and never show admin form by default
  assert.equal(await evaluate(q('#super-admin-auth-panel') + '.hidden'), true);
  assert.equal(await evaluate(q('#op-email') + '.required'), true);

  await click('#op-mode-register');
  await until(visible('#operator-register-form'));
  await fill('#op-reg-name', 'Dilmurod Oper');
  await fill('#op-reg-email', 'dilmurod.op@guliston.uz');
  await fill('#op-reg-org', 'Guliston obodonlashtirish');
  await fill('#op-reg-password', 'operator123');
  await click('#operator-register-form button[type="submit"]');
  await until(visible('#operator-status-form'));
  await until(visible('#op-status-result .op-status-pending'));
  console.log('Operator self-registration & 3-step status card (no SMS): OK');

  // Reveal confidential moderator login via #admin hash
  await evaluate('window.location.hash = "#admin"');
  await until(visible('#super-admin-auth-panel'));
  await fill('#admin-password', password);
  await click('#admin-login-form button[type="submit"]');
  await until(visible('.report'));
  await until(visible('#pending-ops-banner'));
  await until(visible('#admin-operators'));
  await until(visible('.operator-card'));
  await evaluate('[...document.querySelectorAll(".operator-card button")].find(x => x.textContent.includes("Tasdiqlash")).click()');
  await until('document.querySelector(".operator-card .op-status-active") !== null');
  await until('document.querySelector("#pending-ops-banner").hidden === true');
  await until(visible('#guide-card'));
  assert.equal(await evaluate(q('#guide-title') + '.textContent.length > 0'), true);
  await click('#guide-close');
  assert.equal(await evaluate(visible('#operator-help')), true);
  await assertFitsViewport('operator');
  console.log('Confidential moderator #admin approval, pending banner, guide, and responsive checks: OK');

  await click('.report form button[type="submit"]');
  await until(visible('.report-actions input'));
  await fill('.report-actions input', 'Brigada Alpha');
  await evaluate('[...document.querySelectorAll(".report-actions button")].find(x => x.textContent === "Biriktirish").click()');
  await until(visible('a[href^="/#brigada="]'));

  const crewUrl = await evaluate(q('a[href^="/#brigada="]') + '.href');
  await call('Browser.grantPermissions', { origin: base, permissions: ['geolocation'] });
  await call('Emulation.setGeolocationOverride', { latitude: 40.4902, longitude: 68.7802, accuracy: 10 });
  await call('Page.navigate', { url: 'about:blank' });
  await call('Page.navigate', { url: crewUrl });
  await until('document.querySelector("main h1")?.textContent.includes("Proof of Work")');
  await evaluate('[...document.querySelectorAll("main button")].find(x => x.textContent.includes("GPS")).click()');
  await until('document.querySelector("main .coord-status").textContent.includes("Geofence")');
  await file('main input[type=file]', uploadAfter);
  await click('main form button[type="submit"]');
  await until('document.querySelector("main").innerText.includes("operator tekshiruviga yuborildi")');
  console.log('Crew GPS geofenced Proof-of-Work submission: OK');

  // Back to Operator to verify Proof of Work side-by-side
  await call('Page.navigate', { url: base + '/' });
  await until('document.documentElement.dataset.appReady === "1"');
  await click('#operator-tab');
  await until(visible('.proof-review-box'));
  await evaluate('[...document.querySelectorAll(".proof-review-box button")].find(x => x.textContent.includes("tasdiqlash")).click()');
  await until('document.querySelector(".report").textContent.includes("Bartaraf etilgan")');

  // Check citizen earned CleanSpot points & Before/After photos in My Reports
  await click('#cleanspot-tab');
  await until('document.querySelector("#cleanspot-profile").innerText.includes("50 EcoBall") || document.querySelector("#cleanspot-profile").innerText.includes("35 EcoBall")');
  console.log('Operator Proof-of-Work approval & CleanSpot award: OK');

  await click('#resident-tab');
  await until('document.querySelectorAll(".my-report-card img").length === 2');
  await assertFitsViewport('resident-my-reports');
  await click('#citizen-logout');
  await until(visible('#citizen-auth-panel'));
  await click('#auth-mode-login');
  await until(visible('#forgot-password-btn'));
  await click('#forgot-password-btn');
  await until(visible('#citizen-reset-request-form'));
  console.log('Citizen My Reports Before/After photos & Forgot Password UI: OK');

  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  console.log('All E2E browser checks passed with 0 runtime exceptions!');
} catch (err) {
  console.error('BROWSER CHECK FAILED:', err, 'EXCEPTIONS:', JSON.stringify(exceptions, null, 2));
  process.exitCode = 1;
} finally {
  socket?.close();
  chrome.kill();
  await app.close();
  await delay(300);
  try { rmSync(browserRoot, { recursive: true, force: true }); } catch {}
}
