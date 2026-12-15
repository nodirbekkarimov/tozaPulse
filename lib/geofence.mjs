export function meters(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lng - a.lng) * rad / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function pointInPolygon(point, polygon) {
  if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng) || !Array.isArray(polygon) || polygon.length < 3) {
    return false;
  }
  const x = point.lng;
  const y = point.lat;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lng;
    const yi = polygon[i].lat;
    const xj = polygon[j].lng;
    const yj = polygon[j].lat;
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export const REGIONS = {
  guliston: {
    id: 'guliston',
    level: 'city',
    parent: 'sirdaryo',
    active: true,
    center: { lat: 40.4897, lng: 68.7842 },
    zoom: 14,
    labels: {
      uz: 'Guliston shahri',
      ru: 'Город Гулистан',
      en: 'Guliston City',
    },
    polygon: [
      { lat: 40.440, lng: 68.720 },
      { lat: 40.440, lng: 68.840 },
      { lat: 40.540, lng: 68.840 },
      { lat: 40.540, lng: 68.720 },
    ],
  },
  sirdaryo: {
    id: 'sirdaryo',
    level: 'region',
    parent: 'uzbekistan',
    active: true,
    center: { lat: 40.50, lng: 68.78 },
    zoom: 10,
    labels: {
      uz: 'Sirdaryo viloyati (Mezo-hudud)',
      ru: 'Сырдарьинская область (Мезо-зона)',
      en: 'Sirdaryo Region (Meso-zone)',
    },
    polygon: [
      { lat: 40.000, lng: 68.000 },
      { lat: 40.000, lng: 69.250 },
      { lat: 41.050, lng: 69.250 },
      { lat: 41.050, lng: 68.000 },
    ],
  },
  uzbekistan: {
    id: 'uzbekistan',
    level: 'republic',
    parent: null,
    active: true,
    center: { lat: 41.30, lng: 64.58 },
    zoom: 6,
    labels: {
      uz: 'O‘zbekiston Respublikasi (Makro-tarmoq)',
      ru: 'Республика Узбекистан (Макро-сеть)',
      en: 'Republic of Uzbekistan (Macro-network)',
    },
    polygon: [
      { lat: 37.150, lng: 55.950 },
      { lat: 37.150, lng: 73.180 },
      { lat: 45.600, lng: 73.180 },
      { lat: 45.600, lng: 55.950 },
    ],
  },
  tashkent_city: {
    id: 'tashkent_city',
    level: 'city',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 41.2995, lng: 69.2401 },
    zoom: 12,
    labels: { uz: 'Toshkent shahri', ru: 'Ташкент', en: 'Tashkent City' },
    polygon: [
      { lat: 41.18, lng: 69.10 },
      { lat: 41.18, lng: 69.42 },
      { lat: 41.40, lng: 69.42 },
      { lat: 41.40, lng: 69.10 },
    ],
  },
  samarkand: {
    id: 'samarkand',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 39.6542, lng: 66.9597 },
    zoom: 11,
    labels: { uz: 'Samarqand viloyati', ru: 'Самаркандская область', en: 'Samarkand Region' },
    polygon: [
      { lat: 39.20, lng: 65.80 },
      { lat: 39.20, lng: 67.60 },
      { lat: 40.30, lng: 67.60 },
      { lat: 40.30, lng: 65.80 },
    ],
  },
  fergana: {
    id: 'fergana',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 40.3842, lng: 71.7843 },
    zoom: 11,
    labels: { uz: 'Farg‘ona viloyati', ru: 'Ферганская область', en: 'Fergana Region' },
    polygon: [
      { lat: 39.90, lng: 70.60 },
      { lat: 39.90, lng: 72.30 },
      { lat: 40.70, lng: 72.30 },
      { lat: 40.70, lng: 70.60 },
    ],
  },
  andijan: {
    id: 'andijan',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 40.7821, lng: 72.3442 },
    zoom: 11,
    labels: { uz: 'Andijon viloyati', ru: 'Андижанская область', en: 'Andijan Region' },
    polygon: [],
  },
  namangan: {
    id: 'namangan',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 41.0011, lng: 71.6726 },
    zoom: 11,
    labels: { uz: 'Namangan viloyati', ru: 'Наманганская область', en: 'Namangan Region' },
    polygon: [],
  },
  bukhara: {
    id: 'bukhara',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 39.7681, lng: 64.4556 },
    zoom: 10,
    labels: { uz: 'Buxoro viloyati', ru: 'Бухарская область', en: 'Bukhara Region' },
    polygon: [],
  },
  jizzakh: {
    id: 'jizzakh',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 40.1158, lng: 67.8422 },
    zoom: 10,
    labels: { uz: 'Jizzax viloyati', ru: 'Джизакская область', en: 'Jizzakh Region' },
    polygon: [],
  },
  navoi: {
    id: 'navoi',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 40.0844, lng: 65.3792 },
    zoom: 10,
    labels: { uz: 'Navoiy viloyati', ru: 'Навоийская область', en: 'Navoi Region' },
    polygon: [],
  },
  kashkadarya: {
    id: 'kashkadarya',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 38.8606, lng: 65.7891 },
    zoom: 10,
    labels: { uz: 'Qashqadaryo viloyati', ru: 'Кашкадарьинская область', en: 'Kashkadarya Region' },
    polygon: [],
  },
  surkhandarya: {
    id: 'surkhandarya',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 37.9409, lng: 67.5709 },
    zoom: 10,
    labels: { uz: 'Surxondaryo viloyati', ru: 'Сурхандарьинская область', en: 'Surkhandarya Region' },
    polygon: [],
  },
  khorezm: {
    id: 'khorezm',
    level: 'region',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 41.55, lng: 60.6333 },
    zoom: 10,
    labels: { uz: 'Xorazm viloyati', ru: 'Хорезмская область', en: 'Khorezm Region' },
    polygon: [],
  },
  karakalpakstan: {
    id: 'karakalpakstan',
    level: 'republic',
    parent: 'uzbekistan',
    active: false,
    center: { lat: 42.4619, lng: 59.6166 },
    zoom: 8,
    labels: { uz: 'Qoraqalpog‘iston Respublikasi', ru: 'Республика Каракалпакстан', en: 'Republic of Karakalpakstan' },
    polygon: [],
  },
};

export function evaluateGeofence(point, serviceScope = 'region') {
  if (!point || point.lat === null || point.lng === null || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) {
    return {
      allowed: false,
      code: 'location_required',
      regionId: null,
      regionLevel: null,
      geofenceStatus: 'unlocated',
      distanceToCenterM: null,
    };
  }

  const inCity = pointInPolygon(point, REGIONS.guliston.polygon);
  const inRegion = inCity || pointInPolygon(point, REGIONS.sirdaryo.polygon);
  const inRepublic = inRegion || pointInPolygon(point, REGIONS.uzbekistan.polygon);

  let regionId = 'outside';
  let regionLevel = null;
  let geofenceStatus = 'outside';

  if (inCity) {
    regionId = 'guliston';
    regionLevel = 'city';
    geofenceStatus = 'in_city';
  } else if (inRegion) {
    regionId = 'sirdaryo';
    regionLevel = 'region';
    geofenceStatus = 'in_region';
  } else if (inRepublic) {
    regionId = 'uzbekistan';
    regionLevel = 'republic';
    geofenceStatus = 'in_republic';
  }

  let allowed = false;
  if (serviceScope === 'city') {
    allowed = inCity;
  } else if (serviceScope === 'region') {
    allowed = inRegion;
  } else {
    allowed = inRepublic;
  }

  const distanceToCenterM = Math.round(meters(point, REGIONS.guliston.center));

  return {
    allowed,
    code: allowed ? 'ok' : (inRepublic ? 'outside_pilot_zone' : 'outside_country'),
    regionId,
    regionLevel,
    geofenceStatus,
    distanceToCenterM,
  };
}

export function verifyProofGeofence(reportPoint, proofPoint, maxMeters = 150) {
  if (!reportPoint || reportPoint.lat === null || reportPoint.lng === null) {
    return { ok: true, distanceM: null, maxMeters, skipped: true };
  }
  if (!proofPoint || !Number.isFinite(proofPoint.lat) || !Number.isFinite(proofPoint.lng)) {
    return { ok: false, distanceM: null, maxMeters, reason: 'proof_location_required' };
  }
  const distanceM = Math.round(meters(reportPoint, proofPoint));
  return { ok: distanceM <= maxMeters, distanceM, maxMeters };
}

function readRational(buf, offset, le) {
  if (offset + 8 > buf.length) return 0;
  const num = le ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
  const den = le ? buf.readUInt32LE(offset + 4) : buf.readUInt32BE(offset + 4);
  return den ? num / den : 0;
}

function dmsToDecimal(buf, offset, le, ref) {
  const deg = readRational(buf, offset, le);
  const min = readRational(buf, offset + 8, le);
  const sec = readRational(buf, offset + 16, le);
  let val = deg + min / 60 + sec / 3600;
  if (ref === 'S' || ref === 'W') val = -val;
  return Number.isFinite(val) ? Math.round(val * 1e6) / 1e6 : null;
}

export function extractJpegExifGps(buffer) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 16 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
      return null;
    }
    let pos = 2;
    while (pos + 4 < buffer.length) {
      if (buffer[pos] !== 0xff) break;
      const marker = buffer[pos + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const len = buffer.readUInt16BE(pos + 2);
      if (len < 2 || pos + 2 + len > buffer.length) break;
      if (marker === 0xe1 && buffer.toString('ascii', pos + 4, pos + 10) === 'Exif\0\0') {
        const tiff = buffer.subarray(pos + 10, pos + 2 + len);
        if (tiff.length < 8) return null;
        const byteOrder = tiff.toString('ascii', 0, 2);
        const le = byteOrder === 'II';
        if (!le && byteOrder !== 'MM') return null;
        const u16 = off => (le ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off));
        const u32 = off => (le ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off));
        const ifd0Offset = u32(4);
        if (ifd0Offset + 2 > tiff.length) return null;
        const count0 = u16(ifd0Offset);
        let gpsIfdOffset = null;
        for (let i = 0; i < count0; i++) {
          const entry = ifd0Offset + 2 + i * 12;
          if (entry + 12 > tiff.length) break;
          if (u16(entry) === 0x8825) {
            gpsIfdOffset = u32(entry + 8);
            break;
          }
        }
        if (gpsIfdOffset === null || gpsIfdOffset + 2 > tiff.length) return null;
        const gpsCount = u16(gpsIfdOffset);
        let latRef = 'N', lngRef = 'E', latOff = null, lngOff = null;
        for (let i = 0; i < gpsCount; i++) {
          const entry = gpsIfdOffset + 2 + i * 12;
          if (entry + 12 > tiff.length) break;
          const tag = u16(entry);
          if (tag === 1) latRef = String.fromCharCode(tiff[entry + 8]);
          else if (tag === 2) latOff = u32(entry + 8);
          else if (tag === 3) lngRef = String.fromCharCode(tiff[entry + 8]);
          else if (tag === 4) lngOff = u32(entry + 8);
        }
        if (latOff === null || lngOff === null) return null;
        const lat = dmsToDecimal(tiff, latOff, le, latRef);
        const lng = dmsToDecimal(tiff, lngOff, le, lngRef);
        if (lat !== null && lng !== null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
          return { lat, lng };
        }
        return null;
      }
      pos += 2 + len;
    }
  } catch {}
  return null;
}

export function publicRegions(scope = 'city') {
  const list = scope === 'city'
    ? [REGIONS.guliston]
    : scope === 'region'
      ? [REGIONS.guliston, REGIONS.sirdaryo]
      : Object.values(REGIONS);
  return list.map(({ id, level, parent, active, center, zoom, labels, polygon }) => ({
    id,
    level,
    parent,
    active,
    center,
    zoom,
    labels,
    polygon,
  }));
}
