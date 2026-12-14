// SMS delivery for one-time verification codes.
// Providers: Eskiz.uz (Uzbekistan), Twilio (international), generic webhook.
// A sender is an async function (phone, code) => void that throws on failure.

const ESKIZ_BASE = 'https://notify.eskiz.uz/api';

function renderTemplate(template, code) {
  return template.replaceAll('{code}', code);
}

export function createEskizSender({ email, password, from = '4546', template, fetchImpl = fetch }) {
  let token = '';

  async function login() {
    const body = new URLSearchParams({ email, password });
    const res = await fetchImpl(ESKIZ_BASE + '/auth/login', { method: 'POST', body, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error('Eskiz login failed: ' + res.status);
    const json = await res.json();
    token = json?.data?.token || '';
    if (!token) throw new Error('Eskiz login returned no token');
  }

  async function post(phone, code) {
    const body = new URLSearchParams({
      mobile_phone: phone.replace(/^\+/u, ''),
      message: renderTemplate(template, code),
      from,
    });
    return fetchImpl(ESKIZ_BASE + '/message/sms/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body,
      signal: AbortSignal.timeout(8000),
    });
  }

  return async function send(phone, code) {
    if (!token) await login();
    let res = await post(phone, code);
    if (res.status === 401) {
      await login();
      res = await post(phone, code);
    }
    if (!res.ok) throw new Error('Eskiz send failed: ' + res.status);
  };
}

export function createTwilioSender({ accountSid, authToken, from, messagingServiceSid, template, fetchImpl = fetch }) {
  const auth = 'Basic ' + Buffer.from(accountSid + ':' + authToken).toString('base64');
  return async function send(phone, code) {
    const body = new URLSearchParams({ To: phone, Body: renderTemplate(template, code) });
    if (messagingServiceSid) body.set('MessagingServiceSid', messagingServiceSid);
    else body.set('From', from);
    const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: auth },
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error('Twilio send failed: ' + res.status);
  };
}

export function createWebhookSender({ url, template, fetchImpl = fetch }) {
  return async function send(phone, code) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, code, message: renderTemplate(template, code) }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error('SMS webhook failed: ' + res.status);
  };
}

// Builds a sender from environment-style config. Returns null when nothing is configured.
export function createSmsSender(env = process.env, fetchImpl = fetch) {
  const template = env.SMS_TEMPLATE || 'TozaPulse tasdiqlash kodi: {code}';
  const provider = (env.SMS_PROVIDER || (env.ESKIZ_EMAIL ? 'eskiz' : env.TWILIO_ACCOUNT_SID ? 'twilio' : env.SMS_PROVIDER_URL ? 'webhook' : '')).toLowerCase();
  if (provider === 'eskiz' && env.ESKIZ_EMAIL && env.ESKIZ_PASSWORD) {
    return createEskizSender({ email: env.ESKIZ_EMAIL, password: env.ESKIZ_PASSWORD, from: env.ESKIZ_FROM || '4546', template, fetchImpl });
  }
  if (provider === 'twilio' && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && (env.TWILIO_FROM || env.TWILIO_MESSAGING_SERVICE_SID)) {
    return createTwilioSender({
      accountSid: env.TWILIO_ACCOUNT_SID,
      authToken: env.TWILIO_AUTH_TOKEN,
      from: env.TWILIO_FROM,
      messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID,
      template,
      fetchImpl,
    });
  }
  if (provider === 'webhook' && env.SMS_PROVIDER_URL) {
    return createWebhookSender({ url: env.SMS_PROVIDER_URL, template, fetchImpl });
  }
  return null;
}

// Per-phone and per-IP limiter protecting SMS budget from abuse.
export function createOtpLimiter({ cooldownMs = 60_000, perPhoneHour = 5, perIpHour = 15 } = {}) {
  const phones = new Map();
  const ips = new Map();
  const hour = 3_600_000;

  function prune(map, now) {
    if (map.size < 500) return;
    for (const [key, list] of map) if (!list.some(t => now - t < hour)) map.delete(key);
  }

  return {
    // Returns null when allowed, otherwise { reason: 'cooldown' | 'limit', retryAfter }.
    check(ip, phone, now = Date.now()) {
      prune(phones, now);
      prune(ips, now);
      const p = (phones.get(phone) ?? []).filter(t => now - t < hour);
      const i = (ips.get(ip) ?? []).filter(t => now - t < hour);
      if (p.length && now - p[p.length - 1] < cooldownMs) {
        return { reason: 'cooldown', retryAfter: Math.ceil((cooldownMs - (now - p[p.length - 1])) / 1000) };
      }
      if (p.length >= perPhoneHour) return { reason: 'limit', retryAfter: Math.ceil((hour - (now - p[0])) / 1000) };
      if (i.length >= perIpHour) return { reason: 'limit', retryAfter: Math.ceil((hour - (now - i[0])) / 1000) };
      p.push(now);
      i.push(now);
      phones.set(phone, p);
      ips.set(ip, i);
      return null;
    },
  };
}
