import { cityMap } from './map.js';
import { jobControls, setupLogistics, nearby, copyText } from './dispatch.js';
import { getLang, setLang, onLangChange, t, formatDate, applyTranslations } from './i18n.js';
import { startGuide, autoStartGuide, closeGuide } from './guide.js';

const $ = id => document.getElementById(id);

const FALLBACK_DOMAINS = [
  { id: 'waste', categories: ['unknown', 'household', 'construction', 'hazardous'] },
  { id: 'road_damage', categories: ['unknown', 'pothole', 'curb_damage', 'sidewalk_broken'] },
  { id: 'street_lighting', categories: ['unknown', 'lamp_out', 'flickering_lamp', 'damaged_pole'] },
  { id: 'drainage', categories: ['unknown', 'clogged_aryk', 'standing_water'] },
  { id: 'green_space', categories: ['unknown', 'fallen_tree', 'damaged_park'] },
];

const ALL_CATEGORIES = [...new Set(FALLBACK_DOMAINS.flatMap(d => d.categories))];
const SIZES = ['unknown', 'small', 'medium', 'large'];

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const SMALL_FILE_THRESHOLD = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const TARGET_COMPRESSED_BYTES = 3.8 * 1024 * 1024;
const MAX_RAW_BYTES = 25 * 1024 * 1024;
const MAX_DIMENSION = 1600;

let config = {
  vision: false,
  resnet50: false,
  aiEnabled: false,
  emailEnabled: false,
  googleEnabled: false,
  googleClientId: null,
  serviceScope: 'city',
  regions: [],
  domains: FALLBACK_DOMAINS,
};
let citizen = null;
let myReports = [];
let authMode = 'register';
let pendingOtpEmail = '';
let pendingResetEmail = '';
let googleInitialized = false;
let currentOperator = null;
let opAuthMode = 'login';
let opStatusFilter = null;
let adminOperators = [];
let auditEntries = [];
let lastAdminSummary = null;
let activeTab = 'resident';

let location = null;
let locationRequest = 0;
let reports = [];
let operatorView = 0;
let gpsCandidate = null;
let selectedReportId = null;
let lastSubmittedId = '';
let droppedPhotoFile = null;
let preparedPhotoCache = { file: null, promise: null };
let matchToken = null;
let nearbyRequest = 0;
let submitting = false;
let lastAttempt = null;

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined && value !== null && value !== '') node.textContent = value;
  if (className) node.className = className;
  return node;
}

function feedback(id, message = '', error = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('error', error);
}

function formatPoint({ lat, lng }) {
  return lat.toFixed(5) + ', ' + lng.toFixed(5);
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function metersClient(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lng - a.lng) * rad / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function pointInPolygon(point, polygon) {
  if (!point || !Array.isArray(polygon) || polygon.length < 3) return false;
  const x = point.lng, y = point.lat;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lng, yi = polygon[i].lat;
    const xj = polygon[j].lng, yj = polygon[j].lat;
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function checkClientGeofence(point) {
  if (!point) return { state: 'required', label: t('geofenceRequired'), className: '' };
  const guliston = config.regions?.find(r => r.id === 'guliston');
  const sirdaryo = config.regions?.find(r => r.id === 'sirdaryo');
  const uzbekistan = config.regions?.find(r => r.id === 'uzbekistan');
  if (guliston && pointInPolygon(point, guliston.polygon)) {
    return { state: 'in_city', label: t('geofenceInCity'), className: 'is-ok' };
  }
  if (sirdaryo && pointInPolygon(point, sirdaryo.polygon)) {
    if (config.serviceScope === 'city') return { state: 'outside', label: t('geofenceOutside'), className: 'is-outside' };
    return { state: 'in_region', label: t('geofenceInRegion'), className: 'is-ok' };
  }
  if (config.serviceScope === 'republic' && uzbekistan && pointInPolygon(point, uzbekistan.polygon)) {
    return { state: 'in_republic', label: 'Geofence ✓ O‘zbekiston', className: 'is-ok' };
  }
  return { state: 'outside', label: t('geofenceOutside'), className: 'is-outside' };
}

function updateGeofenceBadge() {
  let pt = location;
  if (!pt) {
    try { pt = residentPoint(); } catch {}
  }
  const res = checkClientGeofence(pt);
  const badge = $('geofence-badge');
  badge.textContent = res.label;
  badge.className = 'geofence-badge' + (res.className ? ' ' + res.className : '');
}

// Photo preparation & compression
function readRawDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Rasmni o‘qib bo‘lmadi.'));
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Rasm faylini ochib bo‘lmadi.'));
    img.src = src;
  });
}

function dataUrlByteSize(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return 0;
  const encoded = dataUrl.slice(comma + 1);
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return Math.floor((encoded.length * 3) / 4) - padding;
}

function renderCanvasDataUrl(img, maxDim, mime, quality) {
  const ratio = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
  const width = Math.max(1, Math.round(img.naturalWidth * ratio));
  const height = Math.max(1, Math.round(img.naturalHeight * ratio));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (mime === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(img, 0, 0, width, height);
  let dataUrl = canvas.toDataURL(mime, quality);
  if (!dataUrl.startsWith('data:' + mime + ';base64,')) {
    dataUrl = canvas.toDataURL('image/jpeg', quality);
  }
  return { dataUrl, width, height, bytes: dataUrlByteSize(dataUrl) };
}

async function preparePhoto(file) {
  if (!file || !ALLOWED_MIMES.has(file.type)) throw new Error('JPG, PNG yoki WebP rasm tanlang.');
  if (file.size > MAX_RAW_BYTES) throw new Error('Rasm hajmi 25 MB dan oshmasligi kerak.');
  const rawDataUrl = await readRawDataUrl(file);
  const img = await loadImage(rawDataUrl);
  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (file.size < SMALL_FILE_THRESHOLD && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
    return { dataUrl: rawDataUrl, originalBytes: file.size, finalBytes: file.size, compressed: false, width, height };
  }
  const targetMime = file.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
  const attempts = [
    [MAX_DIMENSION, 0.86], [MAX_DIMENSION, 0.76], [MAX_DIMENSION, 0.65], [MAX_DIMENSION, 0.52],
    [1200, 0.74], [1200, 0.58], [960, 0.62], [960, 0.48],
  ];
  let best = null;
  for (const [dim, quality] of attempts) {
    best = renderCanvasDataUrl(img, dim, targetMime, quality);
    if (best.bytes <= TARGET_COMPRESSED_BYTES) break;
  }
  if (!best || best.bytes > MAX_UPLOAD_BYTES) throw new Error('Rasmni 4 MB gacha siqib bo‘lmadi. Boshqa rasm tanlang.');
  return { dataUrl: best.dataUrl, originalBytes: file.size, finalBytes: best.bytes, compressed: true, width: best.width, height: best.height };
}

function getPreparedPhoto(file) {
  if (preparedPhotoCache.file !== file || !preparedPhotoCache.promise) {
    preparedPhotoCache = { file, promise: preparePhoto(file) };
  }
  return preparedPhotoCache.promise;
}

function currentPhotoFile() {
  return $('photo').files[0] || droppedPhotoFile;
}

async function api(path, method = 'GET', data) {
  let result;
  try {
    result = await fetch('/api/' + path, {
      method,
      headers: {
        'X-Lang': getLang(),
        ...(data ? { 'Content-Type': 'application/json' } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    });
  } catch {
    throw new Error('Server bilan aloqa uzildi. Qayta urinib ko‘ring.');
  }
  const responseType = result.headers.get('Content-Type');
  if (!responseType?.includes('application/json')) {
    throw new Error('Serverdan kutilmagan javob keldi. Sahifani yangilang.');
  }
  const body = await result.json();
  if (!result.ok) {
    if (result.status === 401 && path !== 'session' && !path.startsWith('auth/')) {
      if (path.startsWith('reports') || path.startsWith('jobs') || path.startsWith('pilots') || path === 'services' || (path.startsWith('operators') && path !== 'operators/register')) {
        if (activeTab === 'operator') setSession(false, null);
        else setCitizen(null);
      }
    }
    throw Object.assign(new Error(body.error), { status: result.status });
  }
  return body;
}

// Language switcher
function syncLanguageButtons() {
  const lang = getLang();
  for (const btn of document.querySelectorAll('.lang-switch button')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.lang === lang));
  }
}

for (const btn of document.querySelectorAll('.lang-switch button')) {
  btn.addEventListener('click', () => setLang(btn.dataset.lang));
}

onLangChange(() => {
  syncLanguageButtons();
  populateDomainSelects();
  populateResidentCategories($('resident-domain').value);
  setAuthMode(authMode);
  updateGeofenceBadge();
  syncConsentAndAiText();
  if (citizen) {
    updateCitizenUI();
    renderMyReports();
  }
  if (activeTab === 'cleanspot') void loadCleanSpot();
  if (activeTab === 'opendata') void loadOpenData();
  if (activeTab === 'operator' && !$('workspace').hidden) {
    renderReports();
    if (currentOperator?.role === 'super_admin') {
      renderAdminOperators();
      renderAuditLog();
    }
  }
});

// Citizen Identity (Email OTP + Google Sign-In, No Anonymous)
function setCitizen(nextCitizen) {
  const wasAuthed = Boolean(citizen?.verified);
  citizen = nextCitizen;
  updateCitizenUI();
  if (citizen?.verified && !wasAuthed) {
    void loadMyReports();
  } else if (!citizen?.verified) {
    myReports = [];
    $('my-reports-list')?.replaceChildren();
  }
}

function updateCitizenUI() {
  const authed = Boolean(citizen?.verified);
  $('citizen-pill').hidden = !authed;
  $('citizen-auth-panel').hidden = authed;
  $('report-form').hidden = !authed;
  $('my-reports-panel').hidden = !authed;
  if (authed) {
    const idLabel = citizen.maskedEmail || citizen.maskedPhone || 'Google';
    $('citizen-pill-name').textContent = citizen.fullName;
    $('citizen-pill-points').textContent = `${citizen.points ?? 0} ${t('ecoBall')}`;
    $('verified-reporter-badge').textContent = `✓ ${citizen.fullName} · ${idLabel}`;
  }
}

function setAuthMode(mode) {
  authMode = mode;
  const isReg = mode === 'register';
  $('auth-mode-register').classList.toggle('is-active', isReg);
  $('auth-mode-login').classList.toggle('is-active', !isReg);
  $('auth-name-wrap').hidden = !isReg;
  $('auth-name').required = isReg;
  $('auth-phone-wrap').hidden = !isReg;
  $('auth-email-label').textContent = t(isReg ? 'emailLabel' : 'identifierLabel');
  $('auth-email').type = isReg ? 'email' : 'text';
  $('auth-email').placeholder = t(isReg ? 'emailPlaceholder' : 'identifierPlaceholder');
  $('auth-submit-btn').textContent = t(isReg ? 'registerSubmit' : 'loginSubmit');
  $('forgot-password-btn').hidden = isReg;
  $('citizen-auth-form').hidden = false;
  $('citizen-otp-form').hidden = true;
  $('citizen-reset-request-form').hidden = true;
  $('citizen-reset-confirm-form').hidden = true;
  $('google-signin-wrap').hidden = !(config.googleEnabled && config.googleClientId);
  feedback('auth-feedback');
}

function initGoogleSignIn() {
  const wrap = $('google-signin-wrap');
  if (!config.googleEnabled || !config.googleClientId) {
    wrap.hidden = true;
    return;
  }
  if (googleInitialized) {
    wrap.hidden = false;
    return;
  }
  const renderBtn = () => {
    if (!window.google?.accounts?.id) return;
    googleInitialized = true;
    window.google.accounts.id.initialize({
      client_id: config.googleClientId,
      callback: async response => {
        if (!response?.credential) return;
        feedback('auth-feedback');
        try {
          const res = await api('auth/google', 'POST', { credential: response.credential });
          setCitizen(res.citizen);
          $('citizen-auth-form').reset();
        } catch (err) {
          feedback('auth-feedback', err.message, true);
        }
      },
    });
    window.google.accounts.id.renderButton($('google-signin-btn'), {
      theme: 'outline',
      size: 'large',
      width: 280,
      text: 'signin_with',
      shape: 'rectangular',
      locale: getLang(),
    });
    wrap.hidden = false;
  };
  if (window.google?.accounts?.id) {
    renderBtn();
    return;
  }
  if (!document.querySelector('script[data-gis-client]')) {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.dataset.gisClient = '1';
    script.onload = renderBtn;
    document.head.append(script);
  }
}

let otpTimer = 0;
function stopOtpCooldown() {
  clearInterval(otpTimer);
  otpTimer = 0;
  const resendBtn = $('otp-resend');
  if (resendBtn) {
    resendBtn.disabled = false;
    resendBtn.textContent = t('otpResendBtn');
  }
}

function startOtpCooldown(seconds = 60) {
  stopOtpCooldown();
  const resendBtn = $('otp-resend');
  if (!resendBtn) return;
  let remaining = Math.max(1, Math.round(seconds));
  resendBtn.disabled = true;
  resendBtn.textContent = t('otpResendWait', { sec: remaining });
  otpTimer = setInterval(() => {
    remaining--;
    if (remaining <= 0) {
      stopOtpCooldown();
      return;
    }
    resendBtn.textContent = t('otpResendWait', { sec: remaining });
  }, 1000);
}

$('auth-mode-register').onclick = () => setAuthMode('register');
$('auth-mode-login').onclick = () => setAuthMode('login');

$('forgot-password-btn').onclick = () => {
  $('citizen-auth-form').hidden = true;
  $('google-signin-wrap').hidden = true;
  $('citizen-otp-form').hidden = true;
  $('citizen-reset-confirm-form').hidden = true;
  $('citizen-reset-request-form').hidden = false;
  const currentId = $('auth-email').value.trim();
  if (currentId.includes('@')) $('reset-email').value = currentId;
  feedback('auth-feedback');
  $('reset-email').focus();
};

$('reset-back-login').onclick = () => setAuthMode('login');
$('reset-back-email').onclick = () => {
  $('citizen-reset-confirm-form').hidden = true;
  $('citizen-reset-request-form').hidden = false;
  feedback('auth-feedback');
};

$('citizen-reset-request-form').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('citizen-reset-request-form').querySelector('button[type="submit"]');
  btn.disabled = true;
  feedback('auth-feedback');
  try {
    const email = $('reset-email').value.trim();
    const res = await api('auth/forgot-password', 'POST', { email });
    pendingResetEmail = res.email || email;
    $('citizen-reset-request-form').hidden = true;
    $('citizen-reset-confirm-form').hidden = false;
    if (res.devOtpCode) {
      $('reset-otp-banner').textContent = t('otpDevBanner', { code: res.devOtpCode });
      $('reset-code').value = res.devOtpCode;
    } else {
      $('reset-otp-banner').textContent = t('resetSentMsg', { email: res.maskedEmail || pendingResetEmail });
    }
    $('reset-otp-banner').hidden = false;
    $('reset-code').focus();
  } catch (err) {
    feedback('auth-feedback', err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('citizen-reset-confirm-form').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('citizen-reset-confirm-form').querySelector('button[type="submit"]');
  btn.disabled = true;
  feedback('auth-feedback');
  try {
    const res = await api('auth/reset-password', 'POST', {
      email: pendingResetEmail,
      code: $('reset-code').value,
      newPassword: $('reset-new-password').value,
    });
    $('citizen-reset-request-form').reset();
    $('citizen-reset-confirm-form').reset();
    setAuthMode('login');
    setCitizen(res.citizen);
    feedback('report-feedback', t('resetSuccessMsg'));
  } catch (err) {
    feedback('auth-feedback', err.message, true);
  } finally {
    btn.disabled = false;
  }
});
$('otp-back').onclick = () => {
  stopOtpCooldown();
  $('citizen-otp-form').hidden = true;
  $('citizen-auth-form').hidden = false;
  $('pilot-otp-banner').hidden = true;
  feedback('auth-feedback');
};

$('otp-resend').onclick = async () => {
  if (!pendingOtpEmail) return;
  const btn = $('otp-resend');
  btn.disabled = true;
  feedback('auth-feedback');
  try {
    const res = await api('auth/resend-otp', 'POST', { email: pendingOtpEmail });
    if (res.devOtpCode) {
      $('pilot-otp-banner').textContent = t('otpDevBanner', { code: res.devOtpCode });
      $('otp-code').value = res.devOtpCode;
    } else {
      $('pilot-otp-banner').textContent = t('otpResentMsg', { email: res.maskedEmail || res.email });
    }
    $('pilot-otp-banner').hidden = false;
    startOtpCooldown(res.cooldownSeconds || 60);
  } catch (err) {
    feedback('auth-feedback', err.message, true);
    btn.disabled = false;
  }
};

$('citizen-auth-form').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('auth-submit-btn');
  btn.disabled = true;
  feedback('auth-feedback');
  try {
    if (authMode === 'register') {
      const res = await api('auth/register', 'POST', {
        fullName: $('auth-name').value,
        email: $('auth-email').value,
        phone: $('auth-phone').value,
        password: $('auth-password').value,
      });
      pendingOtpEmail = res.email;
      $('citizen-auth-form').hidden = true;
      $('citizen-otp-form').hidden = false;
      if (res.devOtpCode) {
        $('pilot-otp-banner').textContent = t('otpDevBanner', { code: res.devOtpCode });
        $('otp-code').value = res.devOtpCode;
      } else {
        $('pilot-otp-banner').textContent = t('otpSentTo', { email: res.maskedEmail || res.email });
      }
      $('pilot-otp-banner').hidden = false;
      startOtpCooldown(60);
      $('otp-code').focus();
    } else {
      const res = await api('auth/login', 'POST', {
        identifier: $('auth-email').value,
        password: $('auth-password').value,
      });
      setCitizen(res.citizen);
      $('citizen-auth-form').reset();
    }
  } catch (err) {
    feedback('auth-feedback', err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('citizen-otp-form').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = $('citizen-otp-form').querySelector('button[type="submit"]');
  btn.disabled = true;
  feedback('auth-feedback');
  try {
    const res = await api('auth/verify', 'POST', {
      email: pendingOtpEmail,
      code: $('otp-code').value,
    });
    setCitizen(res.citizen);
    stopOtpCooldown();
    $('citizen-auth-form').reset();
    $('citizen-otp-form').reset();
    $('citizen-otp-form').hidden = true;
    $('citizen-auth-form').hidden = false;
    $('pilot-otp-banner').hidden = true;
  } catch (err) {
    feedback('auth-feedback', err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('citizen-logout').onclick = async () => {
  try {
    await api('auth/session', 'DELETE');
  } catch {}
  setCitizen(null);
  if (activeTab === 'cleanspot') void loadCleanSpot();
};

// Domain & Category selects
function populateDomainSelects() {
  const domainSelect = $('resident-domain');
  const selectedDomain = domainSelect.value || 'waste';
  const domainsList = config.domains?.length ? config.domains : FALLBACK_DOMAINS;
  domainSelect.replaceChildren(...domainsList.map(d => new Option(t('domain_' + d.id), d.id)));
  domainSelect.value = selectedDomain;

  const opDomainFilter = $('domain-filter');
  const selectedOpDomain = opDomainFilter.value || 'all';
  opDomainFilter.replaceChildren(
    new Option(t('filterAllDomains'), 'all'),
    ...domainsList.map(d => new Option(t('domain_' + d.id), d.id))
  );
  opDomainFilter.value = selectedOpDomain;

  const opTypeFilter = $('type-filter');
  const selectedOpType = opTypeFilter.value || 'all';
  opTypeFilter.replaceChildren(
    new Option(t('filterAllStatuses'), 'all'),
    ...ALL_CATEGORIES.map(c => new Option(t('type_' + c), c))
  );
  opTypeFilter.value = selectedOpType;
}

function populateResidentCategories(domainId) {
  const select = $('resident-category');
  const prev = select.value;
  const domainsList = config.domains?.length ? config.domains : FALLBACK_DOMAINS;
  const domainObj = domainsList.find(d => d.id === domainId) || domainsList[0];
  select.replaceChildren(...domainObj.categories.map(cat => new Option(t('type_' + cat), cat)));
  if (domainObj.categories.includes(prev)) select.value = prev;
}

$('resident-domain').addEventListener('change', () => {
  populateResidentCategories($('resident-domain').value);
  resetNearby();
});

// Resident Map & GPS & Geofencing
const residentMap = cityMap($('resident-map'), point => {
  if (submitting) return;
  cancelLocationRequest();
  location = point;
  $('manual-point').value = '';
  $('clear-point').hidden = false;
  $('coordinates').textContent = formatPoint(point);
  updateGeofenceBadge();
  resetNearby();
});

function applyMapGeofences(mapInstance) {
  const polys = [];
  const guliston = config.regions?.find(r => r.id === 'guliston');
  if (guliston?.polygon?.length) {
    polys.push({ polygon: guliston.polygon, stroke: 'rgba(20, 90, 64, 0.72)', fill: 'rgba(20, 90, 64, 0.06)', dashed: false, lineWidth: 2 });
  }
  mapInstance.setGeofences(polys);
}

function cancelLocationRequest() {
  locationRequest++;
  gpsCandidate = null;
  $('confirm-gps').hidden = true;
  $('locate').disabled = false;
}

function resetLocation() {
  cancelLocationRequest();
  location = null;
  $('manual-point').value = '';
  $('clear-point').hidden = true;
  $('coordinates').textContent = '';
  residentMap.show([]);
  updateGeofenceBadge();
  resetNearby();
}

$('clear-point').onclick = resetLocation;
$('confirm-gps').onclick = () => {
  if (!gpsCandidate) return;
  location = gpsCandidate;
  cancelLocationRequest();
  $('manual-point').value = '';
  $('clear-point').hidden = false;
  residentMap.show([location], location);
  $('coordinates').textContent = formatPoint(location);
  updateGeofenceBadge();
  resetNearby();
};

$('manual-point').addEventListener('input', () => {
  cancelLocationRequest();
  location = null;
  residentMap.show([]);
  $('clear-point').hidden = !$('manual-point').value.trim();
  updateGeofenceBadge();
  resetNearby();
});

$('locate').addEventListener('click', () => {
  if (!window.isSecureContext || !navigator.geolocation) {
    $('coordinates').textContent = 'GPS uchun HTTPS va brauzer ruxsati kerak. Xaritadan belgilang yoki koordinata kiriting.';
    return;
  }
  cancelLocationRequest();
  $('locate').disabled = true;
  $('coordinates').textContent = 'Qurilma joylashuvi qidirilmoqda…';
  const request = locationRequest;
  navigator.geolocation.getCurrentPosition(({ coords }) => {
    if (request !== locationRequest) return;
    const radius = Math.ceil(coords.accuracy);
    const point = { lat: coords.latitude, lng: coords.longitude, accuracy: radius };
    residentMap.show(location ? [location] : [], point);
    $('locate').disabled = false;
    $('clear-point').hidden = false;
    if (!Number.isFinite(radius) || radius > 50) {
      $('coordinates').textContent = 'GPS aniqligi past (' + radius + ' m). Nuqtani xaritada belgilang.';
      return;
    }
    gpsCandidate = { lat: coords.latitude, lng: coords.longitude };
    $('confirm-gps').hidden = false;
    $('coordinates').textContent = formatPoint(point) + ' · ~' + radius + ' m';
    resetNearby();
  }, error => {
    if (request !== locationRequest) return;
    const messages = {
      1: 'Joylashuvga ruxsat berilmadi.',
      2: 'Qurilma joylashuvni topa olmadi.',
      3: 'GPS kutish vaqti tugadi.',
    };
    $('coordinates').textContent = (messages[error.code] || 'Joylashuv aniqlanmadi.') + ' Xaritadan belgilang.';
    $('locate').disabled = false;
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 16000 });
});

function residentPoint() {
  if (gpsCandidate) throw new Error('Qurilma nuqtasini tasdiqlang yoki olib tashlang.');
  const raw = $('manual-point').value.trim();
  if (!raw) return location;
  const pair = raw.split(',').map(value => value.trim());
  if (pair.length !== 2 || pair.some(value => !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value))) {
    throw new Error('Koordinatani 40.49, 68.77 shaklida kiriting.');
  }
  const [lat, lng] = pair.map(Number);
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new Error('Koordinata chegaradan tashqarida.');
  return { lat, lng };
}

// Nearby & Matching
function setMatch(token) {
  matchToken = token;
  $('nearby-selection').hidden = !token;
  $('photo').required = !token;
  $('photo-label').textContent = token ? t('photoJoinedLabel') : t('photoLabel');
  $('consent-label').hidden = !config.aiEnabled || Boolean(token);
  $('send').textContent = token ? t('joinBtn') : t('submitBtn');
}

function resetNearby() {
  nearbyRequest++;
  setMatch(null);
  $('nearby-results').replaceChildren();
  $('nearby-results').hidden = true;
  feedback('nearby-feedback');
  const separate = $('separate-report').checked;
  let ready = false;
  try { ready = Boolean(residentPoint()) && $('resident-category').value !== 'unknown'; } catch {}
  $('find-nearby').disabled = false;
  $('find-nearby').hidden = !ready || separate;
  $('nearby-hint').textContent = separate
    ? t('nearbyHintSeparate')
    : ready ? t('nearbyHintReady') : t('nearbyHintDefault');
}

$('resident-category').addEventListener('change', resetNearby);
$('separate-report').addEventListener('change', resetNearby);
$('clear-match').addEventListener('click', () => {
  setMatch(null);
  $('nearby-results').hidden = !$('nearby-results').childElementCount;
  const first = $('nearby-results').querySelector('button');
  (first ?? $('find-nearby')).focus();
});

$('find-nearby').addEventListener('click', async () => {
  resetNearby();
  const button = $('find-nearby');
  if (button.hidden) return;
  button.disabled = true;
  const request = nearbyRequest;
  feedback('nearby-feedback', '…');
  try {
    const domain = $('resident-domain').value;
    const category = $('resident-category').value;
    const { matches } = await api('reports/nearby', 'POST', { ...residentPoint(), domain, category });
    if (request !== nearbyRequest) return;
    const list = $('nearby-results');
    for (const match of matches) {
      const row = element('div', '', 'nearby-result');
      const label = element('div');
      label.append(
        element('strong', t('type_' + category)),
        element('span', t('status_' + match.status) + ' · ~' + match.distanceBand + ' m', 'muted')
      );
      const choose = element('button', t('joinBtn'), 'secondary small-btn');
      choose.type = 'button';
      choose.addEventListener('click', () => {
        setMatch(match.token);
        list.hidden = true;
        feedback('nearby-feedback', t('nearbySelectedTitle'));
        $('clear-match').focus();
      });
      row.append(label, choose);
      list.append(row);
    }
    list.hidden = !matches.length;
    feedback('nearby-feedback', matches.length ? t('nearbyHintReady') : '60 m ichida ochiq murojaat topilmadi.');
  } catch (error) {
    if (request === nearbyRequest) feedback('nearby-feedback', error.message, true);
  } finally {
    if (request === nearbyRequest) button.disabled = false;
  }
});

// Photo selection + ResNet-50 / AI Pre-validation
async function handlePhotoSelection(file) {
  const preview = $('photo-preview');
  const meta = $('photo-meta');
  preview.hidden = true;
  $('ai-precheck').hidden = true;
  $('ai-precheck-result').hidden = true;
  feedback('report-feedback');
  if (!file) {
    meta.textContent = t('photoMetaDefault');
    return;
  }
  meta.textContent = '…';
  try {
    const result = await getPreparedPhoto(file);
    if (currentPhotoFile() !== file) return;
    preview.src = result.dataUrl;
    preview.hidden = false;
    $('ai-precheck').hidden = false;
    meta.textContent = result.compressed
      ? `${formatBytes(result.originalBytes)} → ${formatBytes(result.finalBytes)} (${result.width}×${result.height})`
      : `${formatBytes(result.finalBytes)} (${result.width}×${result.height})`;
  } catch (error) {
    meta.textContent = t('photoMetaDefault');
    feedback('report-feedback', error.message, true);
  }
}

$('ai-precheck').addEventListener('click', async () => {
  const file = currentPhotoFile();
  if (!file) return;
  const btn = $('ai-precheck');
  const box = $('ai-precheck-result');
  btn.disabled = true;
  box.hidden = false;
  box.classList.remove('is-invalid');
  box.textContent = t('aiPrecheckRunning');
  try {
    const prepared = await getPreparedPhoto(file);
    const res = await api('ai/validate', 'POST', {
      photo: prepared.dataUrl,
      domain: $('resident-domain').value,
      category: $('resident-category').value,
    });
    box.replaceChildren();
    box.classList.toggle('is-invalid', res.valid === false);
    const summary = element('strong', `${res.provider.toUpperCase()} · ${res.valid ? '✓ Valid' : '⚠ Shubhali'} · ${t('severity_' + res.severityLevel)} (${res.severityScore}/100)`);
    const pred = element('p', `${t('domain_' + res.domain)} → ${t('type_' + res.type)} · ${res.reason || ''}`, 'muted');
    box.append(summary, pred);
    if (res.labels?.length) {
      const chips = element('div', '', 'label-chips');
      for (const lbl of res.labels) chips.append(element('span', lbl, 'label-chip'));
      box.append(chips);
    }
    if (res.domain && config.domains?.some(d => d.id === res.domain)) {
      $('resident-domain').value = res.domain;
      populateResidentCategories(res.domain);
      if (res.type && res.type !== 'unknown') $('resident-category').value = res.type;
    }
  } catch (err) {
    box.classList.add('is-invalid');
    box.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

$('photo').addEventListener('change', () => {
  droppedPhotoFile = null;
  void handlePhotoSelection($('photo').files[0]);
});

const photoDrop = $('photo-drop');
for (const evt of ['dragenter', 'dragover']) {
  photoDrop.addEventListener(evt, e => { e.preventDefault(); photoDrop.classList.add('is-dragover'); });
}
for (const evt of ['dragleave', 'drop']) {
  photoDrop.addEventListener(evt, () => { photoDrop.classList.remove('is-dragover'); });
}
photoDrop.addEventListener('drop', e => {
  e.preventDefault();
  if (submitting) return;
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  droppedPhotoFile = file;
  try {
    const dt = new DataTransfer();
    dt.items.add(file);
    $('photo').files = dt.files;
  } catch {}
  void handlePhotoSelection(file);
});

$('copy-tracking-id').addEventListener('click', () => {
  if (lastSubmittedId) void copyText(lastSubmittedId, $('copy-tracking-id'), t('copyIdBtn'));
});

// Resident Submit
$('report-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (submitting) return;
  const file = currentPhotoFile();
  if (!file && !matchToken) {
    feedback('report-feedback', 'JPG, PNG yoki WebP rasm tanlang.', true);
    return;
  }
  $('copy-tracking-id').hidden = true;
  const fields = [...$('report-form').elements].filter(field => !field.disabled);
  fields.forEach(field => { field.disabled = true; });
  submitting = true;
  nearbyRequest++;
  const hasGpsCandidate = Boolean(gpsCandidate);
  if (!hasGpsCandidate) locationRequest++;
  feedback('report-feedback', '…');
  try {
    const pt = residentPoint();
    if (!pt) throw new Error(t('geofenceRequired'));
    const payload = {
      address: $('address').value,
      note: $('note').value,
      ...pt,
      domain: $('resident-domain').value,
      category: $('resident-category').value,
      consentProvider: file && !matchToken && $('consent').checked ? 'gemini' : null,
      matchToken,
      separate: $('separate-report').checked,
    };
    const intent = JSON.stringify(payload);
    if (lastAttempt?.file !== file || lastAttempt?.intent !== intent) {
      lastAttempt = { file, intent, id: crypto.randomUUID() };
    }
    const photo = file ? (await getPreparedPhoto(file)).dataUrl : null;
    const report = await api('reports', 'POST', { ...payload, photo, submissionId: lastAttempt.id });
    lastAttempt = null;
    $('report-form').reset();
    populateResidentCategories($('resident-domain').value);
    droppedPhotoFile = null;
    preparedPhotoCache = { file: null, promise: null };
    resetLocation();
    $('photo-preview').hidden = true;
    $('photo-preview').removeAttribute('src');
    $('ai-precheck').hidden = true;
    $('ai-precheck-result').hidden = true;
    $('photo-meta').textContent = t('photoMetaDefault');
    lastSubmittedId = report.id;
    $('tracking-id').value = report.id;
    $('copy-tracking-id').hidden = false;
    feedback('tracking-feedback');
    $('tracking-steps').hidden = true;
    feedback(
      'report-feedback',
      `${report.duplicate ? 'Xabaringiz mavjud murojaatga qo‘shildi.' : 'Murojaatingiz qabul qilindi.'} (${t('severity_' + report.severityLevel)}: ${report.severityScore}/100) · ID: ${report.id}`
    );
    void loadMyReports();
  } catch (error) {
    if (error.status === 409 && matchToken) resetNearby();
    feedback('report-feedback', error.message, true);
  } finally {
    fields.forEach(field => { field.disabled = false; });
    $('find-nearby').disabled = false;
    $('locate').disabled = false;
    submitting = false;
  }
});

$('refresh-my-reports').addEventListener('click', () => { void loadMyReports(); });

function renderMyReports() {
  const listEl = $('my-reports-list');
  if (!listEl) return;
  if (!myReports.length) {
    listEl.replaceChildren(element('p', t('myReportsEmpty'), 'muted'));
    return;
  }
  listEl.replaceChildren(...myReports.map(r => {
    const card = element('article', '', 'my-report-card');
    card.dataset.reportId = r.id;

    const head = element('div', '', 'operator-card-head');
    head.append(
      element('strong', r.address),
      element('span', t('status_' + r.status), 'status-pill status-' + r.status)
    );

    const pills = element('div', '', 'pill-row');
    const resolvedType = r.type && r.type !== 'unknown' ? r.type : (r.reportedType || 'unknown');
    pills.append(
      element('span', t('domain_' + r.domain), 'status-pill'),
      element('span', t('type_' + resolvedType), 'status-pill'),
      element('span', `${t('severity_' + r.severityLevel)} (${r.severityScore})`, 'sev-badge sev-pill-' + r.severityLevel)
    );
    if (r.crew) pills.append(element('span', 'Brigada: ' + r.crew, 'crew-chip'));

    const metaRow = element('div', '', 'operator-card-meta');
    const copyBtn = element('button', t('myReportsCopyId'), 'secondary small-btn');
    copyBtn.type = 'button';
    copyBtn.onclick = () => { void copyText(r.id, copyBtn, t('myReportsCopyId')); };
    metaRow.append(
      element('span', formatDate(r.created)),
      r.closed ? element('span', '✓ ' + formatDate(r.closed)) : ''
    );

    const photos = element('div', '', 'my-report-photos');
    const makeThumb = (src, labelText) => {
      const fig = element('figure', '', 'my-report-thumb');
      const im = element('img');
      im.src = src;
      im.alt = labelText;
      im.loading = 'lazy';
      fig.append(im, element('figcaption', labelText));
      fig.onclick = () => openLightbox(src, r.address + ' — ' + labelText, t('status_' + r.status));
      return fig;
    };
    photos.append(makeThumb(`/api/reports/mine/${r.id}/photo`, t('myReportsBefore')));
    if (r.hasProof) {
      photos.append(makeThumb(`/api/reports/mine/${r.id}/proof`, t('myReportsAfter')));
    }

    const actions = element('div', '', 'feedback-row');
    actions.append(metaRow, copyBtn);

    card.append(head, pills);
    if (r.note) card.append(element('p', r.note, 'muted'));
    card.append(photos, actions);
    return card;
  }));
}

async function loadMyReports() {
  if (!citizen?.verified) return;
  try {
    const res = await api('reports/mine');
    myReports = res.reports || [];
    renderMyReports();
  } catch {}
}

// 4-step Resident Tracking
function updateTrackingSteps(status) {
  const stepsEl = $('tracking-steps');
  const order = ['new', 'reviewed', 'proof_submitted', 'resolved'];
  const idx = order.indexOf(status);
  if (idx === -1) {
    stepsEl.hidden = true;
    return;
  }
  stepsEl.hidden = false;
  for (const li of stepsEl.querySelectorAll('li')) {
    const stepIdx = order.indexOf(li.dataset.step);
    li.classList.toggle('is-done', stepIdx < idx || (status === 'resolved' && stepIdx === idx));
    li.classList.toggle('is-current', status !== 'resolved' && stepIdx === idx);
  }
}

$('tracking-form').addEventListener('submit', async event => {
  event.preventDefault();
  const key = $('tracking-id').value.trim().toLowerCase();
  $('tracking-steps').hidden = true;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(key)) {
    feedback('tracking-feedback', 'Murojaat raqamini to‘liq kiriting.', true);
    return;
  }
  const button = $('tracking-form').querySelector('button');
  button.disabled = true;
  feedback('tracking-feedback', '…');
  try {
    const result = await api('tracking/' + key);
    const domainStr = result.domain ? ' · ' + t('domain_' + result.domain) : '';
    const sevStr = result.severity_level ? ' · ' + t('severity_' + result.severity_level) : '';
    feedback('tracking-feedback', `${t('status_' + result.status)}${domainStr}${sevStr} · ${formatDate(result.updated)}`);
    updateTrackingSteps(result.status);
  } catch (error) {
    feedback('tracking-feedback', error.message, true);
  } finally {
    button.disabled = false;
  }
});

// Lightbox modal
const photoModal = $('photo-modal');
function openLightbox(src, title, caption) {
  $('photo-modal-title').textContent = title || t('lightboxTitle');
  $('photo-modal-caption').textContent = caption || '';
  $('photo-modal-img').src = src;
  $('photo-modal-link').href = src;
  if (typeof photoModal.showModal === 'function') photoModal.showModal();
  else window.open(src, '_blank', 'noopener');
}
$('photo-modal-close').addEventListener('click', () => photoModal.close());
photoModal.addEventListener('click', event => { if (event.target === photoModal) photoModal.close(); });

// CleanSpot 4-Tier Rewards View
$('cleanspot-go-auth').onclick = () => void switchTab('resident');

async function loadCleanSpot() {
  const profileHost = $('cleanspot-profile');
  const notice = $('cleanspot-auth-notice');
  const boardHost = $('cleanspot-leaderboard');

  try {
    const { leaderboard } = await api('cleanspot/leaderboard');
    boardHost.replaceChildren();
    if (!leaderboard.length) {
      boardHost.append(element('p', 'Hali faollar ro‘yxati shakllanmoqda.', 'muted'));
    } else {
      for (const item of leaderboard) {
        const row = element('div', '', 'leaderboard-row');
        row.append(
          element('strong', `#${item.rank} · ${item.displayName}`),
          element('span', `${item.tierLabels?.[getLang()] ?? item.tierKey} · ${item.resolvedCount} ✓`, 'muted'),
          element('span', `${item.totalPoints} ${t('ecoBall')}`, 'ecoball-chip')
        );
        boardHost.append(row);
      }
    }
  } catch {}

  if (!citizen?.verified) {
    notice.hidden = false;
    profileHost.hidden = true;
    return;
  }

  notice.hidden = true;
  profileHost.hidden = false;
  profileHost.replaceChildren(element('p', '…', 'panel muted'));

  try {
    const profile = await api('cleanspot/me');
    citizen.points = profile.availablePoints;
    updateCitizenUI();

    profileHost.replaceChildren();
    const heroCard = element('section', '', 'panel cleanspot-hero-card');
    heroCard.append(
      element('h2', `${citizen.fullName} · ${profile.tier.labels[getLang()] ?? profile.tier.key} (Tier ${profile.tier.tier}/4)`),
      element('p', `Sarflash mumkin: ${profile.availablePoints} ${t('ecoBall')} · Jami to‘plangan: ${profile.totalPoints} ${t('ecoBall')}`),
    );

    if (profile.badges.length) {
      const badgeRow = element('div', '', 'pill-row');
      for (const b of profile.badges) {
        badgeRow.append(element('span', '★ ' + t('badge_' + b), 'status-pill status-resolved'));
      }
      heroCard.append(badgeRow);
    }

    const tierGrid = element('div', '', 'tier-grid');
    for (const tier of profile.tiers) {
      const card = element('div', '', 'tier-card' + (tier.tier === profile.tier.tier ? ' is-current' : ''));
      card.append(
        element('small', `Tier ${tier.tier}`, 'muted'),
        element('strong', tier.name),
        element('span', `${tier.minPoints}${tier.maxPoints ? '–' + tier.maxPoints : '+'} ${t('ecoBall')}`, 'muted')
      );
      tierGrid.append(card);
    }
    heroCard.append(element('h3', t('cleanspotTiersTitle')), tierGrid);

    const rewardsCard = element('section', '', 'panel');
    rewardsCard.append(element('h2', t('cleanspotRewardsTitle')));
    const rewardFeedback = element('p', '', 'feedback');
    rewardFeedback.setAttribute('role', 'status');
    const rewardList = element('div', '', 'reward-grid');

    for (const r of profile.rewards) {
      const item = element('div', '', 'reward-card');
      const info = element('div');
      info.append(
        element('strong', r.title),
        element('p', `${r.description} · Tier ${r.minTier}+ · ${r.cost} ${t('ecoBall')}`, 'muted')
      );
      const btn = element('button', t('redeemBtn'), r.eligible ? 'primary small-btn' : 'secondary small-btn');
      btn.disabled = !r.eligible;
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          const receipt = await api('cleanspot/redeem', 'POST', { rewardCode: r.code });
          feedback('cleanspot-redeem-msg', `${t('voucherLabel')}: ${receipt.voucherCode}`);
          await loadCleanSpot();
        } catch (err) {
          rewardFeedback.textContent = err.message;
          rewardFeedback.classList.add('error');
          btn.disabled = false;
        }
      };
      item.append(info, btn);
      rewardList.append(item);
    }
    rewardFeedback.id = 'cleanspot-redeem-msg';
    rewardsCard.append(rewardFeedback, rewardList);

    const historyCard = element('section', '', 'panel');
    historyCard.append(element('h2', t('cleanspotLedgerTitle')));
    if (profile.redemptions.length) {
      for (const v of profile.redemptions) {
        const row = element('div', '', 'leaderboard-row');
        row.append(element('strong', v.title), element('span', v.voucherCode, 'voucher-pill'));
        historyCard.append(row);
      }
    }
    if (!profile.ledger.length) {
      historyCard.append(element('p', 'Hali ball yozuvlari yo‘q. Murojaat yuboring va tasdiqlanishini kuting.', 'muted'));
    } else {
      for (const entry of profile.ledger) {
        const row = element('div', '', 'leaderboard-row');
        row.append(
          element('span', `${entry.event_type} · ${entry.note || formatDate(entry.created)}`),
          element('strong', `+${entry.points} ${t('ecoBall')}`, 'status-pill status-resolved')
        );
        historyCard.append(row);
      }
    }

    profileHost.append(heroCard, rewardsCard, historyCard);
  } catch (err) {
    profileHost.replaceChildren(element('p', err.message, 'panel feedback error'));
  }
}

// Open Data View (Guliston)
async function loadOpenData() {
  const kpisHost = $('opendata-kpis');
  const domainsHost = $('opendata-domains');
  const apiListHost = $('opendata-api-list');
  const preview = $('opendata-preview');

  const endpoints = [
    ['Open311 Services Catalog', '/api/open/v1/services'],
    ['Open311 Anonymized Requests', '/api/open/v1/requests'],
    ['RFC 7946 GeoJSON Feed', '/api/open/v1/requests.geojson'],
    ['Public KPI Statistics', '/api/open/v1/stats'],
  ];

  apiListHost.replaceChildren(...endpoints.map(([label, url]) => {
    const row = element('div', '', 'api-endpoint-row');
    const left = element('div');
    left.append(element('strong', label), element('div', url, 'muted'));
    const btn = element('button', 'JSON', 'secondary small-btn');
    btn.onclick = async () => {
      preview.hidden = false;
      preview.textContent = '…';
      try {
        const res = await fetch(url, { headers: { 'X-Lang': getLang() } });
        const json = await res.json();
        preview.textContent = JSON.stringify(json, null, 2).slice(0, 4000);
      } catch (e) {
        preview.textContent = e.message;
      }
    };
    row.append(left, btn);
    return row;
  }));

  try {
    const stats = await api('open/v1/stats');
    const criticalCount = stats.bySeverity?.find(s => s.level === 'critical')?.count ?? 0;
    const highCount = stats.bySeverity?.find(s => s.level === 'high')?.count ?? 0;
    kpisHost.replaceChildren(
      ...[
        [stats.totalReports, 'Jami ochiq murojaatlar', stats.standard],
        [`${stats.resolutionRatePct}%`, 'Bartaraf etish ko‘rsatkichi', `${stats.resolvedCount} ta yopilgan`],
        [stats.avgResolutionHours !== null ? `${stats.avgResolutionHours} h` : '—', 'O‘rtacha yopish vaqti', 'SLA asosida'],
        [criticalCount + highCount, 'Kritik / Yuqori ustuvorlik', `${criticalCount} kritik · ${highCount} yuqori`],
      ].map(([val, lbl, sub]) => {
        const card = element('div', '', 'stat');
        card.append(element('strong', String(val)), element('span', lbl), element('small', sub));
        return card;
      })
    );
    const domainCounts = Object.fromEntries((stats.byDomain || []).map(d => [d.domain, d.count]));
    const domainsList = config.domains?.length ? config.domains : FALLBACK_DOMAINS;
    domainsHost.replaceChildren(...domainsList.map(d => {
      const row = element('div', '', 'roadmap-card');
      const left = element('div');
      left.append(element('strong', t('domain_' + d.id)), element('p', `SLA: ${d.slaHours || 24} h`, 'muted'));
      row.append(left, element('span', String(domainCounts[d.id] ?? 0), 'ecoball-chip'));
      return row;
    }));
  } catch {}
}

// Operator Workspace
const operatorMap = cityMap($('operator-map'), {
  onPinClick: pin => {
    if (!pin?.id) return;
    focusReportOnMap(pin.id, false);
    const card = document.querySelector(`.report[data-report-id="${pin.id}"]`);
    card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  },
});

const logistics = setupLogistics($('logistics'), api, () => reports);
$('area-filter').oninput = renderReports;
$('type-filter').onchange = renderReports;
$('domain-filter').onchange = renderReports;
$('severity-filter').onchange = renderReports;

function getFilteredReports() {
  const filter = $('filter').value;
  const domainFilter = $('domain-filter').value || 'all';
  const severityFilter = $('severity-filter').value || 'all';
  const typeFilter = $('type-filter').value || 'all';
  const area = $('area-filter').value.trim().toLocaleLowerCase();
  const order = ['proof_submitted', 'new', 'reviewed', 'resolved'];
  return reports
    .filter(report =>
      (filter === 'all' || filter === report.status) &&
      (domainFilter === 'all' || report.domain === domainFilter) &&
      (severityFilter === 'all' || report.severity_level === severityFilter) &&
      (typeFilter === 'all' || report.type === typeFilter || report.reported_type === typeFilter) &&
      report.address.toLocaleLowerCase().includes(area)
    )
    .sort((a, b) =>
      order.indexOf(a.status) - order.indexOf(b.status) ||
      (b.severity_score || 0) - (a.severity_score || 0) ||
      b.created.localeCompare(a.created)
    );
}

function focusReportOnMap(reportId, scrollMap = true) {
  selectedReportId = reportId;
  const list = getFilteredReports();
  const mappable = list.filter(r => r.lat !== null);
  const target = list.find(r => r.id === reportId) || null;
  for (const card of $('reports').querySelectorAll('.report')) {
    card.classList.toggle('selected-case', card.dataset.reportId === reportId);
  }
  operatorMap.show(mappable, target && target.lat !== null ? { center: target, selectedId: target.id } : { selectedId: reportId });
  if (scrollMap) $('operator-map').scrollIntoView({ block: 'center' });
}

const isConfidentialAdminHash = () => /^#(?:admin|boshqaruv)$/iu.test(window.location.hash);

function syncOperatorAuthView() {
  const showAdminLogin = !currentOperator && isConfidentialAdminHash();
  $('operator-auth-panel').hidden = Boolean(currentOperator) || showAdminLogin;
  $('super-admin-auth-panel').hidden = Boolean(currentOperator) || !showAdminLogin;
  if (showAdminLogin) $('admin-password')?.focus();
}

function setSession(authenticated, operator = null) {
  currentOperator = authenticated ? operator : null;
  const isSuper = Boolean(authenticated && operator?.role === 'super_admin');
  $('workspace').hidden = !authenticated;
  syncOperatorAuthView();
  $('nav-admin-operators').hidden = !isSuper;
  $('admin-operators').hidden = !isSuper;
  $('pending-ops-banner').hidden = true;
  const pill = $('operator-identity-pill');
  if (authenticated && operator) {
    pill.textContent = operator.role === 'super_admin'
      ? operator.fullName
      : `${operator.fullName} · ${operator.organization}`;
    pill.hidden = false;
  } else {
    pill.hidden = true;
    pill.textContent = '';
  }
  if (!authenticated) {
    reports = [];
    adminOperators = [];
    auditEntries = [];
    lastAdminSummary = null;
    opStatusFilter = null;
    selectedReportId = null;
    operatorMap.show([]);
    logistics.clear();
    $('reports').replaceChildren();
    $('stats').replaceChildren();
    $('queue-count').textContent = '';
    $('operators-list').replaceChildren();
    $('operator-status-tabs').replaceChildren();
    $('audit-log-list').replaceChildren();
    $('operator-admin-stats').replaceChildren();
  }
}

function setOpAuthMode(mode) {
  opAuthMode = mode;
  $('op-mode-login').classList.toggle('is-active', mode === 'login');
  $('op-mode-register').classList.toggle('is-active', mode === 'register');
  $('op-mode-status').classList.toggle('is-active', mode === 'status');
  $('login-form').hidden = mode !== 'login';
  $('operator-register-form').hidden = mode !== 'register';
  $('operator-status-form').hidden = mode !== 'status';
  feedback('operator-feedback');
}

function renderStatusCard(email, res) {
  const box = $('op-status-result');
  box.hidden = false;
  if (!res?.found || res.status === 'not_found') {
    box.replaceChildren(element('p', t('opStatusNotFound'), 'muted'));
    return;
  }

  const isActive = res.status === 'active';
  const isPending = res.status === 'pending';
  const isDeclined = res.status === 'rejected' || res.status === 'suspended';

  const steps = element('div', '', 'op-steps-bar');
  const s1 = element('span', t('opStep1'), 'op-step-pill is-done');
  const s2 = element(
    'span',
    t('opStep2'),
    'op-step-pill ' + (isActive ? 'is-done' : isPending ? 'is-active' : 'is-error')
  );
  const s3 = element(
    'span',
    t('opStep3'),
    'op-step-pill ' + (isActive ? 'is-done' : isDeclined ? 'is-error' : '')
  );
  steps.append(s1, s2, s3);

  const head = element('div', '', 'operator-card-head');
  head.append(
    element('strong', res.organization ? `${email} · ${res.organization}` : email),
    element('span', t('opStatus_' + res.status), 'status-pill op-status-' + res.status)
  );

  box.replaceChildren(steps, head);
  if (res.rejectionReason) {
    box.append(element('p', 'Sabab: ' + res.rejectionReason, 'feedback error'));
  }
  if (isActive) {
    const goLogin = element('button', t('opGoToLoginBtn'), 'primary small-btn');
    goLogin.type = 'button';
    goLogin.onclick = () => {
      $('op-email').value = email;
      setOpAuthMode('login');
      $('password').focus();
    };
    box.append(goLogin);
  }
}

function renderAuditLog() {
  const list = $('audit-log-list');
  if (!auditEntries.length) {
    list.replaceChildren(element('p', t('auditEmpty'), 'muted'));
    return;
  }
  list.replaceChildren(...auditEntries.map(entry => {
    const row = element('div', '', 'audit-row');
    const left = element('div');
    left.append(
      element('strong', entry.operatorName + ' '),
      element('span', `${entry.action} · ${entry.targetType}:${entry.targetId.slice(0, 8)}`),
      entry.details ? element('span', ' · ' + entry.details, 'muted') : ''
    );
    row.append(left, element('time', formatDate(entry.created)));
    return row;
  }));
}

function renderAdminOperators(summary = null) {
  const effectiveSummary = summary || lastAdminSummary || {
    total: adminOperators.length,
    pending: adminOperators.filter(o => o.status === 'pending').length,
    active: adminOperators.filter(o => o.status === 'active').length,
    suspended: adminOperators.filter(o => o.status === 'suspended').length,
    rejected: adminOperators.filter(o => o.status === 'rejected').length,
  };
  lastAdminSummary = effectiveSummary;

  if (opStatusFilter === null) {
    opStatusFilter = effectiveSummary.pending > 0 ? 'pending' : 'all';
  }

  const banner = $('pending-ops-banner');
  if (effectiveSummary.pending > 0 && currentOperator?.role === 'super_admin') {
    $('pending-ops-text').textContent = t('pendingOpsMsg', { n: effectiveSummary.pending });
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }

  const statsBox = $('operator-admin-stats');
  statsBox.replaceChildren(
    ...[
      [t('opStatTotal'), effectiveSummary.total],
      [t('opStatPending'), effectiveSummary.pending],
      [t('opStatActive'), effectiveSummary.active],
      [t('opStatSuspended'), effectiveSummary.suspended],
      [t('opStatRejected'), effectiveSummary.rejected],
    ].map(([label, count]) => {
      const tile = element('div', '', 'stat');
      tile.append(element('strong', String(count)), element('span', label));
      return tile;
    })
  );

  const tabsBox = $('operator-status-tabs');
  tabsBox.replaceChildren(
    ...[
      ['pending', `${t('opStatPending')} (${effectiveSummary.pending})`],
      ['active', `${t('opStatActive')} (${effectiveSummary.active})`],
      ['suspended', `${t('opStatSuspended')} (${effectiveSummary.suspended})`],
      ['rejected', `${t('opStatRejected')} (${effectiveSummary.rejected})`],
      ['all', `${t('opFilterAll')} (${effectiveSummary.total})`],
    ].map(([key, label]) => {
      const btn = element('button', label, 'secondary small-btn' + (opStatusFilter === key ? ' is-active' : ''));
      btn.type = 'button';
      btn.onclick = () => {
        opStatusFilter = key;
        renderAdminOperators(effectiveSummary);
      };
      return btn;
    })
  );

  const filterSelect = $('audit-operator-filter');
  const prevFilter = filterSelect.value || '';
  filterSelect.replaceChildren(
    new Option(t('auditAllOperators'), ''),
    new Option('Tizim Moderatori', 'super_admin'),
    ...adminOperators.map(op => new Option(`${op.fullName} (${op.email})`, op.id))
  );
  if ([...filterSelect.options].some(o => o.value === prevFilter)) filterSelect.value = prevFilter;

  const visibleOps = opStatusFilter === 'all'
    ? adminOperators
    : adminOperators.filter(op => op.status === opStatusFilter);

  const list = $('operators-list');
  if (!visibleOps.length) {
    list.replaceChildren(element('p', t('opEmptyList'), 'muted'));
    return;
  }

  list.replaceChildren(...visibleOps.map(op => {
    const card = element('article', '', 'operator-card');
    card.dataset.operatorId = op.id;

    const head = element('div', '', 'operator-card-head');
    const titleWrap = element('div');
    titleWrap.append(
      element('strong', op.fullName),
      op.position ? element('span', ' · ' + op.position, 'muted') : ''
    );
    const pill = element('span', t('opStatus_' + op.status), 'status-pill op-status-' + op.status);
    head.append(titleWrap, pill);

    const meta = element('div', '', 'operator-card-meta');
    meta.append(
      element('span', op.email),
      element('span', op.organization),
      op.phone ? element('span', op.phone) : '',
      op.lastLoginAt ? element('span', 'Oxirgi kirish: ' + formatDate(op.lastLoginAt)) : ''
    );

    const kpi = element('div', '', 'operator-kpi-strip');
    const s = op.stats || {};
    kpi.append(
      element('span', `Tasdiqlagan: ${s.reviewed ?? 0}`),
      element('span', `Biriktirgan: ${s.assigned ?? 0}`),
      element('span', `Yopgan: ${s.resolved ?? 0}`),
      element('span', `Sessiyalar: ${s.activeSessions ?? 0}`)
    );

    card.append(head, meta, kpi);
    if (op.rejectionReason) {
      card.append(element('p', 'Sabab: ' + op.rejectionReason, 'feedback error'));
    }

    const rowMsg = element('span', '', 'feedback');
    const runOpAction = async (path, body = {}, container = card, successNote = '') => {
      const btns = [...container.querySelectorAll('button')];
      btns.forEach(b => { b.disabled = true; });
      rowMsg.textContent = '…';
      rowMsg.classList.remove('error');
      try {
        const res = await api(`operators/${op.id}/${path}`, 'POST', body);
        if (successNote) {
          feedback('operator-feedback', successNote + (res.emailNotified ? t('opEmailSentSuffix') : ''));
        }
        if (path === 'approve' && op.status === 'pending' && effectiveSummary.pending <= 1) {
          opStatusFilter = 'all';
        }
        await loadAdminOperators();
      } catch (err) {
        rowMsg.textContent = err.message;
        rowMsg.classList.add('error');
        btns.forEach(b => { b.disabled = false; });
      }
    };

    if (op.status === 'pending') {
      const controls = element('div', '', 'operator-card-controls');
      const reasonInput = element('input');
      reasonInput.type = 'text';
      reasonInput.placeholder = t('opReasonPlaceholder');
      const approveBtn = element('button', '✓ ' + t('opApproveBtn'), 'primary small-btn');
      approveBtn.type = 'button';
      approveBtn.onclick = () => runOpAction('approve', {}, controls, t('opApprovedNotify'));
      const rejectBtn = element('button', '✕ ' + t('opRejectBtn'), 'secondary small-btn');
      rejectBtn.type = 'button';
      rejectBtn.onclick = () => runOpAction('reject', { reason: reasonInput.value }, controls);
      controls.append(reasonInput, approveBtn, rejectBtn);
      card.append(controls, rowMsg);
    } else {
      const more = element('details', '', 'op-more-actions');
      more.append(element('summary', t('opMoreActions')));
      const controls = element('div', '', 'operator-card-controls');
      const reasonInput = element('input');
      reasonInput.type = 'text';
      reasonInput.placeholder = t('opReasonPlaceholder');
      const pwInput = element('input');
      pwInput.type = 'password';
      pwInput.placeholder = t('opNewPwPlaceholder');

      if (op.status === 'active') {
        const suspendBtn = element('button', t('opSuspendBtn'), 'secondary small-btn');
        suspendBtn.type = 'button';
        suspendBtn.onclick = () => runOpAction('suspend', { reason: reasonInput.value }, controls);
        const revokeBtn = element('button', t('opRevokeBtn'), 'secondary small-btn');
        revokeBtn.type = 'button';
        revokeBtn.onclick = () => runOpAction('revoke-sessions', {}, controls);
        const resetBtn = element('button', t('opResetPwBtn'), 'secondary small-btn');
        resetBtn.type = 'button';
        resetBtn.onclick = () => runOpAction('reset-password', { newPassword: pwInput.value }, controls);
        controls.append(reasonInput, pwInput, suspendBtn, revokeBtn, resetBtn);
      } else {
        const activateBtn = element('button', t('opActivateBtn'), 'primary small-btn');
        activateBtn.type = 'button';
        activateBtn.onclick = () => runOpAction('approve', {}, controls, t('opApprovedNotify'));
        const resetBtn = element('button', t('opResetPwBtn'), 'secondary small-btn');
        resetBtn.type = 'button';
        resetBtn.onclick = () => runOpAction('reset-password', { newPassword: pwInput.value }, controls);
        controls.append(pwInput, activateBtn, resetBtn);
      }
      more.append(controls);
      card.append(more, rowMsg);
    }
    return card;
  }));
}

async function loadAuditLog() {
  if (currentOperator?.role !== 'super_admin') return;
  const opFilter = $('audit-operator-filter')?.value || '';
  const query = new URLSearchParams({ limit: '40', ...(opFilter ? { operatorId: opFilter } : {}) });
  const res = await api('operators/audit?' + query.toString());
  auditEntries = res.entries || [];
  renderAuditLog();
}

async function loadAdminOperators() {
  if (currentOperator?.role !== 'super_admin') return;
  const opFilter = $('audit-operator-filter')?.value || '';
  const query = new URLSearchParams({ limit: '40', ...(opFilter ? { operatorId: opFilter } : {}) });
  const [opsRes, auditRes] = await Promise.all([
    api('operators'),
    api('operators/audit?' + query.toString()),
  ]);
  adminOperators = opsRes.operators || [];
  auditEntries = auditRes.entries || [];
  renderAdminOperators(opsRes.summary);
  renderAuditLog();
}

function selectField(label, names, value) {
  const field = element('label', label);
  const input = element('select');
  for (const [key, name] of Object.entries(names)) input.add(new Option(name, key));
  input.value = value;
  field.append(input);
  return { field, input };
}

function observationPanel(report) {
  const section = element('details', '', 'observation-panel');
  const summary = element('summary', 'Qo‘shimcha xabarlar · ' + (report.reports - 1));
  const list = element('div', '', 'observation-list');
  section.append(summary, list);
  section.addEventListener('toggle', async () => {
    if (!section.open) return;
    list.replaceChildren(element('p', '…', 'muted'));
    try {
      const path = 'reports/' + report.id + '/observations';
      const { observations } = await api(path);
      list.replaceChildren();
      for (const entry of observations) {
        const item = element('article', '', 'observation');
        item.append(
          element('strong', (entry.reporter_name ? entry.reporter_name + ' · ' : '') + entry.address),
          element('time', formatDate(entry.created), 'muted')
        );
        if (entry.note) item.append(element('p', entry.note));
        if (entry.hasPhoto) {
          const link = element('a', 'Biriktirilgan rasmni ko‘rish');
          link.href = '/api/' + (entry.merged ? 'reports/' + entry.id : path + '/' + entry.id) + '/photo';
          link.addEventListener('click', event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            openLightbox(link.href, entry.address, 'Qo‘shimcha xabar rasmi');
          });
          item.append(link);
        }
        list.append(item);
      }
      if (!observations.length) list.append(element('p', 'Qayd etilgan qo‘shimcha tafsilotlar yo‘q.', 'muted'));
    } catch (error) {
      list.replaceChildren(element('p', error.message, 'feedback error'));
    }
  });
  return section;
}

function reportCard(report) {
  const card = element('article', '', 'panel report');
  card.dataset.reportId = report.id;
  if (report.id === selectedReportId) card.classList.add('selected-case');

  const img = element('img');
  img.loading = 'lazy';
  img.src = '/api/reports/' + report.id + '/photo';
  img.alt = 'Murojaatga biriktirilgan rasm';

  const openPhoto = element('a', '', 'report-thumb-link');
  openPhoto.href = img.src;
  openPhoto.target = '_blank';
  openPhoto.rel = 'noopener';
  openPhoto.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openLightbox(img.src, report.address, t('status_' + report.status) + ' · ' + formatDate(report.created));
  });
  openPhoto.append(img);

  const content = element('div');
  const head = element('div', '', 'report-head');
  head.append(element('h3', report.address));

  const pills = element('div', '', 'pill-row');
  pills.append(element('span', t('status_' + report.status), 'status-pill status-' + report.status));
  pills.append(element('span', t('domain_' + report.domain), 'status-pill'));
  pills.append(element('span', `${t('severity_' + report.severity_level)} (${report.severity_score})`, 'sev-badge sev-pill-' + report.severity_level));
  if (report.reporter_verified) {
    pills.append(element('span', '✓ ' + (report.reporter_name || t('identifiedAs')), 'status-pill status-resolved'));
  }
  head.append(pills);

  const details = [
    report.region_id,
    formatDate(report.created),
    report.reports + ' ta xabar',
  ];
  content.append(head, element('p', details.join(' · '), 'muted'));

  // Visual Severity Meter
  const sevWrap = element('div', '', 'severity-bar-wrap sev-' + report.severity_level);
  const track = element('div', '', 'severity-track');
  const fill = element('div', '', 'severity-fill');
  fill.style.width = `${Math.min(100, Math.max(4, report.severity_score || 0))}%`;
  track.append(fill);
  sevWrap.append(track);
  content.append(sevWrap);

  if (report.note) content.append(element('p', report.note));
  if (report.reported_type && report.reported_type !== 'unknown') {
    content.append(element('p', 'Aholi tanlagan tur · ' + t('type_' + report.reported_type), 'muted'));
  }
  if (report.reports > 1) content.append(observationPanel(report));
  if (report.lat !== null) {
    const mapLink = element('a', 'Xaritada ko‘rish');
    mapLink.href = 'https://www.openstreetmap.org/?mlat=' + report.lat + '&mlon=' + report.lng + '#map=18/' + report.lat + '/' + report.lng;
    mapLink.target = '_blank';
    mapLink.rel = 'noopener';
    content.append(mapLink);
  }

  if (report.ai_type || report.ai_provider) {
    const aiBox = element('div', '', 'ai-box');
    const validText = report.ai_valid === false ? ' · ⚠ Shubhali rasm' : ' · ✓ Valid';
    const confText = report.ai_confidence !== null ? ` · ${Math.round(report.ai_confidence * 100)}%` : '';
    aiBox.append(element('strong', `AI (${report.ai_provider || 'gemini'}): ${t('type_' + (report.ai_type || 'unknown'))} · ${t('size_' + (report.ai_size || 'unknown'))}${validText}${confText}`));
    if (report.ai_validation_note) aiBox.append(element('span', report.ai_validation_note, 'muted'));
    if (report.ai_labels?.length) {
      const chips = element('div', '', 'label-chips');
      for (const lbl of report.ai_labels) chips.append(element('span', lbl, 'label-chip'));
      aiBox.append(chips);
    }
    content.append(aiBox);
  } else if (report.ai_status === 'pending') {
    content.append(element('p', t('aiStatusPending'), 'muted'));
  } else if (report.ai_status === 'failed') {
    const errBox = element('div', '', 'ai-box is-failed');
    errBox.append(element('strong', t('aiStatusFailed')), element('span', report.ai_error || '', 'muted'));
    content.append(errBox);
  }

  if (report.status === 'resolved') {
    content.append(element('p', `${t('domain_' + report.domain)} · ${t('type_' + report.type)} · ${t('size_' + report.size)}`));
  } else if (report.status !== 'proof_submitted') {
    const form = element('form');
    const domainsList = config.domains?.length ? config.domains : FALLBACK_DOMAINS;
    const domainObj = domainsList.find(d => d.id === (report.ai_domain || report.domain)) || domainsList[0];
    const domainMap = Object.fromEntries(domainsList.map(d => [d.id, t('domain_' + d.id)]));
    const domainField = selectField(t('domainLabel'), domainMap, domainObj.id);

    const buildCatOptions = dId => {
      const d = domainsList.find(x => x.id === dId) || domainsList[0];
      return Object.fromEntries(d.categories.map(c => [c, t('type_' + c)]));
    };
    const initType = report.status === 'new' ? (report.ai_type ?? report.reported_type ?? report.type) : report.type;
    const type = selectField(t('categoryLabel'), buildCatOptions(domainObj.id), domainObj.categories.includes(initType) ? initType : 'unknown');
    domainField.input.onchange = () => {
      const opts = buildCatOptions(domainField.input.value);
      type.input.replaceChildren(...Object.entries(opts).map(([k, v]) => new Option(v, k)));
    };

    const sizeMap = Object.fromEntries(SIZES.map(s => [s, t('size_' + s)]));
    const size = selectField('Ko‘lam', sizeMap, report.status === 'new' ? report.ai_size ?? report.size : report.size);
    const approve = element('button', report.status === 'new' ? 'Tasdiqlash' : 'Saqlash', 'primary');
    approve.type = 'submit';
    form.append(domainField.field, type.field, size.field, approve);

    const rowFeedback = element('p', '', 'feedback');
    rowFeedback.setAttribute('role', 'status');
    const actions = element('div', '', 'report-actions');

    async function change(path, method, data) {
      const controls = [...content.querySelectorAll('button, select')];
      controls.forEach(item => { item.disabled = true; });
      rowFeedback.textContent = '…';
      rowFeedback.classList.remove('error');
      try {
        const updated = await api(path, method, data);
        const index = reports.findIndex(item => item.id === updated.id);
        if (index !== -1 && reports[index].version < updated.version) {
          reports[index] = updated;
          logistics.syncCrews();
          renderReports();
        }
        feedback('operator-feedback', 'Murojaat yangilandi.');
      } catch (error) {
        rowFeedback.textContent = error.message;
        rowFeedback.classList.add('error');
      } finally {
        controls.forEach(item => { item.disabled = false; });
      }
    }

    const path = 'reports/' + report.id;
    const update = status => change(path, 'PATCH', {
      domain: domainField.input.value,
      type: type.input.value,
      size: size.input.value,
      status,
      version: report.version,
    });
    form.addEventListener('submit', event => { event.preventDefault(); void update('reviewed'); });

    if (config.aiEnabled && report.consent && report.status === 'new' && (!report.ai_type || report.ai_status === 'failed')) {
      const analyze = element('button', report.ai_status === 'failed' ? t('aiRetryBtn') : 'ResNet-50 / AI tahlili', 'secondary');
      analyze.addEventListener('click', () => change(path + '/analysis', 'POST'));
      actions.append(analyze);
    }
    if (config.aiEnabled && report.status === 'new' && !report.consent) {
      content.append(element('p', 'AI tahlili uchun rozilik berilmagan. Murojaatni qo‘lda tasdiqlang.', 'muted'));
    }
    content.append(form, actions, rowFeedback);
  }

  jobControls(content, report, {
    api,
    refresh: loadReports,
    readPhoto: async f => (await getPreparedPhoto(f)).dataUrl,
    near: reports.filter(other => nearby(report, other)),
    focus: () => focusReportOnMap(report.id, true),
    openLightbox,
  });

  card.append(openPhoto, content);
  return card;
}

function renderStats() {
  const activeFilter = $('filter').value;
  const critHigh = reports.filter(r => ['critical', 'high'].includes(r.severity_level) && r.status !== 'resolved').length;
  const totalSubmissions = reports.reduce((sum, r) => sum + (r.reports || 1), 0);

  const cards = [
    { key: 'all', count: reports.length, label: 'Jami', sub: `${totalSubmissions} xabar · ${critHigh} kritik/yuqori` },
    { key: 'new', count: reports.filter(r => r.status === 'new').length, label: t('status_new'), sub: 'Tekshiruv kutmoqda' },
    { key: 'reviewed', count: reports.filter(r => r.status === 'reviewed').length, label: t('status_reviewed'), sub: 'Brigadada' },
    { key: 'proof_submitted', count: reports.filter(r => r.status === 'proof_submitted').length, label: t('status_proof_submitted'), sub: 'Proof of Work' },
    { key: 'resolved', count: reports.filter(r => r.status === 'resolved').length, label: t('status_resolved'), sub: 'CleanSpot ✓' },
  ];

  $('stats').replaceChildren(...cards.map(item => {
    const btn = element('button', '', 'stat' + (activeFilter === item.key ? ' is-active' : ''));
    btn.type = 'button';
    btn.append(element('strong', String(item.count)), element('span', item.label), element('small', item.sub));
    btn.onclick = () => {
      $('filter').value = item.key;
      renderReports();
    };
    return btn;
  }));
}

function renderReports() {
  renderStats();
  const list = getFilteredReports();
  $('queue-count').textContent = `${list.length} / ${reports.length}`;
  const mappable = list.filter(r => r.lat !== null);
  const selected = selectedReportId ? list.find(r => r.id === selectedReportId) : null;
  operatorMap.show(mappable, selected ? { selectedId: selected.id } : undefined);
  $('reports').replaceChildren(...(list.length ? list.map(reportCard) : [element('p', 'Bu filtrda murojaat yo‘q.', 'panel')]));
}

function csvCell(value) {
  if (typeof value === 'number') return String(value);
  const text = String(value ?? '');
  const normalized = text.normalize('NFKC');
  const literal = /^[\t\r\n]|^[\s\p{Cf}]*[=+@-]/u.test(normalized) ? 'Matn: ' + text : text;
  return '"' + literal.replace(/"/g, '""') + '"';
}

$('export-csv').addEventListener('click', () => {
  const list = getFilteredReports();
  const header = ['ID', 'Yo‘nalish', 'Holat', 'Turi', 'Og‘irlik', 'Daraja', 'Hudud', 'Manzil', 'Xabarlar', 'Brigada', 'Kenglik', 'Uzunlik', 'Yaratilgan', 'Yopilgan'];
  const rows = list.map(r => [
    r.id, r.domain, r.status, r.type, r.severity_score, r.severity_level, r.region_id,
    r.address, r.reports, r.crew, r.lat ?? '', r.lng ?? '', r.created, r.closed ?? '',
  ]);
  const csv = '\uFEFF' + [header, ...rows].map(line => line.map(csvCell).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
  link.download = 'tozapulse-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.append(link);
  link.click();
  link.remove();
  feedback('operator-feedback', `CSV eksport qilindi (${list.length}).`);
});

async function loadReports() {
  const view = ++operatorView;
  const result = await api('reports');
  if (view !== operatorView) return;
  reports = result.reports;
  logistics.syncCrews();
  renderReports();
}

// Tab Routing
async function switchTab(tab) {
  closeGuide(false);
  activeTab = tab;
  $('resident').hidden = tab !== 'resident';
  $('cleanspot').hidden = tab !== 'cleanspot';
  $('opendata').hidden = tab !== 'opendata';
  $('operator').hidden = tab !== 'operator';
  window.scrollTo(0, 0);

  for (const [key, btnId] of [
    ['resident', 'resident-tab'],
    ['cleanspot', 'cleanspot-tab'],
    ['opendata', 'opendata-tab'],
    ['operator', 'operator-tab'],
  ]) {
    const btn = $(btnId);
    if (key === tab) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }

  if (tab === 'resident' && citizen?.verified) {
    await loadMyReports();
  } else if (tab === 'cleanspot') {
    await loadCleanSpot();
  } else if (tab === 'opendata') {
    await loadOpenData();
  } else if (tab === 'operator') {
    feedback('operator-feedback');
    try {
      const session = await api('session');
      setSession(session.authenticated, session.operator || null);
      if (session.authenticated) {
        await loadReports();
        if (session.operator?.role === 'super_admin') await loadAdminOperators();
        autoStartGuide('operator');
      }
    } catch (error) {
      feedback('operator-feedback', error.message, true);
    }
  }
}

$('resident-tab').addEventListener('click', () => switchTab('resident'));
$('cleanspot-tab').addEventListener('click', () => switchTab('cleanspot'));
$('opendata-tab').addEventListener('click', () => switchTab('opendata'));
$('operator-tab').addEventListener('click', () => switchTab('operator'));

document.querySelector('.workspace-nav a[href="#routing"]').addEventListener('click', () => { $('routing').open = true; });
document.querySelector('.brand').addEventListener('click', event => {
  event.preventDefault();
  if (window.location.hash.startsWith('#brigada=')) window.location.assign('/');
  else void switchTab('resident');
});

$('op-mode-login').addEventListener('click', () => setOpAuthMode('login'));
$('op-mode-register').addEventListener('click', () => setOpAuthMode('register'));
$('op-mode-status').addEventListener('click', () => setOpAuthMode('status'));
$('audit-operator-filter').addEventListener('change', () => { void loadAuditLog(); });
$('refresh-operators').addEventListener('click', () => { void loadAdminOperators(); });
$('pending-ops-jump').addEventListener('click', () => {
  opStatusFilter = 'pending';
  renderAdminOperators(lastAdminSummary);
  $('admin-operators').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

$('admin-back-btn').addEventListener('click', () => {
  history.replaceState(null, '', window.location.pathname + window.location.search);
  syncOperatorAuthView();
  feedback('operator-feedback');
});

$('operator-register-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('operator-register-form').querySelector('button[type="submit"]');
  button.disabled = true;
  feedback('operator-feedback');
  try {
    const res = await api('operators/register', 'POST', {
      fullName: $('op-reg-name').value,
      email: $('op-reg-email').value,
      organization: $('op-reg-org').value,
      position: $('op-reg-position').value,
      phone: $('op-reg-phone').value,
      password: $('op-reg-password').value,
    });
    $('operator-register-form').reset();
    $('op-status-email').value = res.operator.email;
    setOpAuthMode('status');
    renderStatusCard(res.operator.email, {
      found: true,
      status: res.operator.status,
      organization: res.operator.organization,
    });
    feedback('operator-feedback', t('opRegisterSuccess', { email: res.operator.email }));
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('operator-status-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('operator-status-form').querySelector('button[type="submit"]');
  button.disabled = true;
  feedback('operator-feedback');
  try {
    const email = $('op-status-email').value.trim();
    const res = await api('operators/status', 'POST', { email });
    renderStatusCard(email, res);
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('admin-create-op-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('admin-create-op-form').querySelector('button[type="submit"]');
  button.disabled = true;
  feedback('operator-feedback');
  try {
    const res = await api('operators/create', 'POST', {
      fullName: $('admin-new-name').value,
      email: $('admin-new-email').value,
      organization: $('admin-new-org').value,
      position: $('admin-new-position').value,
      phone: $('admin-new-phone').value,
      password: $('admin-new-password').value,
    });
    $('admin-create-op-form').reset();
    $('admin-quick-create').open = false;
    opStatusFilter = 'active';
    await loadAdminOperators();
    feedback('operator-feedback', t('opCreatedNotify', { email: res.operator.email }) + (res.emailNotified ? t('opEmailSentSuffix') : ''));
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('admin-login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('admin-login-form').querySelector('button[type="submit"]');
  button.disabled = true;
  feedback('operator-feedback');
  try {
    const res = await api('session', 'POST', {
      adminMode: true,
      password: $('admin-password').value,
    });
    $('admin-login-form').reset();
    if (isConfidentialAdminHash()) {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    setSession(true, res.operator || null);
    await loadReports();
    if (res.operator?.role === 'super_admin') await loadAdminOperators();
    autoStartGuide('operator');
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('login-form').querySelector('button');
  button.disabled = true;
  feedback('operator-feedback');
  try {
    const res = await api('session', 'POST', {
      email: $('op-email').value,
      password: $('password').value,
    });
    $('login-form').reset();
    setSession(true, res.operator || null);
    await loadReports();
    if (res.operator?.role === 'super_admin') await loadAdminOperators();
    autoStartGuide('operator');
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('refresh').addEventListener('click', async () => {
  feedback('operator-feedback');
  $('refresh').disabled = true;
  try {
    await loadReports();
    if (currentOperator?.role === 'super_admin') await loadAdminOperators();
  }
  catch (error) { feedback('operator-feedback', error.message, true); }
  finally { $('refresh').disabled = false; }
});

$('logout').addEventListener('click', async () => {
  try {
    await api('session', 'DELETE');
    operatorView++;
    setSession(false, null);
    feedback('operator-feedback');
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  }
});

$('filter').addEventListener('change', renderReports);

$('check-services').onclick = async () => {
  const check = $('check-services');
  check.disabled = true;
  $('service-status').textContent = '…';
  try {
    const { gemini, resnet50, email, google, routing } = await api('services');
    const labels = { ok: 'ok', unconfigured: 'off', unavailable: 'down', rejected: '403' };
    $('service-status').textContent = `ResNet-50: ${labels[resnet50] || resnet50} · Gemini: ${labels[gemini] || gemini} · Email: ${labels[email] || email} · Google: ${labels[google] || google} · OSRM: ${labels[routing] || routing}`;
  } catch (err) {
    $('service-status').textContent = err.message;
  } finally {
    check.disabled = false;
  }
};

function syncConsentAndAiText() {
  $('consent-label').hidden = !config.aiEnabled || Boolean(matchToken);
  const activeProviders = [
    config.resnet50 ? 'ResNet-50' : null,
    config.vision ? 'Gemini' : null,
  ].filter(Boolean);
  $('vision-status').textContent = activeProviders.length
    ? `AI (${activeProviders.join(' + ')}) faol.`
    : 'AI sozlanmagan. Operator qo‘lda tasdiqlaydi.';
}

// Crew view (/#brigada=<token>) with Proof-of-Work GPS Geofence + Before/After upload
async function crewView() {
  const match = /^#brigada=([a-f0-9]{64})$/.exec(window.location.hash);
  if (!match) return;
  document.querySelector('nav').hidden = true;
  const main = document.querySelector('main');
  const box = element('section', '', 'panel crew-panel');
  const msg = element('p', '', 'feedback');
  msg.setAttribute('role', 'status');
  main.replaceChildren(box);
  box.append(element('h1', t('crewTitle')), msg);

  const path = 'crew/' + match[1];
  try {
    const task = await api(path);
    const crewChip = element('span', '', 'crew-chip');
    crewChip.append(element('strong', 'Brigada: ' + task.crew));
    box.append(element('h2', task.address), crewChip);

    if (task.proof_rejection_reason) {
      box.append(element('p', 'Qaytarilgan dalil sababi: ' + task.proof_rejection_reason, 'feedback error'));
    }
    if (task.note) box.append(element('p', task.note));
    if (task.lat !== null) {
      const link = element('a', 'Xaritada ochish');
      link.href = 'https://www.openstreetmap.org/?mlat=' + task.lat + '&mlon=' + task.lng + '#map=18/' + task.lat + '/' + task.lng;
      link.target = '_blank';
      link.rel = 'noopener';
      box.append(link);
    }

    const figure = element('figure', '', 'crew-photo');
    const origImg = element('img', '', 'crew-photo-img');
    origImg.src = '/api/' + path + '/photo';
    origImg.alt = t('proofBeforeLabel');
    origImg.onerror = () => { figure.hidden = true; };
    figure.append(origImg, element('figcaption', t('proofBeforeLabel')));
    box.append(figure);

    let crewGps = null;
    const gpsRow = element('div', '', 'location-box');
    const gpsBtn = element('button', t('crewGetGpsBtn'), 'secondary');
    gpsBtn.type = 'button';
    const gpsStatus = element('span', task.lat !== null ? `Geofence talabi: nuqtadan ≤ ${task.geofenceRadiusM || 150} m` : '', 'coord-status');

    gpsBtn.onclick = () => {
      if (!navigator.geolocation) {
        gpsStatus.textContent = 'GPS qo‘llab-quvvatlanmaydi.';
        return;
      }
      gpsBtn.disabled = true;
      gpsStatus.textContent = 'GPS olinmoqda…';
      navigator.geolocation.getCurrentPosition(({ coords }) => {
        gpsBtn.disabled = false;
        crewGps = { lat: coords.latitude, lng: coords.longitude, accuracy: Math.ceil(coords.accuracy) };
        if (task.lat !== null) {
          const dist = Math.round(metersClient(task, crewGps));
          const ok = dist <= (task.geofenceRadiusM || 150);
          gpsStatus.textContent = `${formatPoint(crewGps)} · Masofa: ${dist} m · ${ok ? 'Geofence ✓' : 'Uzoq ✕'}`;
        } else {
          gpsStatus.textContent = formatPoint(crewGps);
        }
      }, () => {
        gpsBtn.disabled = false;
        gpsStatus.textContent = 'GPS olinmadi. Ruxsatni tekshiring.';
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
    };
    gpsRow.append(gpsBtn, gpsStatus);
    box.append(gpsRow);

    const form = element('form', '', 'report-form');
    const label = element('label', t('crewUploadAfterLabel'));
    const file = element('input');
    file.type = 'file';
    file.required = true;
    file.accept = 'image/jpeg,image/png,image/webp';
    const preview = element('img', '', 'crew-photo-img');
    preview.alt = t('proofAfterLabel');
    preview.hidden = true;
    const sizeInfo = element('span', t('photoMetaDefault'), 'muted');

    file.onchange = async () => {
      preview.hidden = true;
      msg.textContent = '';
      msg.classList.remove('error');
      if (!file.files[0]) return;
      try {
        const prepared = await getPreparedPhoto(file.files[0]);
        preview.src = prepared.dataUrl;
        preview.hidden = false;
        sizeInfo.textContent = `${formatBytes(prepared.finalBytes)}`;
      } catch (err) {
        msg.textContent = err.message;
        msg.classList.add('error');
      }
    };

    label.append(file);
    const save = element('button', t('crewFinishBtn'), 'primary');
    save.type = 'submit';
    form.append(label, sizeInfo, preview, save);
    box.append(form);

    form.onsubmit = async e => {
      e.preventDefault();
      save.disabled = true;
      msg.textContent = '…';
      msg.classList.remove('error');
      try {
        const prepared = await getPreparedPhoto(file.files[0]);
        await api(path, 'POST', {
          version: task.version,
          photo: prepared.dataUrl,
          lat: crewGps?.lat ?? null,
          lng: crewGps?.lng ?? null,
          accuracy: crewGps?.accuracy ?? null,
        });
        form.remove();
        gpsRow.remove();
        msg.textContent = t('crewSubmittedMsg');
      } catch (err) {
        msg.textContent = err.message;
        msg.classList.add('error');
        save.disabled = false;
      }
    };
  } catch (err) {
    msg.textContent = err.message;
    msg.classList.add('error');
  }
}

// App Boot
applyTranslations();
syncLanguageButtons();

try {
  config = await api('config');
  applyMapGeofences(residentMap);
  applyMapGeofences(operatorMap);
  initGoogleSignIn();
} catch {}

populateDomainSelects();
populateResidentCategories($('resident-domain').value);
syncConsentAndAiText();
updateGeofenceBadge();

try {
  const me = await api('auth/me');
  setCitizen(me.authenticated ? me.citizen : null);
} catch {
  setCitizen(null);
}

await crewView();
const isCrewPage = /^#brigada=/.test(window.location.hash);
if (isCrewPage) {
  autoStartGuide('crew');
} else if (isConfidentialAdminHash()) {
  await switchTab('operator');
} else {
  autoStartGuide('resident');
}

window.addEventListener('hashchange', () => {
  if (isConfidentialAdminHash()) void switchTab('operator');
  else if (activeTab === 'operator') syncOperatorAuthView();
});

window.addEventListener('keydown', event => {
  if (event.ctrlKey && event.shiftKey && event.code === 'KeyA' && activeTab === 'operator' && !currentOperator) {
    event.preventDefault();
    window.location.hash = '#admin';
    syncOperatorAuthView();
  }
});

$('help-btn').addEventListener('click', () => {
  if (isCrewPage) startGuide('crew');
  else startGuide(activeTab === 'operator' ? 'operator' : activeTab === 'cleanspot' ? 'cleanspot' : activeTab === 'opendata' ? 'opendata' : 'resident');
});
document.documentElement.dataset.appReady = '1';
