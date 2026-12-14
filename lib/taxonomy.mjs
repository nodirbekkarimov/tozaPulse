export const DOMAINS = {
  waste: {
    id: 'waste',
    active: true,
    slaHours: 24,
    categories: ['unknown', 'household', 'construction', 'hazardous'],
    labels: {
      uz: 'Chiqindi monitoringi',
      ru: 'Мониторинг отходов',
      en: 'Waste Monitoring',
    },
    categoryLabels: {
      unknown: { uz: 'Aniqlanmagan', ru: 'Не определено', en: 'Unspecified' },
      household: { uz: 'Maishiy chiqindi', ru: 'Бытовые отходы', en: 'Household waste' },
      construction: { uz: 'Qurilish chiqindisi', ru: 'Строительный мусор', en: 'Construction waste' },
      hazardous: { uz: 'Xavfli chiqindi gumoni', ru: 'Опасные отходы', en: 'Suspected hazardous waste' },
    },
  },
  road_damage: {
    id: 'road_damage',
    active: true,
    slaHours: 24,
    categories: ['unknown', 'pothole', 'curb_damage', 'sidewalk_broken'],
    labels: {
      uz: 'Buzilgan yo‘l va chetlar',
      ru: 'Повреждения дорог и обочин',
      en: 'Road & Curb Damage',
    },
    categoryLabels: {
      unknown: { uz: 'Aniqlanmagan', ru: 'Не определено', en: 'Unspecified' },
      pothole: { uz: 'Yo‘l o‘ydim-chuquri', ru: 'Яма на дороге', en: 'Road pothole' },
      curb_damage: { uz: 'Buzilgan yo‘l cheti / bordyur', ru: 'Разрушенная обочина / бордюр', en: 'Broken road edge / curb' },
      sidewalk_broken: { uz: 'Buzilgan piyodalar yo‘lagi', ru: 'Повреждённый тротуар', en: 'Damaged sidewalk' },
    },
  },
  street_lighting: {
    id: 'street_lighting',
    active: true,
    slaHours: 12,
    categories: ['unknown', 'lamp_out', 'flickering_lamp', 'damaged_pole'],
    labels: {
      uz: 'Ko‘cha chiroqlari',
      ru: 'Уличное освещение',
      en: 'Street Lighting',
    },
    categoryLabels: {
      unknown: { uz: 'Aniqlanmagan', ru: 'Не определено', en: 'Unspecified' },
      lamp_out: { uz: 'Ishlamaydigan ko‘cha chirog‘i', ru: 'Неработающий фонарь', en: 'Non-working streetlamp' },
      flickering_lamp: { uz: 'Miltillayotgan chiroq', ru: 'Мигающий фонарь', en: 'Flickering streetlamp' },
      damaged_pole: { uz: 'Shikastlangan ustun / sim', ru: 'Повреждённая опора / провод', en: 'Damaged pole or wire' },
    },
  },
  drainage: {
    id: 'drainage',
    active: true,
    slaHours: 24,
    categories: ['unknown', 'clogged_aryk', 'standing_water'],
    labels: {
      uz: 'Ariq va drenaj',
      ru: 'Арыки и дренаж',
      en: 'Aryks & Drainage',
    },
    categoryLabels: {
      unknown: { uz: 'Aniqlanmagan', ru: 'Не определено', en: 'Unspecified' },
      clogged_aryk: { uz: 'Tiqilgan ariq / quvur', ru: 'Засорённый арык / труба', en: 'Clogged aryk or drain' },
      standing_water: { uz: 'To‘planib qolgan suv', ru: 'Скопление воды', en: 'Standing water' },
    },
  },
  green_space: {
    id: 'green_space',
    active: true,
    slaHours: 36,
    categories: ['unknown', 'fallen_tree', 'damaged_park'],
    labels: {
      uz: 'Yashil hududlar',
      ru: 'Зелёные зоны',
      en: 'Green Spaces',
    },
    categoryLabels: {
      unknown: { uz: 'Aniqlanmagan', ru: 'Не определено', en: 'Unspecified' },
      fallen_tree: { uz: 'Qulagan daraxt / shox', ru: 'Упавшее дерево / ветка', en: 'Fallen tree or branch' },
      damaged_park: { uz: 'Shikastlangan maydoncha / daraxt', ru: 'Повреждённый сквер / газон', en: 'Damaged park or greenery' },
    },
  },
};

export const DOMAIN_IDS = Object.keys(DOMAINS);
export const ALL_TYPES = [...new Set(DOMAIN_IDS.flatMap(id => DOMAINS[id].categories))];
export const SIZES = ['unknown', 'small', 'medium', 'large'];
export const STATUSES = ['new', 'reviewed', 'proof_submitted', 'resolved'];
export const SEVERITY_LEVELS = ['low', 'medium', 'high', 'critical'];

export function isValidDomain(domain) {
  return typeof domain === 'string' && Object.hasOwn(DOMAINS, domain);
}

export function isValidCategoryForDomain(domain, category) {
  if (!isValidDomain(domain)) return false;
  return DOMAINS[domain].categories.includes(category);
}

export function normalizeDomainAndType(domain, category) {
  const resolvedDomain = domain && isValidDomain(domain) ? domain : 'waste';
  const rawType = typeof category === 'string' ? category : 'unknown';
  if (isValidCategoryForDomain(resolvedDomain, rawType)) {
    return { domain: resolvedDomain, type: rawType };
  }
  // If caller passed a category without domain, try finding matching domain
  if (!domain) {
    for (const d of DOMAIN_IDS) {
      if (d !== 'waste' && DOMAINS[d].categories.includes(rawType)) {
        return { domain: d, type: rawType };
      }
    }
  }
  return { domain: resolvedDomain, type: null };
}

export function getOpen311Services(lang = 'uz') {
  const safeLang = ['uz', 'ru', 'en'].includes(lang) ? lang : 'uz';
  const services = [];
  for (const domain of Object.values(DOMAINS)) {
    for (const category of domain.categories) {
      if (category === 'unknown') continue;
      services.push({
        service_code: `${domain.id}:${category}`,
        domain: domain.id,
        category,
        service_name: domain.categoryLabels[category]?.[safeLang] ?? category,
        group: domain.labels[safeLang] ?? domain.id,
        sla_hours: category === 'hazardous' ? 4 : domain.slaHours,
        active: domain.active,
        metadata: false,
        type: 'realtime',
      });
    }
  }
  return services;
}

export function publicDomains() {
  return DOMAIN_IDS.map(id => {
    const d = DOMAINS[id];
    return {
      id: d.id,
      active: d.active,
      slaHours: d.slaHours,
      categories: d.categories,
      labels: d.labels,
      categoryLabels: d.categoryLabels,
    };
  });
}
