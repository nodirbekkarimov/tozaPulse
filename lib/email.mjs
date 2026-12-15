// Email OTP delivery for one-time verification codes (zero external dependencies).
// Providers: Resend, Brevo, built-in SMTP (implicit TLS / STARTTLS), generic JSON webhook.

import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const EMAIL_COPY = {
  uz: {
    subject: code => `TozaPulse tasdiqlash kodi: ${code}`,
    greeting: name => (name ? `Assalomu alaykum, ${name}!` : 'Assalomu alaykum!'),
    lead: 'TozaPulse · Guliston platformasida hisobingizni tasdiqlash uchun 6 xonali kod:',
    expires: 'Kod 10 daqiqa davomida amal qiladi. Agar bu so‘rovni siz yubormagan bo‘lsangiz, xabarni e’tiborsiz qoldiring.',
    footer: 'TozaPulse · Guliston shahri muammolari monitoringi',
  },
  ru: {
    subject: code => `Код подтверждения TozaPulse: ${code}`,
    greeting: name => (name ? `Здравствуйте, ${name}!` : 'Здравствуйте!'),
    lead: 'Ваш 6-значный код для подтверждения аккаунта на платформе TozaPulse · Гулистан:',
    expires: 'Код действителен в течение 10 минут. Если вы не запрашивали код, просто проигнорируйте это письмо.',
    footer: 'TozaPulse · Мониторинг городских проблем Гулистана',
  },
  en: {
    subject: code => `TozaPulse verification code: ${code}`,
    greeting: name => (name ? `Hello, ${name}!` : 'Hello!'),
    lead: 'Use this 6-digit code to verify your TozaPulse · Guliston account:',
    expires: 'This code expires in 10 minutes. If you did not request it, you can safely ignore this email.',
    footer: 'TozaPulse · Guliston Civic Issue Monitoring',
  },
};

export function renderOtpEmail(code, { lang = 'uz', fullName = '' } = {}) {
  const copy = EMAIL_COPY[lang] || EMAIL_COPY.uz;
  const cleanCode = String(code ?? '').trim();
  const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
  const greeting = copy.greeting(cleanName);
  const subject = copy.subject(cleanCode);
  const text = `${greeting}\n\n${copy.lead}\n\n${cleanCode}\n\n${copy.expires}\n\n— ${copy.footer}`;
  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f3f7f4;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#11261c;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #d7e4dc;border-radius:14px;overflow:hidden;">
    <div style="background:#103c2c;color:#ecfdf5;padding:18px 24px;font-weight:700;font-size:18px;letter-spacing:0.2px;">
      TozaPulse <span style="opacity:0.8;font-weight:500;">· Guliston</span>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 12px;font-size:15px;">${escapeHtml(greeting)}</p>
      <p style="margin:0 0 18px;font-size:15px;line-height:1.5;color:#274235;">${escapeHtml(copy.lead)}</p>
      <div style="margin:18px 0;padding:16px 20px;background:#f2faf5;border:1px dashed #2e7d5b;border-radius:10px;text-align:center;">
        <span style="font-size:32px;font-weight:800;letter-spacing:8px;color:#103c2c;font-variant-numeric:tabular-nums;">${escapeHtml(cleanCode)}</span>
      </div>
      <p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:#546e61;">${escapeHtml(copy.expires)}</p>
    </div>
    <div style="padding:14px 24px;background:#f7fbf8;border-top:1px solid #e5efe9;font-size:12px;color:#5f786b;">
      ${escapeHtml(copy.footer)}
    </div>
  </div>
</body>
</html>`;
  return { subject, text, html };
}

export function renderOperatorDecisionEmail({
  decision = 'approved',
  fullName = '',
  organization = '',
  reason = '',
  appUrl = 'https://tozapulse.fly.dev/',
  lang = 'uz',
} = {}) {
  const isApproved = decision === 'approved';
  const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
  const cleanOrg = typeof organization === 'string' ? organization.trim() : '';
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  const cleanUrl = String(appUrl || 'https://tozapulse.fly.dev/');

  const templates = {
    uz: {
      subject: isApproved
        ? 'TozaPulse — Operator hisobingiz tasdiqlandi'
        : 'TozaPulse — Operator arizangiz holati yangilandi',
      greeting: cleanName ? `Assalomu alaykum, ${cleanName}!` : 'Assalomu alaykum!',
      body: isApproved
        ? `Sizning${cleanOrg ? ` (${cleanOrg})` : ''} TozaPulse operator hisobingiz tasdiqlandi. Endi Operator bo‘limida email va parolingiz bilan tizimga kirishingiz mumkin.`
        : `Afsuski, sizning${cleanOrg ? ` (${cleanOrg})` : ''} TozaPulse operatorlik arizangiz hozircha rad etildi.${cleanReason ? ` Sabab: ${cleanReason}` : ''}`,
      cta: isApproved ? 'Operator paneliga o‘tish' : '',
      footer: 'TozaPulse · Guliston shahri monitoring tizimi',
    },
    ru: {
      subject: isApproved
        ? 'TozaPulse — Ваш аккаунт оператора одобрен'
        : 'TozaPulse — Статус заявки оператора обновлён',
      greeting: cleanName ? `Здравствуйте, ${cleanName}!` : 'Здравствуйте!',
      body: isApproved
        ? `Ваш аккаунт оператора TozaPulse${cleanOrg ? ` (${cleanOrg})` : ''} одобрен. Теперь вы можете войти в раздел «Оператор» по email и паролю.`
        : `К сожалению, ваша заявка оператора TozaPulse${cleanOrg ? ` (${cleanOrg})` : ''} отклонена.${cleanReason ? ` Причина: ${cleanReason}` : ''}`,
      cta: isApproved ? 'Перейти в кабинет оператора' : '',
      footer: 'TozaPulse · Система мониторинга Гулистана',
    },
    en: {
      subject: isApproved
        ? 'TozaPulse — Your operator account is approved'
        : 'TozaPulse — Update on your operator application',
      greeting: cleanName ? `Hello, ${cleanName}!` : 'Hello!',
      body: isApproved
        ? `Your TozaPulse operator account${cleanOrg ? ` (${cleanOrg})` : ''} has been approved. You can now sign in to the Operator tab using your email and password.`
        : `Unfortunately, your TozaPulse operator application${cleanOrg ? ` (${cleanOrg})` : ''} was declined.${cleanReason ? ` Reason: ${cleanReason}` : ''}`,
      cta: isApproved ? 'Open Operator Workspace' : '',
      footer: 'TozaPulse · Guliston Monitoring Platform',
    },
  };

  const c = templates[lang] || templates.uz;
  const text = `${c.greeting}\n\n${c.body}${c.cta ? `\n\n${c.cta}: ${cleanUrl}` : ''}\n\n— ${c.footer}`;
  const ctaHtml = c.cta
    ? `<p style="margin:20px 0 0;"><a href="${escapeHtml(cleanUrl)}" style="display:inline-block;padding:12px 20px;background:#145a40;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:14px;">${escapeHtml(c.cta)}</a></p>`
    : '';
  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f3f7f4;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#11261c;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #d7e4dc;border-radius:14px;overflow:hidden;">
    <div style="background:#103c2c;color:#ecfdf5;padding:18px 24px;font-weight:700;font-size:18px;">
      TozaPulse <span style="opacity:0.8;font-weight:500;">· Guliston</span>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 12px;font-size:15px;">${escapeHtml(c.greeting)}</p>
      <p style="margin:0;font-size:15px;line-height:1.55;color:#274235;">${escapeHtml(c.body)}</p>
      ${ctaHtml}
    </div>
    <div style="padding:14px 24px;background:#f7fbf8;border-top:1px solid #e5efe9;font-size:12px;color:#5f786b;">
      ${escapeHtml(c.footer)}
    </div>
  </div>
</body>
</html>`;
  return { subject: c.subject, text, html };
}

export function renderPasswordResetEmail(code, { lang = 'uz', fullName = '' } = {}) {
  const cleanCode = String(code ?? '').trim();
  const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
  const copy = {
    uz: {
      subject: `TozaPulse parolni tiklash kodi: ${cleanCode}`,
      greeting: cleanName ? `Assalomu alaykum, ${cleanName}!` : 'Assalomu alaykum!',
      lead: 'TozaPulse hisobingiz parolini yangilash uchun 6 xonali tasdiqlash kodi:',
      expires: 'Kod 10 daqiqa amal qiladi. Agar parolni tiklashni siz so‘ramagan bo‘lsangiz, xabarni e’tiborsiz qoldiring.',
      footer: 'TozaPulse · Guliston shahri monitoring tizimi',
    },
    ru: {
      subject: `Код сброса пароля TozaPulse: ${cleanCode}`,
      greeting: cleanName ? `Здравствуйте, ${cleanName}!` : 'Здравствуйте!',
      lead: 'Ваш 6-значный код для сброса пароля аккаунта TozaPulse:',
      expires: 'Код действителен 10 минут. Если вы не запрашивали сброс пароля, проигнорируйте это письмо.',
      footer: 'TozaPulse · Система мониторинга Гулистана',
    },
    en: {
      subject: `TozaPulse password reset code: ${cleanCode}`,
      greeting: cleanName ? `Hello, ${cleanName}!` : 'Hello!',
      lead: 'Use this 6-digit code to reset your TozaPulse account password:',
      expires: 'This code expires in 10 minutes. If you did not request a password reset, please ignore this email.',
      footer: 'TozaPulse · Guliston Monitoring Platform',
    },
  }[lang] || {
    subject: `TozaPulse parolni tiklash kodi: ${cleanCode}`,
    greeting: cleanName ? `Assalomu alaykum, ${cleanName}!` : 'Assalomu alaykum!',
    lead: 'TozaPulse hisobingiz parolini yangilash uchun 6 xonali tasdiqlash kodi:',
    expires: 'Kod 10 daqiqa amal qiladi. Agar parolni tiklashni siz so‘ramagan bo‘lsangiz, xabarni e’tiborsiz qoldiring.',
    footer: 'TozaPulse · Guliston shahri monitoring tizimi',
  };

  const text = `${copy.greeting}\n\n${copy.lead}\n\n${cleanCode}\n\n${copy.expires}\n\n— ${copy.footer}`;
  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f3f7f4;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#11261c;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #d7e4dc;border-radius:14px;overflow:hidden;">
    <div style="background:#103c2c;color:#ecfdf5;padding:18px 24px;font-weight:700;font-size:18px;">
      TozaPulse <span style="opacity:0.8;font-weight:500;">· Guliston</span>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 12px;font-size:15px;">${escapeHtml(copy.greeting)}</p>
      <p style="margin:0 0 18px;font-size:15px;line-height:1.5;color:#274235;">${escapeHtml(copy.lead)}</p>
      <div style="margin:18px 0;padding:16px 20px;background:#f2faf5;border:1px dashed #2e7d5b;border-radius:10px;text-align:center;">
        <span style="font-size:32px;font-weight:800;letter-spacing:8px;color:#103c2c;font-variant-numeric:tabular-nums;">${escapeHtml(cleanCode)}</span>
      </div>
      <p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:#546e61;">${escapeHtml(copy.expires)}</p>
    </div>
    <div style="padding:14px 24px;background:#f7fbf8;border-top:1px solid #e5efe9;font-size:12px;color:#5f786b;">
      ${escapeHtml(copy.footer)}
    </div>
  </div>
</body>
</html>`;
  return { subject: copy.subject, text, html };
}

export function renderReportStatusEmail({
  event = 'reviewed',
  fullName = '',
  address = '',
  reportId = '',
  crew = '',
  pointsAwarded = 0,
  appUrl = 'https://tozapulse.fly.dev/',
  lang = 'uz',
} = {}) {
  const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
  const cleanAddr = typeof address === 'string' ? address.trim() : '';
  const cleanCrew = typeof crew === 'string' ? crew.trim() : '';
  const cleanId = typeof reportId === 'string' ? reportId.trim() : '';
  const pts = Number(pointsAwarded) || 0;
  const cleanUrl = String(appUrl || 'https://tozapulse.fly.dev/');

  const dict = {
    uz: {
      greeting: cleanName ? `Assalomu alaykum, ${cleanName}!` : 'Assalomu alaykum!',
      reviewed: {
        subject: 'TozaPulse — Murojaatingiz tasdiqlandi',
        body: `«${cleanAddr}» manzili bo‘yicha yuborgan murojaatingiz ko‘rib chiqildi va tasdiqlandi.${pts > 0 ? ` Sizga +${pts} EcoBall berildi!` : ''}`,
      },
      assigned: {
        subject: 'TozaPulse — Muammoga brigada biriktirildi',
        body: `«${cleanAddr}» manzilidagi murojaatingizni bartaraf etish uchun brigada${cleanCrew ? ` (${cleanCrew})` : ''} yo‘naltirildi.`,
      },
      resolved: {
        subject: 'TozaPulse — Muammo bartaraf etildi!',
        body: `Xushxabar! «${cleanAddr}» manzilidagi muammo bartaraf etildi va GPS dalili tasdiqlandi.${pts > 0 ? ` Sizga +${pts} EcoBall berildi!` : ''} Saytdagi «Mening murojaatlarim» bo‘limida «Oldin / Keyin» rasmlarini ko‘rishingiz mumkin.`,
      },
      cta: 'Mening murojaatlarimni ko‘rish',
      footer: 'TozaPulse · Guliston shahri monitoring tizimi',
    },
    ru: {
      greeting: cleanName ? `Здравствуйте, ${cleanName}!` : 'Здравствуйте!',
      reviewed: {
        subject: 'TozaPulse — Ваше обращение подтверждено',
        body: `Обращение по адресу «${cleanAddr}» проверено и подтверждено.${pts > 0 ? ` Вам начислено +${pts} EcoBall!` : ''}`,
      },
      assigned: {
        subject: 'TozaPulse — Назначена бригада',
        body: `На ваше обращение по адресу «${cleanAddr}» назначена бригада${cleanCrew ? ` (${cleanCrew})` : ''}.`,
      },
      resolved: {
        subject: 'TozaPulse — Проблема устранена!',
        body: `Отличные новости! Проблема по адресу «${cleanAddr}» устранена и подтверждена GPS-фотофиксацией.${pts > 0 ? ` Начислено +${pts} EcoBall!` : ''} Вы можете посмотреть фото «До / После» в разделе «Мои обращения».`,
      },
      cta: 'Открыть мои обращения',
      footer: 'TozaPulse · Система мониторинга Гулистана',
    },
    en: {
      greeting: cleanName ? `Hello, ${cleanName}!` : 'Hello!',
      reviewed: {
        subject: 'TozaPulse — Your report was verified',
        body: `Your report for "${cleanAddr}" has been reviewed and verified.${pts > 0 ? ` You earned +${pts} EcoBall!` : ''}`,
      },
      assigned: {
        subject: 'TozaPulse — Crew dispatched to your report',
        body: `A crew${cleanCrew ? ` (${cleanCrew})` : ''} has been assigned to resolve your report at "${cleanAddr}".`,
      },
      resolved: {
        subject: 'TozaPulse — Issue resolved!',
        body: `Good news! Your report at "${cleanAddr}" has been resolved and verified with GPS proof.${pts > 0 ? ` You earned +${pts} EcoBall!` : ''} View the Before / After photos in "My Reports".`,
      },
      cta: 'View My Reports',
      footer: 'TozaPulse · Guliston Monitoring Platform',
    },
  };

  const c = dict[lang] || dict.uz;
  const ev = c[event] || c.reviewed;
  const idLine = cleanId ? `\nID: ${cleanId}` : '';
  const text = `${c.greeting}\n\n${ev.body}${idLine}\n\n${c.cta}: ${cleanUrl}\n\n— ${c.footer}`;
  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f3f7f4;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#11261c;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #d7e4dc;border-radius:14px;overflow:hidden;">
    <div style="background:#103c2c;color:#ecfdf5;padding:18px 24px;font-weight:700;font-size:18px;">
      TozaPulse <span style="opacity:0.8;font-weight:500;">· Guliston</span>
    </div>
    <div style="padding:24px;">
      <p style="margin:0 0 12px;font-size:15px;">${escapeHtml(c.greeting)}</p>
      <p style="margin:0 0 12px;font-size:15px;line-height:1.55;color:#274235;">${escapeHtml(ev.body)}</p>
      ${cleanId ? `<p style="margin:0 0 16px;font-size:12px;color:#546e61;font-family:monospace;">ID: ${escapeHtml(cleanId)}</p>` : ''}
      <p style="margin:18px 0 0;"><a href="${escapeHtml(cleanUrl)}" style="display:inline-block;padding:12px 20px;background:#145a40;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:700;font-size:14px;">${escapeHtml(c.cta)}</a></p>
    </div>
    <div style="padding:14px 24px;background:#f7fbf8;border-top:1px solid #e5efe9;font-size:12px;color:#5f786b;">
      ${escapeHtml(c.footer)}
    </div>
  </div>
</body>
</html>`;
  return { subject: ev.subject, text, html };
}

async function fetchWithEmailRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fn();
      if (res.status >= 500 && attempt === 0) {
        await res.body?.cancel();
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Email network error');
}

function parseEmailAddress(raw) {
  const match = /<([^<>]+@[^<>]+)>/u.exec(String(raw || ''));
  return (match ? match[1] : String(raw || '')).trim();
}

export function createResendSender({ apiKey, from = 'TozaPulse <onboarding@resend.dev>', fetchImpl = fetch }) {
  async function sendMail({ to, subject, text, html }) {
    const res = await fetchWithEmailRetry(() =>
      fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ from, to: [to], subject, text, html }),
        signal: AbortSignal.timeout(10000),
      })
    );
    if (!res.ok) {
      const detail = await res.json().catch(() => null);
      throw new Error('Resend error: ' + (detail?.message || res.status));
    }
    await res.body?.cancel();
    return { channel: 'email', provider: 'resend' };
  }
  async function send(email, code, opts = {}) {
    return sendMail({ to: email, ...renderOtpEmail(code, opts) });
  }
  send.sendMail = sendMail;
  send.providerName = 'resend';
  send.checkHealth = async () => {
    try {
      const res = await fetchImpl('https://api.resend.com/domains', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(4500),
      });
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) return 'rejected';
      return res.ok ? 'ok' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
  return send;
}

export function createBrevoSender({ apiKey, from, fromName = 'TozaPulse', fetchImpl = fetch }) {
  const senderEmail = parseEmailAddress(from);
  async function sendMail({ to, subject, text, html }) {
    const res = await fetchWithEmailRetry(() =>
      fetchImpl('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: { name: fromName, email: senderEmail },
          to: [{ email: to }],
          subject,
          textContent: text,
          htmlContent: html,
        }),
        signal: AbortSignal.timeout(10000),
      })
    );
    if (!res.ok) {
      const detail = await res.json().catch(() => null);
      throw new Error('Brevo error: ' + (detail?.message || res.status));
    }
    await res.body?.cancel();
    return { channel: 'email', provider: 'brevo' };
  }
  async function send(email, code, opts = {}) {
    return sendMail({ to: email, ...renderOtpEmail(code, opts) });
  }
  send.sendMail = sendMail;
  send.providerName = 'brevo';
  send.checkHealth = async () => {
    try {
      const res = await fetchImpl('https://api.brevo.com/v3/account', {
        headers: { 'api-key': apiKey },
        signal: AbortSignal.timeout(4500),
      });
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) return 'rejected';
      return res.ok ? 'ok' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
  return send;
}

function wrapBase64(str) {
  return str.replace(/(.{1,76})/gu, '$1\r\n').trimEnd();
}

export function buildMimeMessage({ fromHeader, to, subject, text = '', html = '', hostDomain = 'tozapulse.fly.dev' }) {
  const safeFrom = String(fromHeader || '').replace(/[\r\n]+/gu, ' ').trim();
  const safeTo = parseEmailAddress(to).replace(/[\r\n]+/gu, '').trim();
  const safeDomain = String(hostDomain || 'tozapulse.fly.dev').replace(/[^a-zA-Z0-9.-]/gu, '') || 'tozapulse.fly.dev';
  const boundary = 'tp_' + randomBytes(12).toString('hex');
  const messageId = `<${randomBytes(12).toString('hex')}.${Date.now()}@${safeDomain}>`;
  const encodedSubject = `=?UTF-8?B?${Buffer.from(String(subject || ''), 'utf8').toString('base64')}?=`;
  const plainText = text || String(html || '').replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ').trim();
  const encodedText = wrapBase64(Buffer.from(plainText, 'utf8').toString('base64'));

  const lines = [
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    `From: ${safeFrom}`,
    `To: <${safeTo}>`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    encodedText,
  ];

  if (html) {
    const encodedHtml = wrapBase64(Buffer.from(String(html), 'utf8').toString('base64'));
    lines.push(
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      encodedHtml
    );
  }

  lines.push(`--${boundary}--`, '.', '');
  return lines.join('\r\n');
}

export function createSmtpSender({ host, port = 465, secure, user, pass, from }) {
  const numPort = Number(port) || 465;
  const useImplicitTls = secure !== undefined ? Boolean(secure) : numPort === 465;
  const fromAddress = parseEmailAddress(from || user);
  const fromHeader = String(from || user).includes('<') ? String(from).trim() : `TozaPulse <${fromAddress}>`;

  function createSession(timeoutMs = 10000) {
    let socket = null;
    let buffer = '';
    let waiting = null;

    function attach(sock) {
      socket = sock;
      socket.setTimeout(timeoutMs);
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        buffer += chunk;
        drain();
      });
      socket.on('timeout', () => fail(new Error('SMTP timeout')));
      socket.on('error', err => fail(err));
      socket.on('close', () => {
        if (waiting) fail(new Error('SMTP connection closed'));
      });
    }

    function fail(err) {
      if (waiting) {
        const w = waiting;
        waiting = null;
        w.reject(err);
      }
    }

    function drain() {
      if (!waiting) return;
      const lines = buffer.split(/\r?\n/u);
      // Last element is incomplete unless buffer ended with newline.
      const completeCount = lines.length - 1;
      let start = 0;
      for (let i = 0; i < completeCount; i++) {
        const line = lines[i];
        if (!line) continue;
        if (/^\d{3} /u.test(line)) {
          const code = Number(line.slice(0, 3));
          const reply = lines.slice(start, i + 1).join('\n');
          buffer = lines.slice(i + 1).join('\n');
          const w = waiting;
          waiting = null;
          w.resolve({ code, reply });
          return;
        }
        if (/^\d{3}-/u.test(line)) {
          continue;
        }
        // Unexpected non-status line
        start = i + 1;
      }
    }

    function readResponse() {
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
        drain();
      });
    }

    async function command(line, expectedCodes) {
      socket.write(line + '\r\n');
      const res = await readResponse();
      if (!expectedCodes.includes(res.code)) {
        const err = new Error(`SMTP ${res.code}: ${res.reply}`);
        err.smtpCode = res.code;
        throw err;
      }
      return res;
    }

    async function open() {
      await new Promise((resolve, reject) => {
        const onConnect = () => resolve();
        if (useImplicitTls) {
          const sock = tls.connect({ host, port: numPort, servername: host }, onConnect);
          attach(sock);
          sock.once('error', reject);
        } else {
          const sock = net.connect({ host, port: numPort }, onConnect);
          attach(sock);
          sock.once('error', reject);
        }
      });

      const greeting = await readResponse();
      if (greeting.code !== 220) throw new Error(`SMTP greeting ${greeting.code}`);
      await command('EHLO tozapulse.local', [250]);

      if (!useImplicitTls) {
        await command('STARTTLS', [220]);
        await new Promise((resolve, reject) => {
          const plain = socket;
          plain.removeAllListeners('data');
          plain.removeAllListeners('timeout');
          plain.removeAllListeners('error');
          plain.removeAllListeners('close');
          const upgraded = tls.connect({ socket: plain, servername: host }, resolve);
          attach(upgraded);
          upgraded.once('error', reject);
        });
        await command('EHLO tozapulse.local', [250]);
      }

      await command('AUTH LOGIN', [334]);
      await command(Buffer.from(user, 'utf8').toString('base64'), [334]);
      await command(Buffer.from(pass, 'utf8').toString('base64'), [235]);

      return {
        command,
        writeRaw(raw) {
          socket.write(raw);
          return readResponse();
        },
        close() {
          try { socket?.destroy(); } catch {}
        },
      };
    }

    return { open, close: () => { try { socket?.destroy(); } catch {} } };
  }

  async function sendMail({ to, subject, text, html }) {
    const session = createSession(10000);
    let client;
    try {
      client = await session.open();
      await client.command(`MAIL FROM:<${fromAddress}>`, [250]);
      await client.command(`RCPT TO:<${to}>`, [250, 251]);
      await client.command('DATA', [354]);
      const hostDomain = (fromAddress.split('@')[1] || 'tozapulse.fly.dev').trim();
      const mime = buildMimeMessage({ fromHeader, to, subject, text, html, hostDomain });
      const dataRes = await client.writeRaw(mime);
      if (dataRes.code !== 250) throw new Error(`SMTP DATA failed: ${dataRes.code}`);
      await client.command('QUIT', [221]).catch(() => {});
      return { channel: 'email', provider: 'smtp' };
    } finally {
      (client || session).close();
    }
  }

  async function send(email, code, opts = {}) {
    return sendMail({ to: email, ...renderOtpEmail(code, opts) });
  }

  send.sendMail = sendMail;
  send.providerName = 'smtp';
  send.checkHealth = async () => {
    const session = createSession(4500);
    let client;
    try {
      client = await session.open();
      await client.command('QUIT', [221]).catch(() => {});
      return 'ok';
    } catch (err) {
      if (err?.smtpCode === 535) return 'rejected';
      return 'unavailable';
    } finally {
      (client || session).close();
    }
  };
  return send;
}

export function createEmailWebhookSender({ url, fetchImpl = fetch }) {
  async function sendMail({ to, subject, text, html, code = null }) {
    const res = await fetchWithEmailRetry(() =>
      fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: to, code: code !== null ? String(code) : null, subject, text, html }),
        signal: AbortSignal.timeout(8000),
      })
    );
    if (!res.ok) throw new Error('Email webhook failed: ' + res.status);
    await res.body?.cancel();
    return { channel: 'email', provider: 'webhook' };
  }
  async function send(email, code, opts = {}) {
    return sendMail({ to: email, code, ...renderOtpEmail(code, opts) });
  }
  send.sendMail = sendMail;
  send.providerName = 'webhook';
  send.checkHealth = async () => 'ok';
  return send;
}

export function createEmailSender(env = process.env, fetchImpl = fetch) {
  const mode = (env.EMAIL_PROVIDER || '').trim().toLowerCase();
  const pick = mode || (
    env.RESEND_API_KEY ? 'resend'
      : env.BREVO_API_KEY ? 'brevo'
      : (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) ? 'smtp'
      : env.EMAIL_WEBHOOK_URL ? 'webhook'
      : ''
  );

  if (pick === 'resend' && env.RESEND_API_KEY) {
    return createResendSender({
      apiKey: env.RESEND_API_KEY,
      from: env.EMAIL_FROM || 'TozaPulse <onboarding@resend.dev>',
      fetchImpl,
    });
  }
  if (pick === 'brevo' && env.BREVO_API_KEY && env.EMAIL_FROM) {
    return createBrevoSender({
      apiKey: env.BREVO_API_KEY,
      from: env.EMAIL_FROM,
      fromName: env.EMAIL_FROM_NAME || 'TozaPulse',
      fetchImpl,
    });
  }
  if (pick === 'smtp' && env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS) {
    return createSmtpSender({
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT || 465),
      secure: env.SMTP_SECURE !== undefined ? env.SMTP_SECURE === '1' || env.SMTP_SECURE === 'true' : undefined,
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
      from: env.EMAIL_FROM || env.SMTP_USER,
    });
  }
  if (pick === 'webhook' && env.EMAIL_WEBHOOK_URL) {
    return createEmailWebhookSender({ url: env.EMAIL_WEBHOOK_URL, fetchImpl });
  }
  return null;
}
