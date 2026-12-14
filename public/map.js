// Web Mercator coordinates for standard OpenStreetMap raster tiles.
const GULISTON = { lat: 40.4897, lng: 68.7842 };
const STATUS_COLORS = {
  new: '#d97706',
  reviewed: '#1d6fa5',
  proof_submitted: '#6d28d9',
  resolved: '#146c43',
  hazardous: '#c92a2a',
  critical: '#b91c1c',
  default: '#145a40',
};

export function cityMap(host, selectOrOptions) {
  const options = typeof selectOrOptions === 'function' ? { select: selectOrOptions } : (selectOrOptions || {});
  const select = options.select || null;
  const onPinClick = options.onPinClick || null;

  let center = { ...GULISTON };
  let zoom = 14;
  let pins = [];
  let geofencePolygons = [];
  let selectedId = null;
  let accuracyPoint = null;
  let generation = 0;

  const canvas = document.createElement('canvas');
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', select
    ? 'Xarita. Strelkalar bilan yuring, g‘ildirak bilan kattalashtiring, Enter bilan markazni tanlang.'
    : 'Operator xaritasi. Strelkalar bilan yuring, g‘ildirak bilan kattalashtiring.');

  const controls = document.createElement('div');
  controls.className = 'toolbar';

  const zoomBadge = document.createElement('span');
  zoomBadge.className = 'map-zoom-badge';
  zoomBadge.textContent = zoom + 'x';

  const credit = document.createElement('a');
  credit.href = 'https://www.openstreetmap.org/copyright';
  credit.target = '_blank';
  credit.rel = 'noopener';
  credit.textContent = '© OpenStreetMap';

  const message = document.createElement('small');

  function button(label, title, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'secondary small-btn';
    b.textContent = label;
    if (title) b.title = title;
    b.onclick = fn;
    controls.append(b);
    return b;
  }

  button('−', 'Zoom out', () => scale(-1));
  button('+', 'Zoom in', () => scale(1));
  controls.append(zoomBadge);
  const pickBtn = select ? button('Markazni tanlash', 'Select center', () => choose(center)) : null;
  const resetBtn = button('Guliston', 'Guliston center', () => {
    center = { ...GULISTON };
    zoom = 14;
    draw();
  });
  controls.append(credit);
  host.append(canvas, controls, message);

  const world = (z = zoom) => 256 * 2 ** z;

  function project({ lat, lng }, z = zoom) {
    const sin = Math.sin(Math.min(85, Math.max(-85, lat)) * Math.PI / 180);
    const w = world(z);
    return [(lng + 180) / 360 * w, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * w];
  }

  function inverse(x, y, z = zoom) {
    const w = world(z);
    return {
      lng: ((x / w * 360) % 360 + 360) % 360 - 180,
      lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * Math.min(w, Math.max(0, y)) / w))) * 180 / Math.PI,
    };
  }

  function scale(delta, anchor) {
    const nextZoom = Math.max(3, Math.min(19, zoom + delta));
    if (nextZoom === zoom) return;
    if (anchor) {
      const rect = canvas.getBoundingClientRect();
      const offsetX = anchor.x - rect.width / 2;
      const offsetY = anchor.y - rect.height / 2;
      const [cx, cy] = project(center, zoom);
      const target = inverse(cx + offsetX, cy + offsetY, zoom);
      zoom = nextZoom;
      const [tx, ty] = project(target, zoom);
      center = inverse(tx - offsetX, ty - offsetY, zoom);
    } else {
      zoom = nextZoom;
    }
    draw();
  }

  function choose(p) {
    pins = [p];
    accuracyPoint = null;
    select(p);
    draw();
  }

  function pinColor(p) {
    if ((p.type === 'hazardous' || p.severity_level === 'critical') && p.status !== 'resolved') return STATUS_COLORS.critical;
    if (p.status && STATUS_COLORS[p.status]) return STATUS_COLORS[p.status];
    return STATUS_COLORS.default;
  }

  const cache = new Map();

  function draw() {
    if (!host.clientWidth) return;
    zoomBadge.textContent = zoom + 'x';
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const width = host.clientWidth;
    const height = canvas.clientHeight || 300;
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }

    const ctx = canvas.getContext('2d');
    const epoch = ++generation;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const [cx, cy] = project(center);
    const left = cx - width / 2;
    const top = cy - height / 2;

    ctx.fillStyle = '#eaf1eb';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = '#d3e0d5';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x < width; x += 32) { ctx.moveTo(x, 0); ctx.lineTo(x, height); }
    for (let y = 0; y < height; y += 32) { ctx.moveTo(0, y); ctx.lineTo(width, y); }
    ctx.stroke();

    function drawGeofences() {
      if (!geofencePolygons.length) return;
      for (const poly of geofencePolygons) {
        const pts = poly.polygon || poly;
        if (!Array.isArray(pts) || pts.length < 3) continue;
        ctx.save();
        ctx.beginPath();
        pts.forEach((pt, idx) => {
          const [px, py] = project(pt);
          const sx = px - left;
          const sy = py - top;
          if (idx === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        });
        ctx.closePath();
        ctx.fillStyle = poly.fill || 'rgba(20, 90, 64, 0.05)';
        ctx.fill();
        ctx.setLineDash(poly.dashed ? [6, 5] : []);
        ctx.lineWidth = poly.lineWidth || 2;
        ctx.strokeStyle = poly.stroke || 'rgba(20, 90, 64, 0.55)';
        ctx.stroke();
        ctx.restore();
      }
    }

    function drawAccuracy() {
      if (!accuracyPoint || !Number.isFinite(accuracyPoint.accuracy)) return;
      const [ax, ay] = project(accuracyPoint);
      const sx = ax - left;
      const sy = ay - top;
      const metersPerPixel = 156543.03392 * Math.cos(accuracyPoint.lat * Math.PI / 180) / (2 ** zoom);
      const r = Math.max(10, Math.min(Math.max(width, height), accuracyPoint.accuracy / metersPerPixel));
      const accurate = accuracyPoint.accuracy <= 50;

      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, 2 * Math.PI);
      ctx.fillStyle = accurate ? 'rgba(20, 90, 64, 0.14)' : 'rgba(217, 119, 6, 0.14)';
      ctx.fill();
      ctx.lineWidth = 1.75;
      if (!accurate) ctx.setLineDash([5, 4]);
      ctx.strokeStyle = accurate ? 'rgba(20, 90, 64, 0.65)' : 'rgba(217, 119, 6, 0.8)';
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      ctx.arc(sx, sy, 5.5, 0, 2 * Math.PI);
      ctx.fillStyle = accurate ? '#145a40' : '#d97706';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.restore();
    }

    function drawPin(p, isSelected) {
      const [px, py] = project(p);
      const sx = px - left;
      const sy = py - top;
      if (sx < -28 || sx > width + 28 || sy < -28 || sy > height + 28) return;
      const color = pinColor(p);

      ctx.save();
      if (isSelected || (p.severity_level === 'critical' && p.status !== 'resolved')) {
        ctx.beginPath();
        ctx.arc(sx, sy, isSelected ? 20 : 15, 0, 2 * Math.PI);
        ctx.fillStyle = isSelected ? 'rgba(20, 90, 64, 0.22)' : 'rgba(185, 28, 28, 0.18)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = isSelected ? '#0d422e' : '#b91c1c';
        ctx.stroke();
      }

      ctx.shadowColor = 'rgba(13, 35, 26, 0.32)';
      ctx.shadowBlur = isSelected ? 8 : 5;
      ctx.shadowOffsetY = 2;

      ctx.beginPath();
      ctx.arc(sx, sy, isSelected ? 10.5 : 8.5, 0, 2 * Math.PI);
      ctx.fillStyle = color;
      ctx.fill();

      ctx.shadowColor = 'transparent';
      ctx.lineWidth = 2.8;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(sx, sy, isSelected ? 3.5 : 2.6, 0, 2 * Math.PI);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();
    }

    function markers() {
      drawGeofences();
      drawAccuracy();
      let selectedPin = null;
      for (const p of pins) {
        const isSel = Boolean((selectedId && p.id === selectedId) || p.selected);
        if (isSel) selectedPin = p;
        else drawPin(p, false);
      }
      if (selectedPin) drawPin(selectedPin, true);

      if (select) {
        ctx.save();
        ctx.strokeStyle = '#14442f';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(width / 2 - 9, height / 2);
        ctx.lineTo(width / 2 + 9, height / 2);
        ctx.moveTo(width / 2, height / 2 - 9);
        ctx.lineTo(width / 2, height / 2 + 9);
        ctx.stroke();
        ctx.restore();
      }
    }

    message.textContent = '';
    for (let x = Math.floor(left / 256); x <= Math.floor((left + width) / 256); x++) {
      for (let y = Math.floor(top / 256); y <= Math.floor((top + height) / 256); y++) {
        const n = 2 ** zoom;
        if (y < 0 || y >= n) continue;
        const url = 'https://tile.openstreetmap.org/' + zoom + '/' + ((x % n + n) % n) + '/' + y + '.png';
        let img = cache.get(url);
        const fresh = !img;
        if (fresh) {
          img = new Image();
          cache.set(url, img);
          if (cache.size > 180) cache.delete(cache.keys().next().value);
        }
        const paint = () => {
          if (epoch === generation) {
            ctx.drawImage(img, x * 256 - left, y * 256 - top, 256, 256);
            markers();
          }
        };
        if (img.complete && img.naturalWidth) paint();
        else {
          img.onload = paint;
          img.onerror = () => {
            if (cache.get(url) === img) cache.delete(url);
            if (epoch === generation) message.textContent = 'Ko‘cha xaritasi yuklanmadi. Yozma manzil yoki ma’lum koordinatani kiriting.';
          };
        }
        if (fresh) img.src = url;
      }
    }
    markers();
  }

  let drag;
  let wheelDelta = 0;
  let wheelTimer = 0;

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    wheelDelta += e.deltaY;
    if (Math.abs(wheelDelta) < 25) {
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => { wheelDelta = 0; }, 120);
      return;
    }
    const dir = wheelDelta < 0 ? 1 : -1;
    wheelDelta = 0;
    const rect = canvas.getBoundingClientRect();
    scale(dir, { x: e.clientX - rect.left, y: e.clientY - rect.top });
  }, { passive: false });

  canvas.addEventListener('dblclick', e => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    scale(1, { x: e.clientX - rect.left, y: e.clientY - rect.top });
  });

  canvas.onpointerdown = e => {
    drag = { x: e.clientX, y: e.clientY, c: project(center) };
    canvas.setPointerCapture(e.pointerId);
  };

  canvas.onpointermove = e => {
    if (!drag) return;
    center = inverse(drag.c[0] + drag.x - e.clientX, drag.c[1] + drag.y - e.clientY);
    draw();
  };

  canvas.onpointercancel = () => { drag = null; };

  canvas.onpointerup = e => {
    if (!drag) return;
    const click = Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5;
    drag = null;
    if (!click) return;
    const rect = canvas.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;
    const [cx, cy] = project(center);

    if (onPinClick && pins.length) {
      const left = cx - rect.width / 2;
      const top = cy - rect.height / 2;
      let hit = null;
      let bestDist = 18;
      for (const p of pins) {
        const [px, py] = project(p);
        const dist = Math.hypot(px - left - clickX, py - top - clickY);
        if (dist <= bestDist) {
          bestDist = dist;
          hit = p;
        }
      }
      if (hit) {
        onPinClick(hit);
        return;
      }
    }

    if (select) {
      choose(inverse(cx + clickX - rect.width / 2, cy + clickY - rect.height / 2));
    }
  };

  canvas.onkeydown = e => {
    const move = {
      ArrowLeft: [-64, 0],
      ArrowRight: [64, 0],
      ArrowUp: [0, -64],
      ArrowDown: [0, 64],
    }[e.key];
    if (move) {
      e.preventDefault();
      const [x, y] = project(center);
      center = inverse(x + move[0], y + move[1]);
      draw();
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      scale(1);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      scale(-1);
    } else if (e.key === 'Enter' && select) {
      e.preventDefault();
      choose(center);
    }
  };

  new ResizeObserver(draw).observe(host);

  return {
    setGeofences(polys = []) {
      geofencePolygons = polys;
      draw();
    },
    setRegion(region) {
      if (!region?.center) return;
      center = { lat: region.center.lat, lng: region.center.lng };
      zoom = region.zoom || 13;
      draw();
    },
    setLabels({ pickCenter, resetCenter } = {}) {
      if (pickBtn && pickCenter) pickBtn.textContent = pickCenter;
      if (resetBtn && resetCenter) resetBtn.textContent = resetCenter;
    },
    show(points = [], focusOrOptions) {
      pins = points;
      if (focusOrOptions && typeof focusOrOptions === 'object') {
        if ('center' in focusOrOptions || 'selectedId' in focusOrOptions || 'accuracyPoint' in focusOrOptions) {
          if (focusOrOptions.center) center = { lat: focusOrOptions.center.lat, lng: focusOrOptions.center.lng };
          selectedId = focusOrOptions.selectedId ?? null;
          accuracyPoint = focusOrOptions.accuracyPoint ?? null;
        } else if (Number.isFinite(focusOrOptions.lat) && Number.isFinite(focusOrOptions.lng)) {
          center = { lat: focusOrOptions.lat, lng: focusOrOptions.lng };
          selectedId = focusOrOptions.id ?? null;
          accuracyPoint = Number.isFinite(focusOrOptions.accuracy) ? focusOrOptions : null;
        }
      } else {
        selectedId = null;
        accuracyPoint = null;
      }
      draw();
    },
  };
}
