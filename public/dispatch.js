import { t } from './i18n.js';

function node(tag, text, className) {
  const n = document.createElement(tag);
  if (text) n.textContent = text;
  if (className) n.className = className;
  return n;
}

function button(label, action, className = 'secondary') {
  const b = node('button', label, className);
  b.type = 'button';
  b.onclick = action;
  return b;
}

export async function copyText(text, triggerButton, defaultLabel) {
  let copied = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {}
  }
  if (!copied) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.className = 'sr-copy-helper';
    document.body.append(area);
    area.select();
    try { copied = document.execCommand('copy'); } catch {}
    area.remove();
  }
  if (triggerButton) {
    triggerButton.textContent = copied ? t('copiedBtn') : t('copyFailedBtn');
    setTimeout(() => { triggerButton.textContent = defaultLabel; }, 2000);
  }
  return copied;
}

function distance(a, b) {
  const k = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * k / 2) ** 2 + Math.cos(a.lat * k) * Math.cos(b.lat * k) * Math.sin((b.lng - a.lng) * k / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function nearby(a, b) {
  return a.id !== b.id && a.status === 'new' && b.status !== 'resolved' && a.lat !== null && b.lat !== null && distance(a, b) <= 100 && Math.abs(Date.parse(a.created) - Date.parse(b.created)) <= 86400000;
}

export function jobControls(host, report, { api, refresh, readPhoto, near, focus, openLightbox }) {
  const bar = node('div', '', 'report-actions');
  const message = node('p', '', 'feedback');
  message.setAttribute('role', 'status');

  if (report.lat !== null) bar.append(button('Xaritada ajratish', focus));

  const run = async (action, getData) => {
    const controls = [...host.querySelectorAll('.report-actions input, .report-actions button, .report-actions select, .proof-review-box input, .proof-review-box button')];
    controls.forEach(n => { n.disabled = true; });
    message.textContent = '';
    message.classList.remove('error');
    try {
      await api('jobs/' + report.id + '/' + action, 'POST', { version: report.version, ...await getData() });
      await refresh();
    } catch (e) {
      message.textContent = e.message;
      message.classList.add('error');
      controls.forEach(n => { n.disabled = false; });
    }
  };

  if (report.crewToken) {
    const share = node('a', 'Brigada uchun shaxsiy havola');
    share.href = '/#brigada=' + report.crewToken;
    share.target = '_blank';
    share.rel = 'noopener';
    const copyBtn = button('Havolani nusxalash', () => {
      const fullUrl = new URL('/#brigada=' + report.crewToken, window.location.origin).href;
      void copyText(fullUrl, copyBtn, 'Havolani nusxalash');
    }, 'secondary small-btn');
    bar.append(share, copyBtn);
  }

  if (report.crew) {
    const chip = node('span', '', 'crew-chip');
    chip.append(node('strong', 'Brigada: ' + report.crew));
    bar.append(chip);
  }

  if (report.status === 'reviewed') {
    if (report.proof_rejection_reason) {
      const rejectedNote = node('p', 'Oldingi dalil qaytarildi: ' + report.proof_rejection_reason, 'feedback error');
      host.append(rejectedNote);
    }
    const crew = node('input');
    crew.placeholder = 'Brigada nomi';
    crew.maxLength = 80;
    crew.setAttribute('aria-label', 'Brigada nomi');
    bar.append(crew, button('Biriktirish', () => run('assign', () => ({ crew: crew.value }))));

    if (report.crew) {
      const label = node('label', 'Tozalangandan keyingi rasm');
      const file = node('input');
      file.type = 'file';
      file.accept = 'image/jpeg,image/png,image/webp';
      label.append(file);
      bar.append(label, button('Dalil bilan yakunlash', () => run('finish', async () => {
        if (!file.files[0]) throw Error('JPG, PNG yoki WebP rasm tanlang.');
        return { photo: await readPhoto(file.files[0]) };
      })));
    }
  }

  if (report.status === 'proof_submitted') {
    const proofBox = node('div', '', 'proof-review-box');
    const title = node('strong', 'Proof of Work — Operator tekshiruvi kutilmoqda');
    const compareGrid = node('div', '', 'proof-compare-grid');

    const makeCompareCard = (src, labelText) => {
      const wrap = node('figure', '', 'proof-compare-item');
      const img = node('img');
      img.src = src;
      img.alt = labelText;
      img.loading = 'lazy';
      wrap.append(img, node('figcaption', labelText));
      if (openLightbox) {
        wrap.onclick = () => openLightbox(src, report.address + ' — ' + labelText, report.crew ? 'Brigada: ' + report.crew : '');
      }
      return wrap;
    };

    compareGrid.append(
      makeCompareCard('/api/reports/' + report.id + '/photo', t('proofBeforeLabel')),
      makeCompareCard('/api/jobs/' + report.id + '/proof', t('proofAfterLabel'))
    );

    const metaRow = node('div', '', 'pill-row');
    if (report.proof_distance_m !== null) {
      const cls = report.proof_geofence_ok ? 'status-pill status-resolved' : 'status-pill status-hazardous';
      metaRow.append(node('span', `Geofence GPS: ${report.proof_distance_m} m ${report.proof_geofence_ok ? '✓' : '✕'}`, cls));
    }
    if (report.proof_ai_verified !== null) {
      const cls = report.proof_ai_verified ? 'status-pill status-resolved' : 'status-pill status-new';
      const pct = report.proof_ai_score !== null ? ` (${Math.round(report.proof_ai_score * 100)}%)` : '';
      metaRow.append(node('span', `AI Dalil: ${report.proof_ai_verified ? 'Tasdiqlandi' : 'Tekshirish kerak'}${pct}`, cls));
    }

    const actions = node('div', '', 'report-actions');
    const approveBtn = button(t('proofApproveBtn'), () => run('verify-proof', () => ({ approve: true })), 'primary');
    const rejectInput = node('input');
    rejectInput.placeholder = t('proofRejectPlaceholder');
    rejectInput.maxLength = 300;
    const rejectBtn = button(t('proofRejectBtn'), () => run('verify-proof', () => ({ approve: false, reason: rejectInput.value })), 'secondary');

    actions.append(approveBtn, rejectInput, rejectBtn);
    proofBox.append(title, compareGrid, metaRow);
    if (report.proof_ai_note) proofBox.append(node('p', report.proof_ai_note, 'muted'));
    proofBox.append(actions);
    host.append(proofBox);
  }

  if (report.closed) {
    const evidence = node('a', 'Yakuniy rasm');
    evidence.href = '/api/jobs/' + report.id + '/proof';
    evidence.target = '_blank';
    evidence.rel = 'noopener';
    if (openLightbox) {
      evidence.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        openLightbox(evidence.href, report.address + ' — Yakuniy rasm', 'Brigada yakuniy dalil rasmi');
      });
    }
    bar.append(evidence);
  }

  if (near.length) {
    const picker = node('select');
    picker.setAttribute('aria-label', 'Ehtimoliy takroriy murojaatlar');
    for (const r of near) {
      picker.add(new Option(r.address + ' · ' + Math.round(distance(report, r)) + ' m · ' + r.id.slice(0, 6), r.id));
    }
    const compare = node('a', 'Ikkinchi rasmni solishtirish');
    compare.target = '_blank';
    compare.rel = 'noopener';
    const link = () => { compare.href = '/api/reports/' + picker.value + '/photo'; };
    picker.onchange = link;
    link();
    if (openLightbox) {
      compare.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const chosen = near.find(r => r.id === picker.value);
        openLightbox(compare.href, (chosen ? chosen.address : 'Takroriy murojaat') + ' — Solishtirish', 'Ehtimoliy takroriy murojaat rasmi');
      });
    }
    bar.append(
      node('strong', 'Ehtimoliy takror'),
      picker,
      compare,
      button('Tanlangan murojaatga birlashtirish', () => run('merge', () => ({ target: picker.value })))
    );
  }

  host.append(bar, message);
}

export function setupLogistics(host, api, getReports) {
  host.innerHTML =
    '<h3>Brigada marshruti</h3>' +
    '<p>GPS nuqtali, tasdiqlangan topshiriqlar (kritik va yuqori og‘irlik ustuvor). Yo‘l hisobi uchun OSRM ishlatiladi.</p>' +
    '<div class="toolbar">' +
      '<input data-base aria-label="Depo koordinatasi" placeholder="Depo: 40.49, 68.78">' +
      '<select data-crew aria-label="Marshrut brigadasi"><option value="">Brigadani tanlang</option></select>' +
    '</div>' +
    '<div data-route class="route-box" aria-live="polite"></div>' +
    '<h3>Samaradorlik o‘lchovlari</h3>' +
    '<p>Bir xil hudud va bekatlar uchun eski jadval hamda yangi marshrutning haqiqiy odometr va vaqt yozuvlarini kiriting.</p>' +
    '<form data-pilot class="toolbar"></form>' +
    '<div data-history aria-live="polite"></div>';

  const get = k => host.querySelector('[data-' + k + ']');
  let generation = 0;
  const route = get('route');
  const history = get('history');

  function renderRouteResult(headerText, stops, crew) {
    const heading = node('strong', headerText);
    const ol = node('ol', '', 'route-list');
    stops.forEach(item => {
      const coords = item.lat !== null ? ' (' + item.lat.toFixed(4) + ', ' + item.lng.toFixed(4) + ')' : '';
      const sevTag = item.severity_score ? ` [${item.severity_score} ball]` : '';
      ol.append(node('li', item.address + coords + sevTag));
    });
    const copyBtn = button('Marshrutni nusxalash', () => {
      const lines = [
        'TozaPulse Marshrut · Brigada: ' + crew,
        headerText,
        ...stops.map((item, idx) => (idx + 1) + '. ' + item.address + (item.lat !== null ? ' (' + item.lat.toFixed(5) + ', ' + item.lng.toFixed(5) + ')' : '')),
      ];
      void copyText(lines.join('\n'), copyBtn, 'Marshrutni nusxalash');
    }, 'secondary small-btn');
    route.replaceChildren(heading, ol, copyBtn);
    return heading;
  }

  const calculate = button('Yo‘l marshrutini hisoblash', async () => {
    const current = ++generation;
    route.replaceChildren();
    const raw = get('base').value.split(',').map(v => v.trim());
    const crew = get('crew').value.trim();
    const list = getReports().filter(r => r.status === 'reviewed' && r.crew === crew && r.lat !== null);
    if (!crew || !list.length || raw.length !== 2 || raw.some(v => !v || !Number.isFinite(Number(v))) || Math.abs(+raw[0]) > 90 || Math.abs(+raw[1]) > 180) {
      route.textContent = 'Depo koordinatasi va GPS nuqtali topshiriq biriktirilgan brigadani kiriting.';
      return;
    }
    if (list.length > 24) {
      route.textContent = 'Bir qatnov uchun eng ko‘pi bilan 24 ta bekat tanlanadi. Brigada vazifalarini taqsimlang.';
      return;
    }
    const pending = [...list];
    const fallbackStops = [];
    let last = { lat: +raw[0], lng: +raw[1] };
    while (pending.length) {
      // Weight distance against severity so critical spots get priority when close
      pending.sort((a, b) => (distance(last, a) - (a.severity_score || 0) * 4) - (distance(last, b) - (b.severity_score || 0) * 4));
      last = pending.shift();
      fallbackStops.push(last);
    }

    const routeStatus = renderRouteResult('Taxminiy tartib · yo‘l hisobi yuklanmoqda', fallbackStops, crew);
    calculate.disabled = true;

    try {
      const points = [{ lat: +raw[0], lng: +raw[1] }, ...list];
      const response = await fetch(
        'https://router.project-osrm.org/trip/v1/driving/' + points.map(p => p.lng + ',' + p.lat).join(';') + '?source=first&roundtrip=true&overview=false',
        { signal: AbortSignal.timeout(15000) }
      );
      const data = await response.json();
      if (current !== generation) return;
      if (!response.ok || data.code !== 'Ok' || data.trips?.length !== 1 || data.waypoints?.length !== points.length) throw Error();
      const trip = data.trips[0];
      if (!Number.isFinite(trip.distance) || !Number.isFinite(trip.duration)) throw Error();
      const ordered = list
        .map((r, i) => ({ r, order: data.waypoints[i + 1].waypoint_index }))
        .sort((a, b) => a.order - b.order)
        .map(({ r }) => r);
      renderRouteResult((trip.distance / 1000).toFixed(1) + ' km · ' + Math.round(trip.duration / 60) + ' daqiqa · depoga qaytish bilan', ordered, crew);
    } catch {
      if (current === generation) {
        routeStatus.textContent = 'Geografik yaqinlik va og‘irlik bo‘yicha tartib. Yo‘l masofasi va vaqti mavjud emas.';
      }
    } finally {
      calculate.disabled = false;
    }
  });
  get('crew').after(calculate);

  const form = get('pilot');
  for (const [key, title, type] of [
    ['day', 'Sana', 'date'],
    ['stops', 'Bekatlar soni', 'number'],
    ['baseline', 'Eski jadval, km', 'number'],
    ['actual', 'Yangi marshrut, km', 'number'],
    ['base_time', 'Eski jadval, daq.', 'number'],
    ['actual_time', 'Yangi marshrut, daq.', 'number'],
  ]) {
    const label = node('label', title);
    const input = node('input');
    input.name = key;
    input.type = type;
    input.required = true;
    if (type === 'number') {
      input.step = key === 'stops' ? '1' : '0.01';
      input.min = input.step;
    }
    label.append(input);
    form.append(label);
  }
  const save = node('button', 'O‘lchovni saqlash', 'primary');
  form.append(save);

  async function show() {
    const rows = await api('pilots');
    history.replaceChildren();
    if (!rows.length) {
      history.textContent = 'Samaradorlik o‘lchovlari hali kiritilmagan.';
      return;
    }
    const totals = rows.reduce((acc, d) => {
      acc.stops += d.stops;
      acc.baseKm += d.baseline;
      acc.actualKm += d.actual;
      acc.baseMin += d.base_time;
      acc.actualMin += d.actual_time;
      return acc;
    }, { stops: 0, baseKm: 0, actualKm: 0, baseMin: 0, actualMin: 0 });
    const savedKm = totals.baseKm - totals.actualKm;
    const savedPct = totals.baseKm > 0 ? (100 * savedKm / totals.baseKm) : 0;
    const savedMin = totals.baseMin - totals.actualMin;

    const summary = node(
      'div',
      `Jami natija (${rows.length} qatnov · ${totals.stops} bekat): ${savedKm.toFixed(1)} km (${savedPct.toFixed(1)}%) va ${savedMin.toFixed(1)} daqiqa tejaldi`,
      'pilot-summary'
    );
    history.append(summary);

    for (const d of rows) {
      const diff = d.baseline - d.actual;
      const pct = d.baseline > 0 ? (100 * diff / d.baseline).toFixed(1) : '0.0';
      history.append(node(
        'p',
        d.day + ' · ' + d.stops + ' bekat · masofa farqi ' + diff.toFixed(1) + ' km (' + pct + '%) · vaqt farqi ' + (d.base_time - d.actual_time).toFixed(1) + ' daq.',
        'pilot-row'
      ));
    }
  }

  host.append(button('O‘lchovlar tarixini ko‘rish', () => show().catch(e => { history.textContent = e.message; })));

  form.onsubmit = async e => {
    e.preventDefault();
    save.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(form));
      for (const k in data) if (k !== 'day') data[k] = Number(data[k]);
      await api('pilots', 'POST', data);
      form.reset();
      await show();
    } catch (err) {
      history.textContent = err.message;
    } finally {
      save.disabled = false;
    }
  };

  function syncCrews() {
    const select = get('crew');
    const selected = select.value;
    const crews = [...new Set(getReports().filter(r => r.status === 'reviewed' && r.crew && r.lat !== null).map(r => r.crew))].sort();
    select.replaceChildren(new Option('Brigadani tanlang', ''), ...crews.map(crew => new Option(crew, crew)));
    if (crews.includes(selected)) select.value = selected;
  }

  return {
    syncCrews,
    clear() {
      generation++;
      route.replaceChildren();
      history.replaceChildren();
      form.reset();
      syncCrews();
      get('crew').value = '';
      get('base').value = '';
    },
  };
}
