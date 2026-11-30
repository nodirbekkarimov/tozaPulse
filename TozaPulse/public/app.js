import { cityMap } from './map.js';
import { jobControls, setupLogistics, nearby, copyText } from './dispatch.js';

const $ = id => document.getElementById(id);
const typeNames = {
  unknown: 'Aniqlanmagan',
  household: 'Maishiy',
  construction: 'Qurilish',
  hazardous: 'Xavfli chiqindi gumoni',
};
const sizeNames = {
  unknown: 'Aniqlanmagan',
  small: 'Kichik',
  medium: 'O‘rtacha',
  large: 'Katta',
};
const statusNames = {
  new: 'Yangi',
  reviewed: 'Tasdiqlangan',
  resolved: 'Bartaraf etilgan',
};
const dateFormat = new Intl.DateTimeFormat('uz-UZ', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'Asia/Tashkent',
});

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const SMALL_FILE_THRESHOLD = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const TARGET_COMPRESSED_BYTES = 3.8 * 1024 * 1024;
const MAX_RAW_BYTES = 25 * 1024 * 1024;
const MAX_DIMENSION = 1600;
const DEFAULT_PHOTO_META = 'JPG, PNG, WebP · Katta rasmlar avtomatik 4 MB gacha siqiladi';

let location = null;
let locationRequest = 0;
let reports = [];
let vision = false;
let operatorView = 0;
let gpsCandidate = null;
let selectedReportId = null;
let lastSubmittedId = '';
let droppedPhotoFile = null;
let preparedPhotoCache = { file: null, promise: null };

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function feedback(id, message = '', error = false) {
  $(id).textContent = message;
  $(id).classList.toggle('error', error);
}

function formatPoint({ lat, lng }) {
  return lat.toFixed(5) + ', ' + lng.toFixed(5);
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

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
  if (!file || !ALLOWED_MIMES.has(file.type)) {
    throw new Error('JPG, PNG yoki WebP rasm tanlang.');
  }
  if (file.size > MAX_RAW_BYTES) {
    throw new Error('Rasm hajmi 25 MB dan oshmasligi kerak.');
  }

  const rawDataUrl = await readRawDataUrl(file);
  const img = await loadImage(rawDataUrl);
  const width = img.naturalWidth;
  const height = img.naturalHeight;

  if (file.size < SMALL_FILE_THRESHOLD && width <= MAX_DIMENSION && height <= MAX_DIMENSION) {
    return {
      dataUrl: rawDataUrl,
      originalBytes: file.size,
      finalBytes: file.size,
      compressed: false,
      width,
      height,
    };
  }

  const targetMime = file.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
  const attempts = [
    [MAX_DIMENSION, 0.86],
    [MAX_DIMENSION, 0.76],
    [MAX_DIMENSION, 0.65],
    [MAX_DIMENSION, 0.52],
    [1200, 0.74],
    [1200, 0.58],
    [960, 0.62],
    [960, 0.48],
  ];

  let best = null;
  for (const [dim, quality] of attempts) {
    best = renderCanvasDataUrl(img, dim, targetMime, quality);
    if (best.bytes <= TARGET_COMPRESSED_BYTES) break;
  }

  if (!best || best.bytes > MAX_UPLOAD_BYTES) {
    throw new Error('Rasmni 4 MB gacha siqib bo‘lmadi. Boshqa rasm tanlang.');
  }

  return {
    dataUrl: best.dataUrl,
    originalBytes: file.size,
    finalBytes: best.bytes,
    compressed: true,
    width: best.width,
    height: best.height,
  };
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
      headers: data ? { 'Content-Type': 'application/json' } : undefined,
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
    if (result.status === 401 && path !== 'session') setSession(false);
    throw new Error(body.error);
  }
  return body;
}

// Resident map & GPS
const residentMap = cityMap($('resident-map'), point => {
  cancelLocationRequest();
  location = point;
  $('manual-point').value = '';
  $('clear-point').hidden = false;
  $('coordinates').textContent = 'Chiqindi nuqtasi tanlandi · ' + formatPoint(point);
});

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
}

$('clear-point').onclick = resetLocation;
$('confirm-gps').onclick = () => {
  if (!gpsCandidate) return;
  location = gpsCandidate;
  cancelLocationRequest();
  $('manual-point').value = '';
  $('clear-point').hidden = false;
  residentMap.show([location], location);
  $('coordinates').textContent = 'Qurilma nuqtasi tasdiqlandi · ' + formatPoint(location);
};
$('manual-point').addEventListener('input', () => {
  cancelLocationRequest();
  location = null;
  residentMap.show([]);
  $('clear-point').hidden = !$('manual-point').value.trim();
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
      $('coordinates').textContent = 'GPS aniqligi past (' + radius + ' m). Chiqindi nuqtasini xaritada belgilang.';
      return;
    }
    gpsCandidate = { lat: coords.latitude, lng: coords.longitude };
    $('confirm-gps').hidden = false;
    $('coordinates').textContent = 'Qurilma nuqtasi · ' + formatPoint(point) + ' · taxminiy aniqlik ' + radius + ' m. Chiqindi shu yerda bo‘lsa tasdiqlang.';
  }, error => {
    if (request !== locationRequest) return;
    const messages = {
      1: 'Joylashuvga ruxsat berilmadi.',
      2: 'Qurilma joylashuvni topa olmadi.',
      3: 'GPS kutish vaqti tugadi.',
    };
    $('coordinates').textContent = (messages[error.code] || 'Joylashuv aniqlanmadi.') + ' Xaritadan belgilang yoki koordinata kiriting.';
    $('locate').disabled = false;
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 16000 });
});

// Photo upload & Drag-and-drop
async function handlePhotoSelection(file) {
  const preview = $('photo-preview');
  const meta = $('photo-meta');
  preview.hidden = true;
  feedback('report-feedback');
  if (!file) {
    meta.textContent = DEFAULT_PHOTO_META;
    return;
  }
  meta.textContent = 'Rasm tayyorlanmoqda…';
  try {
    const result = await getPreparedPhoto(file);
    if (currentPhotoFile() !== file) return;
    preview.src = result.dataUrl;
    preview.hidden = false;
    meta.textContent = result.compressed
      ? `Siqildi: ${formatBytes(result.originalBytes)} → ${formatBytes(result.finalBytes)} (${result.width}×${result.height})`
      : `Tanlandi: ${formatBytes(result.finalBytes)} (${result.width}×${result.height})`;
  } catch (error) {
    meta.textContent = DEFAULT_PHOTO_META;
    feedback('report-feedback', error.message, true);
  }
}

$('photo').addEventListener('change', () => {
  droppedPhotoFile = null;
  void handlePhotoSelection($('photo').files[0]);
});

const photoDrop = $('photo-drop');
for (const evt of ['dragenter', 'dragover']) {
  photoDrop.addEventListener(evt, e => {
    e.preventDefault();
    photoDrop.classList.add('is-dragover');
  });
}
for (const evt of ['dragleave', 'drop']) {
  photoDrop.addEventListener(evt, () => {
    photoDrop.classList.remove('is-dragover');
  });
}
photoDrop.addEventListener('drop', e => {
  e.preventDefault();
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
  if (lastSubmittedId) {
    void copyText(lastSubmittedId, $('copy-tracking-id'), 'Raqamni nusxalash');
  }
});

$('report-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (gpsCandidate) {
    feedback('report-feedback', 'Qurilma nuqtasini tasdiqlang yoki olib tashlang.', true);
    return;
  }
  const file = currentPhotoFile();
  if (!file) {
    feedback('report-feedback', 'JPG, PNG yoki WebP rasm tanlang.', true);
    return;
  }
  $('copy-tracking-id').hidden = true;
  const fields = [...$('report-form').elements].filter(field => !field.disabled);
  fields.forEach(field => { field.disabled = true; });
  feedback('report-feedback', 'Yuborilmoqda…');
  try {
    let point = location;
    const raw = $('manual-point').value.trim();
    if (raw) {
      const pair = raw.split(',').map(value => value.trim());
      if (pair.length !== 2 || pair.some(value => !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value))) {
        throw new Error('Koordinatani 40.49, 68.77 shaklida kiriting.');
      }
      const [lat, lng] = pair.map(Number);
      if (Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new Error('Koordinata chegaradan tashqarida.');
      point = { lat, lng };
    }
    const prepared = await getPreparedPhoto(file);
    const report = await api('reports', 'POST', {
      address: $('address').value,
      note: $('note').value,
      ...point,
      photo: prepared.dataUrl,
      consentProvider: $('consent').checked ? 'gemini' : null,
    });
    $('report-form').reset();
    droppedPhotoFile = null;
    preparedPhotoCache = { file: null, promise: null };
    resetLocation();
    $('photo-preview').hidden = true;
    $('photo-preview').removeAttribute('src');
    $('photo-meta').textContent = DEFAULT_PHOTO_META;
    lastSubmittedId = report.id;
    $('tracking-id').value = report.id;
    $('copy-tracking-id').hidden = false;
    feedback('tracking-feedback');
    $('tracking-steps').hidden = true;
    feedback(
      'report-feedback',
      (report.duplicate ? 'Xabaringiz mavjud murojaatga qo‘shildi.' : 'Murojaatingiz qabul qilindi.') + ' Raqam: ' + report.id
    );
  } catch (error) {
    feedback('report-feedback', error.message, true);
  } finally {
    fields.forEach(field => { field.disabled = false; });
  }
});

// Resident tracking with 3-step visual progress bar
function updateTrackingSteps(status) {
  const stepsEl = $('tracking-steps');
  const order = ['new', 'reviewed', 'resolved'];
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
  feedback('tracking-feedback', 'Tekshirilmoqda…');
  try {
    const result = await api('tracking/' + key);
    feedback('tracking-feedback', statusNames[result.status] + ' · ' + dateFormat.format(new Date(result.updated)));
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
  $('photo-modal-title').textContent = title || 'Murojaat rasmi';
  $('photo-modal-caption').textContent = caption || '';
  $('photo-modal-img').src = src;
  $('photo-modal-link').href = src;
  if (typeof photoModal.showModal === 'function') photoModal.showModal();
  else window.open(src, '_blank', 'noopener');
}
$('photo-modal-close').addEventListener('click', () => photoModal.close());
photoModal.addEventListener('click', event => {
  if (event.target === photoModal) photoModal.close();
});

// Operator workspace
const operatorMap = cityMap($('operator-map'), {
  onPinClick: pin => {
    if (!pin?.id) return;
    focusReportOnMap(pin.id, false);
    const card = document.querySelector(`.report[data-report-id="${pin.id}"]`);
    card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  },
});

const logistics = setupLogistics($('logistics'), api, () => reports);
for (const [key, name] of Object.entries({ all: 'Barcha turlar', ...typeNames })) {
  $('type-filter').add(new Option(name, key));
}
$('area-filter').oninput = renderReports;
$('type-filter').onchange = renderReports;

function getFilteredReports() {
  const filter = $('filter').value;
  const typeFilter = $('type-filter').value;
  const area = $('area-filter').value.trim().toLocaleLowerCase();
  const order = Object.keys(statusNames);
  return reports
    .filter(report =>
      (filter === 'all' || filter === report.status) &&
      (typeFilter === 'all' || report.type === typeFilter) &&
      report.address.toLocaleLowerCase().includes(area)
    )
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.created.localeCompare(a.created));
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

function setSession(authenticated) {
  $('workspace').hidden = !authenticated;
  $('login-form').hidden = authenticated;
  if (!authenticated) {
    reports = [];
    selectedReportId = null;
    operatorMap.show([]);
    logistics.clear();
    $('reports').replaceChildren();
    $('stats').replaceChildren();
    $('queue-count').textContent = '';
  }
}

function selectField(label, names, value) {
  const field = element('label', label);
  const input = element('select');
  for (const [key, name] of Object.entries(names)) input.add(new Option(name, key));
  input.value = value;
  field.append(input);
  return { field, input };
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
  openPhoto.title = 'Rasmni kattalashtirish';
  openPhoto.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openLightbox(img.src, report.address, statusNames[report.status] + ' · ' + dateFormat.format(new Date(report.created)));
  });
  openPhoto.append(img);

  const content = element('div');
  const head = element('div', '', 'report-head');
  head.append(element('h3', report.address));

  const pills = element('div', '', 'pill-row');
  pills.append(element('span', statusNames[report.status], 'status-pill status-' + report.status));
  const isHazardous = (report.type === 'hazardous' || report.ai_type === 'hazardous') && report.status !== 'resolved';
  if (isHazardous) {
    pills.append(element('span', 'Xavfli', 'status-pill status-hazardous'));
  }
  head.append(pills);

  const details = [
    statusNames[report.status],
    dateFormat.format(new Date(report.created)),
    report.reports + ' ta xabar',
  ];
  content.append(head, element('p', details.join(' · '), 'muted'));
  if (report.note) content.append(element('p', report.note));
  if (report.lat !== null) {
    const map = element('a', 'Xaritada ko‘rish');
    map.href = 'https://www.openstreetmap.org/?mlat=' + report.lat + '&mlon=' + report.lng + '#map=18/' + report.lat + '/' + report.lng;
    map.target = '_blank';
    map.rel = 'noopener';
    content.append(map);
  }
  if (report.ai_type) {
    content.append(element('p', 'AI taxmini: ' + typeNames[report.ai_type] + ' · ' + sizeNames[report.ai_size]));
  }
  if (report.status === 'resolved') {
    content.append(element('p', typeNames[report.type] + ' · ' + sizeNames[report.size]));
  } else {
    const form = element('form');
    const type = selectField('Chiqindi turi', typeNames, report.status === 'new' ? report.ai_type ?? report.type : report.type);
    const size = selectField('Taxminiy ko‘lam', sizeNames, report.status === 'new' ? report.ai_size ?? report.size : report.size);
    const approve = element('button', report.status === 'new' ? 'Tasdiqlash' : 'Saqlash', 'primary');
    form.append(type.field, size.field, approve);

    const rowFeedback = element('p', '', 'feedback');
    rowFeedback.setAttribute('role', 'status');
    const actions = element('div', '', 'report-actions');

    async function change(path, method, data) {
      const controls = [...content.querySelectorAll('button, select')];
      controls.forEach(item => { item.disabled = true; });
      rowFeedback.textContent = 'Bajarilmoqda…';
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
    const update = status => change(path, 'PATCH', { type: type.input.value, size: size.input.value, status, version: report.version });
    form.addEventListener('submit', event => { event.preventDefault(); void update('reviewed'); });

    if (vision && report.consent && report.status === 'new' && !report.ai_type) {
      const analyze = element('button', 'Rasmni Gemini bilan tahlil qilish', 'secondary');
      analyze.addEventListener('click', () => change(path + '/analysis', 'POST'));
      actions.append(analyze);
    }
    if (vision && report.status === 'new' && !report.consent) {
      content.append(element('p', 'Gemini uchun rozilik berilmagan. Murojaatni qo‘lda tasdiqlang.', 'muted'));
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
  const hazardousCount = reports.filter(r => (r.type === 'hazardous' || r.ai_type === 'hazardous') && r.status !== 'resolved').length;
  const totalSubmissions = reports.reduce((sum, r) => sum + (r.reports || 1), 0);

  const cards = [
    {
      key: 'all',
      count: reports.length,
      label: 'Jami murojaatlar',
      sub: `${totalSubmissions} ta xabar · ${hazardousCount} ta xavfli`,
    },
    {
      key: 'new',
      count: reports.filter(r => r.status === 'new').length,
      label: statusNames.new,
      sub: 'Tekshiruv kutmoqda',
    },
    {
      key: 'reviewed',
      count: reports.filter(r => r.status === 'reviewed').length,
      label: statusNames.reviewed,
      sub: 'Brigada jarayonida',
    },
    {
      key: 'resolved',
      count: reports.filter(r => r.status === 'resolved').length,
      label: statusNames.resolved,
      sub: 'Dalil bilan yopilgan',
    },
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
  $('queue-count').textContent = `Ko‘rsatilmoqda: ${list.length} / ${reports.length}`;
  const mappable = list.filter(r => r.lat !== null);
  const selected = selectedReportId ? list.find(r => r.id === selectedReportId) : null;
  operatorMap.show(mappable, selected ? { selectedId: selected.id } : undefined);
  $('reports').replaceChildren(...(list.length ? list.map(reportCard) : [element('p', 'Bu filtrda murojaat yo‘q.', 'panel')]));
}

function csvCell(value) {
  const str = String(value ?? '');
  return /[",\r\n]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
}

$('export-csv').addEventListener('click', () => {
  const list = getFilteredReports();
  const header = ['ID', 'Holat', 'Turi', 'Ko‘lam', 'Manzil', 'Izoh', 'Xabarlar', 'Brigada', 'Kenglik', 'Uzunlik', 'Yaratilgan', 'Yangilangan', 'Yopilgan'];
  const rows = list.map(r => [
    r.id,
    statusNames[r.status] ?? r.status,
    typeNames[r.type] ?? r.type,
    sizeNames[r.size] ?? r.size,
    r.address,
    r.note,
    r.reports,
    r.crew,
    r.lat ?? '',
    r.lng ?? '',
    r.created,
    r.updated,
    r.closed ?? '',
  ]);
  const csv = '\uFEFF' + [header, ...rows].map(line => line.map(csvCell).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
  link.download = 'tozapulse-guliston-' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.append(link);
  link.click();
  link.remove();
  feedback('operator-feedback', `CSV eksport qilindi (${list.length} ta murojaat).`);
});

async function loadReports() {
  const view = ++operatorView;
  const result = await api('reports');
  if (view !== operatorView) return;
  reports = result.reports;
  logistics.syncCrews();
  renderReports();
}

async function show(operator) {
  $('operator').hidden = !operator;
  window.scrollTo(0, 0);
  $('resident').hidden = operator;
  $('resident-tab').removeAttribute('aria-current');
  $('operator-tab').removeAttribute('aria-current');
  $(operator ? 'operator-tab' : 'resident-tab').setAttribute('aria-current', 'page');
  if (!operator) return;
  feedback('operator-feedback');
  try {
    const session = await api('session');
    setSession(session.authenticated);
    if (session.authenticated) await loadReports();
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  }
}

$('resident-tab').addEventListener('click', () => show(false));
document.querySelector('.workspace-nav a[href="#routing"]').addEventListener('click', () => { $('routing').open = true; });
document.querySelector('.brand').addEventListener('click', event => {
  event.preventDefault();
  if (window.location.hash.startsWith('#brigada=')) window.location.assign('/');
  else void show(false);
});
$('operator-tab').addEventListener('click', () => show(true));

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('login-form').querySelector('button');
  button.disabled = true;
  feedback('operator-feedback');
  try {
    await api('session', 'POST', { password: $('password').value });
    $('login-form').reset();
    setSession(true);
    await loadReports();
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('refresh').addEventListener('click', async () => {
  feedback('operator-feedback');
  $('refresh').disabled = true;
  try { await loadReports(); }
  catch (error) { feedback('operator-feedback', error.message, true); }
  finally { $('refresh').disabled = false; }
});

$('logout').addEventListener('click', async () => {
  try {
    await api('session', 'DELETE');
    operatorView++;
    setSession(false);
    feedback('operator-feedback');
  } catch (error) {
    feedback('operator-feedback', error.message, true);
  }
});

$('filter').addEventListener('change', renderReports);

$('check-services').onclick = async () => {
  const check = $('check-services');
  check.disabled = true;
  $('service-status').textContent = 'Tekshirilmoqda…';
  try {
    const { gemini, routing } = await api('services');
    const labels = {
      ok: 'aloqa bor',
      unconfigured: 'sozlanmagan',
      unavailable: 'ulanish yo‘q',
      rejected: 'so‘rov rad etildi',
    };
    $('service-status').textContent = 'Gemini: ' + labels[gemini] + ' · OSRM: ' + labels[routing];
  } catch (err) {
    $('service-status').textContent = err.message;
  } finally {
    check.disabled = false;
  }
};

try {
  ({ vision } = await api('config'));
  $('consent-label').hidden = !vision;
  $('vision-status').textContent = vision
    ? 'Gemini tahlili rozilik berilgan yangi rasmlarda mavjud.'
    : 'AI tahlili sozlanmagan. Turi va ko‘lamini operator tasdiqlaydi.';
} catch {
  $('vision-status').textContent = 'AI holatini yuklab bo‘lmadi.';
}

// Crew view (/#brigada=<token>)
async function crewView() {
  const match = /^#brigada=([a-f0-9]{64})$/.exec(window.location.hash);
  if (!match) return;
  document.querySelector('nav').hidden = true;
  const main = document.querySelector('main');
  const box = element('section', '', 'panel crew-panel');
  const msg = element('p', '', 'feedback');
  msg.setAttribute('role', 'status');
  main.replaceChildren(box);
  box.append(element('h1', 'Brigada topshirig‘i'), msg);
  const path = 'crew/' + match[1];
  try {
    const task = await api(path);
    const crewChip = element('span', '', 'crew-chip');
    crewChip.append(element('strong', 'Brigada: ' + task.crew));
    box.append(element('h2', task.address), crewChip);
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
    origImg.alt = 'Asl chiqindi rasmi';
    origImg.onerror = () => { figure.hidden = true; };
    figure.append(origImg, element('figcaption', 'Muammo rasmi (tozalashdan oldin)'));
    box.append(figure);

    const form = element('form', '', 'report-form');
    const label = element('label', 'Tozalangandan keyingi rasm');
    const file = element('input');
    file.type = 'file';
    file.required = true;
    file.accept = 'image/jpeg,image/png,image/webp';
    const preview = element('img', '', 'crew-photo-img');
    preview.alt = 'Yakuniy rasm ko‘rinishi';
    preview.hidden = true;
    const sizeInfo = element('span', 'JPG, PNG, WebP · Katta rasmlar avtomatik siqiladi', 'muted');

    file.onchange = async () => {
      preview.hidden = true;
      msg.textContent = '';
      msg.classList.remove('error');
      if (!file.files[0]) return;
      try {
        const prepared = await getPreparedPhoto(file.files[0]);
        preview.src = prepared.dataUrl;
        preview.hidden = false;
        sizeInfo.textContent = prepared.compressed
          ? `Siqildi: ${formatBytes(prepared.originalBytes)} → ${formatBytes(prepared.finalBytes)}`
          : `Tanlandi: ${formatBytes(prepared.finalBytes)}`;
      } catch (err) {
        msg.textContent = err.message;
        msg.classList.add('error');
      }
    };

    label.append(file);
    const save = element('button', 'Ishni yakunlash', 'primary');
    form.append(label, sizeInfo, preview, save);
    box.append(form);

    form.onsubmit = async e => {
      e.preventDefault();
      save.disabled = true;
      msg.textContent = 'Yuklanmoqda…';
      msg.classList.remove('error');
      try {
        const prepared = await getPreparedPhoto(file.files[0]);
        await api(path, 'POST', { version: task.version, photo: prepared.dataUrl });
        form.remove();
        msg.textContent = 'Topshiriq yakunlandi. Natija operatorga saqlandi.';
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

await crewView();
