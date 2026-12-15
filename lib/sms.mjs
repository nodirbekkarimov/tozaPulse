// OTP delivery for one-time verification codes.
// Providers: Telegram Gateway (primary when configured), Eskiz.uz, PlayMobile, Twilio, generic webhook.
// A sender is an async function (phone, code) => { channel, provider } with .providerName and optional .checkHealth().

const ESKIZ_BASE = 'https://notify.eskiz.uz/api';
const PLAYMOBILE_DEFAULT_URL = 'https://send.smsxabar.uz/broker-api/send';
const TELEGRAM_GATEWAY_BASE = 'https://gatewayapi.telegram.org';

function renderTemplate(template, code) {
  return template.replaceAll('{code}', code);
}

async function fetchWithSmsRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fn();
      if (res.status >= 500 && attempt === 0) continue;
      return res;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('SMS network error');
}

export function createEskizSender({ email, password, from = '4546', template, fetchImpl = fetch }) {
  let token = '';

  async function login() {
    const body = new URLSearchParams({ email, password });
    const res = await fetchWithSmsRetry(() =>
      fetchImpl(ESKIZ_BASE + '/auth/login', { method: 'POST', body, signal: AbortSignal.timeout(8000) })
    );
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
    return fetchWithSmsRetry(() =>
      fetchImpl(ESKIZ_BASE + '/message/sms/send', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
        body,
        signal: AbortSignal.timeout(8000),
      })
    );
  }

  async function send(phone, code) {
    if (!token) await login();
    let res = await post(phone, code);
    if (res.status === 401) {
      await login();
      res = await post(phone, code);
    }
    if (!res.ok) {
      let detail = '';
      try {
        const text = (await res.text()).trim();
        try {
          const j = JSON.parse(text);
          detail = j?.message ? String(j.message) : text;
        } catch {
          detail = text;
        }
      } catch {}
      throw new Error('Eskiz send failed: ' + res.status + (detail ? ' - ' + detail.slice(0, 200) : ''));
    }
    try {
      const data = await res.json();
      if (data?.status === 'error') throw new Error(data.message || 'Eskiz API rejected SMS');
    } catch (err) {
      if (err instanceof SyntaxError) return;
      throw err;
    }
  }

  send.providerName = 'eskiz';
  send.checkHealth = async () => {
    try {
      if (!token) await login();
      const res = await fetchImpl(ESKIZ_BASE + '/auth/user', {
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(4500),
      });
      await res.body?.cancel();
      if (res.status === 401) {
        await login();
        return 'ok';
      }
      return res.ok ? 'ok' : 'rejected';
    } catch {
      return 'unavailable';
    }
  };
  return send;
}

export function createPlayMobileSender({ login, password, originator = '3700', url = PLAYMOBILE_DEFAULT_URL, template, fetchImpl = fetch }) {
  const auth = 'Basic ' + Buffer.from(login + ':' + password).toString('base64');

  async function send(phone, code) {
    const cleanPhone = phone.replace(/^\+/u, '');
    const payload = {
      messages: [{
        recipient: cleanPhone,
        'message-id': 'tp-' + Date.now() + '-' + cleanPhone.slice(-4),
        sms: {
          originator,
          content: { text: renderTemplate(template, code) },
        },
      }],
    };
    const res = await fetchWithSmsRetry(() =>
      fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      })
    );
    if (!res.ok) throw new Error('PlayMobile send failed: ' + res.status);
  }

  send.providerName = 'playmobile';
  send.checkHealth = async () => 'ok';
  return send;
}

export function createTwilioSender({ accountSid, authToken, from, messagingServiceSid, template, fetchImpl = fetch }) {
  const auth = 'Basic ' + Buffer.from(accountSid + ':' + authToken).toString('base64');
  async function send(phone, code) {
    const body = new URLSearchParams({ To: phone, Body: renderTemplate(template, code) });
    if (messagingServiceSid) body.set('MessagingServiceSid', messagingServiceSid);
    else body.set('From', from);
    const res = await fetchWithSmsRetry(() =>
      fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, {
        method: 'POST',
        headers: { Authorization: auth },
        body,
        signal: AbortSignal.timeout(8000),
      })
    );
    if (!res.ok) throw new Error('Twilio send failed: ' + res.status);
  }
  send.providerName = 'twilio';
  send.checkHealth = async () => {
    try {
      const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}.json`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(4500),
      });
      await res.body?.cancel();
      return res.ok ? 'ok' : 'rejected';
    } catch {
      return 'unavailable';
    }
  };
  return send;
}

export function createWebhookSender({ url, template, fetchImpl = fetch }) {
  async function send(phone, code) {
    const res = await fetchWithSmsRetry(() =>
      fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, code, message: renderTemplate(template, code) }),
        signal: AbortSignal.timeout(8000),
      })
    );
    if (!res.ok) throw new Error('SMS webhook failed: ' + res.status);
    return { channel: 'sms', provider: 'webhook' };
  }
  send.providerName = 'webhook';
  send.checkHealth = async () => 'ok';
  return send;
}

export function createTelegramGatewaySender({ token, ttl = 600, fetchImpl = fetch }) {
  async function callGateway(method, payload, timeoutMs = 8000) {
    const res = await fetchWithSmsRetry(() =>
      fetchImpl(`${TELEGRAM_GATEWAY_BASE}/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      })
    );
    const json = await res.json().catch(() => null);
    return { res, json };
  }

  async function send(phone, code) {
    const { res, json } = await callGateway('sendVerificationMessage', {
      phone_number: phone,
      code: String(code),
      ttl,
    });
    if (!res.ok || !json?.ok) {
      throw new Error('Telegram Gateway failed: ' + (json?.error || res.status));
    }
    return {
      channel: 'telegram',
      provider: 'telegram_gateway',
      requestId: json?.result?.request_id ?? null,
    };
  }
  send.providerName = 'telegram_gateway';
  send.channel = 'telegram';
  send.checkHealth = async () => {
    try {
      const { res, json } = await callGateway(
        'checkSendAbility',
        { phone_number: '+998901234567' },
        4500
      );
      if (res.status === 401 || res.status === 403) return 'rejected';
      const err = String(json?.error || '');
      if (err === 'UNAUTHORIZED' || err === 'ACCESS_TOKEN_INVALID') return 'rejected';
      if (err === 'BALANCE_NOT_ENOUGH') return 'low_balance';
      if (!res.ok) return 'unavailable';
      return 'ok';
    } catch {
      return 'unavailable';
    }
  };
  return send;
}

// Wraps an ordered list of senders so primary failure transparently falls back to the next provider.
export function createFallbackSender(senders) {
  if (!Array.isArray(senders) || !senders.length) {
    throw new Error('createFallbackSender requires at least one sender');
  }
  if (senders.length === 1) return senders[0];

  async function send(phone, code) {
    const errors = [];
    for (const sender of senders) {
      try {
        const res = await sender(phone, code);
        return {
          channel: res?.channel || sender.channel || 'sms',
          provider: res?.provider || sender.providerName,
          ...(res?.requestId ? { requestId: res.requestId } : {}),
        };
      } catch (err) {
        errors.push(`${sender.providerName}: ${err.message}`);
      }
    }
    throw new Error(errors.join('; '));
  }
  send.providerName = senders.map(s => s.providerName).join('+');
  send.checkHealth = async () => {
    const statuses = await Promise.all(
      senders.map(s => (typeof s.checkHealth === 'function' ? s.checkHealth() : Promise.resolve('ok')))
    );
    if (statuses.includes('ok')) return 'ok';
    if (statuses.includes('low_balance')) return 'low_balance';
    if (statuses.includes('rejected')) return 'rejected';
    return 'unavailable';
  };
  return send;
}

function buildSmsProvider(provider, env, template, fetchImpl) {
  if (provider === 'eskiz' && env.ESKIZ_EMAIL && env.ESKIZ_PASSWORD) {
    return createEskizSender({
      email: env.ESKIZ_EMAIL,
      password: env.ESKIZ_PASSWORD,
      from: env.ESKIZ_FROM || '4546',
      template,
      fetchImpl,
    });
  }
  if (provider === 'playmobile' && env.PLAYMOBILE_LOGIN && env.PLAYMOBILE_PASSWORD) {
    return createPlayMobileSender({
      login: env.PLAYMOBILE_LOGIN,
      password: env.PLAYMOBILE_PASSWORD,
      originator: env.PLAYMOBILE_ORIGINATOR || '3700',
      url: env.PLAYMOBILE_URL || PLAYMOBILE_DEFAULT_URL,
      template,
      fetchImpl,
    });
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

// Builds a sender from environment-style config. Returns null when nothing is configured.
export function createSmsSender(env = process.env, fetchImpl = fetch) {
  const template = env.SMS_TEMPLATE || 'TozaPulse tasdiqlash kodi: {code}';
  const mode = (env.SMS_PROVIDER || '').trim().toLowerCase();
  const telegram = env.TELEGRAM_GATEWAY_TOKEN
    ? createTelegramGatewaySender({
        token: env.TELEGRAM_GATEWAY_TOKEN,
        ttl: Number(env.TELEGRAM_GATEWAY_TTL) || 600,
        fetchImpl,
      })
    : null;

  if (mode === 'telegram' || mode === 'telegram_gateway') {
    return telegram;
  }

  const smsOrder = ['eskiz', 'playmobile', 'twilio', 'webhook'];
  if (smsOrder.includes(mode)) {
    return buildSmsProvider(mode, env, template, fetchImpl);
  }

  // Hybrid auto mode: try Telegram Gateway first, then the first configured SMS provider.
  const smsFallback = smsOrder.map(name => buildSmsProvider(name, env, template, fetchImpl)).find(Boolean) || null;
  const senders = [telegram, smsFallback].filter(Boolean);
  if (!senders.length) return null;
  return senders.length === 1 ? senders[0] : createFallbackSender(senders);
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
