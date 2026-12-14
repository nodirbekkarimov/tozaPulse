import { getLang, onLangChange, t } from './i18n.js';

// Step-by-step onboarding for each role. Targets are optional CSS selectors that get highlighted.
const GUIDES = {
  resident: [
    { target: '.resident-hero', uz: ['TozaPulse nima?', 'Shahar muammolarini (chiqindi, buzilgan yo‘l chetlari, ishlamaydigan ko‘cha chiroqlari, ariq, yashil hudud) rasm va joylashuv bilan xabar qilasiz. Murojaat ko‘rib chiqiladi, brigada yuboriladi va natija sizga ko‘rinadi.'], ru: ['Что такое TozaPulse?', 'Вы сообщаете о городских проблемах (отходы, повреждённые обочины, неработающие фонари, арыки, зелёные зоны) с фото и местом. Обращение проверяют, отправляют бригаду, а результат виден вам.'], en: ['What is TozaPulse?', 'Report city problems (waste, damaged road edges, broken streetlamps, drainage, green spaces) with a photo and location. Reports are reviewed, a crew is dispatched, and you can follow the result.'] },
    { target: '#citizen-auth-panel', uz: ['1-qadam. Telefon orqali tasdiqlang', 'Anonim murojaat qabul qilinmaydi — bu soxta xabarlarning oldini oladi. Faqat ism-familiya va +998 telefon raqami so‘raladi (pasport, JSHSHIR kerak emas). Telefoningizga SMS orqali 6 xonali kod keladi; uni kiriting. Keyingi safar telefon va parol bilan kirasiz.'], ru: ['Шаг 1. Подтвердите номер телефона', 'Анонимные обращения не принимаются — это защищает от фальшивых сообщений. Нужны только имя и номер +998 (паспорт и ПИНФЛ не нужны). На телефон придёт SMS с 6-значным кодом. В следующий раз входите по телефону и паролю.'], en: ['Step 1. Verify your phone', 'Anonymous reports are not accepted — this prevents fake submissions. Only your name and +998 number are required (no passport or ID number). A 6-digit code arrives by SMS. Next time just sign in with phone and password.'] },
    { target: '#resident-domain', uz: ['2-qadam. Muammo turini tanlang', 'Avval yo‘nalishni (chiqindi, yo‘l, chiroq, ariq, yashil hudud), so‘ng aniq turini tanlang. Ishonchingiz komil bo‘lmasa «Aniqlanmagan» qoldiring — AI va operator aniqlaydi.'], ru: ['Шаг 2. Выберите тип проблемы', 'Сначала направление (отходы, дороги, свет, арыки, зелень), затем точную категорию. Если не уверены — оставьте «Не определено», AI и оператор уточнят.'], en: ['Step 2. Choose the problem type', 'Pick the domain first (waste, road, lighting, drainage, green space), then the exact category. If unsure, keep “Unspecified” — AI and the operator will refine it.'] },
    { target: '#resident-map', uz: ['3-qadam. Joyni xaritada belgilang', 'Xaritani bosing yoki «GPS joylashuvni olish» tugmasidan foydalaning. Yashil chiziq — xizmat hududi: nuqta undan tashqarida bo‘lsa murojaat qabul qilinmaydi. Pastdagi «Yaqin murojaatlar» orqali shu joydagi mavjud murojaatga qo‘shilishingiz mumkin — takroriy murojaatlar ko‘paymaydi.'], ru: ['Шаг 3. Отметьте место на карте', 'Нажмите на карту или используйте «Получить GPS-точку». Зелёная линия — зона обслуживания: вне неё обращение не принимается. Блок «Обращения рядом» позволяет присоединиться к уже существующему обращению.'], en: ['Step 3. Mark the place on the map', 'Click the map or use “Get GPS location”. The green outline is the service area — points outside it are not accepted. “Nearby reports” lets you join an existing report instead of creating a duplicate.'] },
    { target: '#photo-drop', uz: ['4-qadam. Rasm yuklang va AI bilan tekshiring', 'Muammoning aniq rasmini yuklang (katta rasmlar avtomatik siqiladi). «AI bilan tekshirish» tugmasi rasm haqiqatan ham shahar muammosi ekanini, uning turi va og‘irlik darajasini yuborishdan oldin ko‘rsatadi.'], ru: ['Шаг 4. Загрузите фото и проверьте через AI', 'Загрузите чёткое фото проблемы (большие фото сжимаются автоматически). Кнопка проверки покажет до отправки, что на фото реальная городская проблема, её тип и уровень тяжести.'], en: ['Step 4. Upload a photo and check it with AI', 'Upload a clear photo (large photos are compressed automatically). The AI check shows before submitting whether the photo shows a real city issue, its type and severity.'] },
    { target: '#send', uz: ['5-qadam. Yuboring va raqamni saqlang', 'Yuborgach murojaat raqami (ID) beriladi — uni nusxalab qo‘ying. Shu raqam bilan o‘ng tomondagi «Murojaat holatini tekshirish» bo‘limida jarayonni kuzatasiz: Yangi → Tasdiqlangan → Dalil tekshiruvida → Bartaraf etilgan.'], ru: ['Шаг 5. Отправьте и сохраните номер', 'После отправки вы получите номер обращения — скопируйте его. По нему в блоке «Проверить статус» можно следить: Новое → Подтверждено → Проверка фото → Устранено.'], en: ['Step 5. Submit and keep the ID', 'After submitting you get a report ID — copy it. Use it in “Track report status” to follow progress: New → Verified → Proof Review → Resolved.'] },
    { target: '#cleanspot-tab', uz: ['Mukofotlar: CleanSpot', 'Tasdiqlangan murojaat uchun EcoBall beriladi (+10, jiddiy muammo +15, bartaraf etilsa +25). Ballar 4 darajaga ko‘tariladi va sertifikat, daraxt ekish, chegirma kabi mukofotlarga almashtiriladi.'], ru: ['Награды: CleanSpot', 'За подтверждённые обращения начисляются EcoBall (+10, серьёзная проблема +15, устранение +25). Баллы повышают уровень (всего 4) и обмениваются на награды.'], en: ['Rewards: CleanSpot', 'You earn EcoBall for verified reports (+10, serious issue +15, resolved +25). Points raise your level (4 in total) and can be exchanged for rewards.'] },
  ],
  cleanspot: [
    { target: '#cleanspot-profile', uz: ['Sizning darajangiz', 'Bu yerda EcoBall balansingiz, joriy daraja (1–4) va olingan nishonlar ko‘rinadi. Daraja jami to‘plangan ballarga bog‘liq, sarflash uni kamaytirmaydi.'], ru: ['Ваш уровень', 'Здесь баланс EcoBall, текущий уровень (1–4) и значки. Уровень зависит от всех заработанных баллов — трата баллов его не снижает.'], en: ['Your level', 'Your EcoBall balance, current level (1–4) and badges appear here. The level depends on lifetime points; spending does not lower it.'] },
    { target: '#cleanspot-profile', uz: ['Mukofotlarni almashtirish', '«Mukofotlar katalogi»dan darajangiz va balansingiz yetadigan mukofotni tanlang. Almashtirgach vaucher kodi beriladi va tarixda saqlanadi.'], ru: ['Обмен наград', 'В «Каталоге наград» выберите награду, доступную по уровню и балансу. После обмена вы получите код ваучера, он сохранится в истории.'], en: ['Redeeming rewards', 'Pick a reward in the catalog that your level and balance allow. You get a voucher code that stays in your history.'] },
    { target: '#cleanspot-leaderboard', uz: ['Reyting', 'Hudud faollari reytingi faqat ism va ballni ko‘rsatadi — telefon raqami hech qachon ochiq ko‘rinmaydi.'], ru: ['Рейтинг', 'Рейтинг активистов показывает только имя и баллы — номер телефона никогда не раскрывается.'], en: ['Leaderboard', 'The leaderboard shows only first name and points — phone numbers are never exposed.'] },
  ],
  opendata: [
    { target: '#opendata-kpis', uz: ['Shaffof ko‘rsatkichlar', 'Jami murojaatlar, bartaraf etish foizi va o‘rtacha yopish vaqti — hammaga ochiq statistik ma’lumot.'], ru: ['Прозрачные показатели', 'Всего обращений, доля устранённых и среднее время закрытия — открытая статистика для всех.'], en: ['Transparent metrics', 'Total reports, resolution rate and average closing time — open statistics for everyone.'] },
    { target: '#opendata-api-list', uz: ['Ochiq API', 'Open311 va GeoJSON formatidagi ma’lumotlarni dasturchilar, jurnalistlar va tadqiqotchilar foydalanishi mumkin. Shaxsiy ma’lumotlar yo‘q, koordinatalar taxminiy yaxlitlangan.'], ru: ['Открытое API', 'Данные в форматах Open311 и GeoJSON доступны разработчикам, журналистам и исследователям. Персональных данных нет, координаты округлены.'], en: ['Open API', 'Open311 and GeoJSON data for developers, journalists and researchers. No personal data; coordinates are rounded.'] },
  ],
  operator: [
    { target: '#stats', uz: ['Umumiy holat', 'Yuqoridagi kartochkalar murojaatlar sonini holat bo‘yicha ko‘rsatadi. Kartochkani bossangiz ro‘yxat shu holat bo‘yicha filtrlanadi. «Dalil tekshiruvida» — sizning qarorini kutayotgan ishlar.'], ru: ['Общая картина', 'Карточки показывают число обращений по статусам; клик фильтрует список. «Проверка фото» — работы, ждущие вашего решения.'], en: ['Overview', 'The cards count reports per status; click one to filter the list. “Proof Review” are jobs waiting for your decision.'] },
    { target: '#filter', uz: ['Saralash', 'Holat, yo‘nalish, og‘irlik darajasi va manzil bo‘yicha filtrlang. Ro‘yxat avtomatik ravishda eng jiddiy (kritik/yuqori ball) murojaatlarni boshiga chiqaradi.'], ru: ['Фильтры', 'Фильтруйте по статусу, направлению, тяжести и адресу. Самые серьёзные обращения (критичные/высокий балл) автоматически выше.'], en: ['Filters', 'Filter by status, domain, severity and address. The most serious (critical/high score) reports are automatically listed first.'] },
    { target: '#reports', uz: ['Murojaat kartochkasi', 'Rasm, joylashuv, fuqaro (tasdiqlangan), AI xulosasi (tur, yaroqlilik, ishonch, teglar) va 0–100 og‘irlik balli ko‘rinadi. AI «shubhali» desa, rasmni ochib qo‘lda tekshiring. Turi va ko‘lamini to‘g‘rilab «Tasdiqlash» ni bosing — fuqaroga EcoBall beriladi.'], ru: ['Карточка обращения', 'Видны фото, место, подтверждённый гражданин, вывод AI (тип, достоверность, уверенность, теги) и балл тяжести 0–100. Если AI отметил «сомнительно» — проверьте фото вручную. Поправьте тип и масштаб и нажмите «Подтвердить» — гражданин получит EcoBall.'], en: ['Report card', 'You see the photo, location, verified citizen, AI verdict (type, validity, confidence, tags) and a 0–100 severity score. If AI flags it as suspicious, inspect the photo manually. Adjust type and size, then press Approve — the citizen earns EcoBall.'] },
    { target: '#reports', uz: ['Brigadaga topshirish', 'Tasdiqlangan murojaatga brigada nomini yozing va «Biriktirish» ni bosing. Brigada uchun shaxsiy havola paydo bo‘ladi — uni «nusxalash» orqali brigadaga yuboring (har bir murojaat uchun alohida havola).'], ru: ['Передача бригаде', 'Для подтверждённого обращения введите название бригады и нажмите «Назначить». Появится личная ссылка — скопируйте и отправьте бригаде (у каждого обращения своя ссылка).'], en: ['Dispatch to a crew', 'For an approved report type the crew name and press Assign. A private link appears — copy it and send it to the crew (every report has its own link).'] },
    { target: '#reports', uz: ['Dalilni tekshirish (Proof of Work)', 'Brigada joyida (150 m ichida) «Keyin» rasmini va GPS ni yuborgach murojaat «Dalil tekshiruvida» bo‘ladi. «Oldin / Keyin» rasmlari, GPS masofasi va AI xulosasini ko‘rib «Tasdiqlash va yopish» ni bosing yoki sabab yozib brigadaga qaytaring.'], ru: ['Проверка доказательств (Proof of Work)', 'Когда бригада на месте (в пределах 150 м) отправит фото «После» и GPS, обращение перейдёт в «Проверка фото». Сравните «До / После», расстояние GPS и вывод AI, затем подтвердите или верните бригаде с причиной.'], en: ['Verify proof of work', 'Once the crew is on site (within 150 m) and submits the After photo and GPS, the report enters Proof Review. Compare Before/After, GPS distance and AI verdict, then approve or return it with a reason.'] },
    { target: '#coverage', uz: ['Hudud xaritasi', 'Pinlar holat bo‘yicha ranglanadi (yangi, tasdiqlangan, dalil tekshiruvida, bartaraf etilgan); kritik muammolar qizil halqa bilan ajralib turadi. Pinni bossangiz kartochka ochiladi.'], ru: ['Карта территории', 'Метки окрашены по статусу; критичные проблемы выделены красным кольцом. Клик по метке открывает карточку.'], en: ['Territory map', 'Pins are colored by status; critical issues get a red ring. Click a pin to jump to its card.'] },
    { target: '#export-csv', uz: ['Hisobot va marshrut', '«CSV yuklab olish» joriy filtr bo‘yicha hisobot beradi. «Marshrut va samaradorlik» bo‘limida brigada uchun yo‘l tartibi hisoblanadi (jiddiy murojaatlar ustuvor).'], ru: ['Отчёты и маршруты', '«Скачать CSV» выгружает отчёт по текущему фильтру. В разделе маршрутов строится порядок объезда для бригады (серьёзные обращения в приоритете).'], en: ['Reports and routes', 'Export CSV downloads the current filter. The routing section builds a visit order for a crew (serious reports first).'] },
  ],
  crew: [
    { target: 'main h1', uz: ['Topshiriqni o‘qing', 'Manzil, izoh va muammoning dastlabki rasmini ko‘ring. Agar operator oldingi dalilni qaytargan bo‘lsa, sabab qizil matnda yoziladi.'], ru: ['Прочитайте задание', 'Посмотрите адрес, комментарий и исходное фото проблемы. Если оператор вернул прошлое доказательство, причина указана красным.'], en: ['Read the task', 'Check the address, note and original photo. If the operator returned an earlier proof, the reason is shown in red.'] },
    { target: '.location-box', uz: ['GPS ni tasdiqlang', 'Ish joyiga yetgach «GPS ni tasdiqlash» ni bosing. Siz muammo nuqtasidan 150 m ichida bo‘lishingiz shart — masofa shu yerda ko‘rsatiladi.'], ru: ['Подтвердите GPS', 'Прибыв на место, нажмите кнопку GPS. Вы должны быть в пределах 150 м от точки — расстояние показано здесь.'], en: ['Confirm GPS', 'When you arrive press the GPS button. You must be within 150 m of the spot — the distance is shown here.'] },
    { target: 'main form', uz: ['Natija rasmini yuboring', 'Tozalangan/ta’mirlangan joyning rasmini yuklang (dastlabki rasmning o‘zi qabul qilinmaydi) va «Dalilni operatorga yuborish» ni bosing. Operator tasdiqlagach ish yopiladi.'], ru: ['Отправьте фото результата', 'Загрузите фото после уборки/ремонта (исходное фото не принимается) и отправьте оператору. После подтверждения работа закрывается.'], en: ['Submit the result photo', 'Upload a photo of the cleaned/repaired spot (the original photo is rejected) and send it to the operator. The job closes once approved.'] },
  ],
};

let card = null;
let state = null; // { role, index }
let highlighted = null;

const storageKey = role => 'tozapulse_guide_seen_' + role;

function clearHighlight() {
  highlighted?.classList.remove('guide-highlight');
  highlighted = null;
}

function build() {
  const el = document.createElement('div');
  el.id = 'guide-card';
  el.className = 'guide-card';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-live', 'polite');
  el.setAttribute('aria-labelledby', 'guide-title');
  el.innerHTML =
    '<div class="guide-head"><span id="guide-progress" class="guide-progress"></span>' +
    '<button type="button" id="guide-close" class="guide-close" aria-label="Close">×</button></div>' +
    '<h3 id="guide-title"></h3><p id="guide-text"></p>' +
    '<div class="guide-dots" id="guide-dots"></div>' +
    '<div class="guide-actions"><button type="button" id="guide-prev" class="secondary small-btn"></button>' +
    '<button type="button" id="guide-next" class="primary small-btn"></button></div>';
  document.body.append(el);
  el.querySelector('#guide-close').onclick = () => closeGuide(true);
  el.querySelector('#guide-prev').onclick = () => go(-1);
  el.querySelector('#guide-next').onclick = () => go(1);
  return el;
}

function render() {
  if (!state) return;
  const steps = GUIDES[state.role];
  const step = steps[state.index];
  const lang = getLang();
  const [title, text] = step[lang] ?? step.uz;
  card ??= build();
  card.querySelector('#guide-title').textContent = title;
  card.querySelector('#guide-text').textContent = text;
  card.querySelector('#guide-progress').textContent = t('guideStepOf', { n: state.index + 1, total: steps.length });
  card.querySelector('#guide-prev').textContent = t('guidePrev');
  card.querySelector('#guide-prev').hidden = state.index === 0;
  card.querySelector('#guide-next').textContent = state.index === steps.length - 1 ? t('guideDone') : t('guideNext');
  card.querySelector('#guide-close').setAttribute('aria-label', t('guideSkip'));
  card.querySelector('#guide-dots').replaceChildren(...steps.map((_, i) => {
    const dot = document.createElement('i');
    if (i === state.index) dot.className = 'is-current';
    return dot;
  }));
  card.hidden = false;

  clearHighlight();
  const target = step.target ? document.querySelector(step.target) : null;
  if (target && target.getClientRects().length) {
    target.classList.add('guide-highlight');
    highlighted = target;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function go(delta) {
  const steps = GUIDES[state.role];
  const next = state.index + delta;
  if (next >= steps.length) {
    closeGuide(true);
    return;
  }
  state.index = Math.max(0, next);
  render();
}

export function closeGuide(markSeen = false) {
  if (state && markSeen) {
    try { localStorage.setItem(storageKey(state.role), '1'); } catch {}
  }
  state = null;
  clearHighlight();
  if (card) card.hidden = true;
}

export function startGuide(role) {
  if (!GUIDES[role]) return;
  state = { role, index: 0 };
  render();
}

// Opens the guide once per role on a user's first visit.
export function autoStartGuide(role) {
  try {
    if (localStorage.getItem(storageKey(role))) return;
  } catch {}
  startGuide(role);
}

export function isGuideOpen() {
  return Boolean(state);
}

onLangChange(() => { if (state) render(); });
