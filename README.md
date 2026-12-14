# TozaPulse 2.0

**TozaPulse** — Shahar darajasidan (Guliston shahri) viloyat (Sirdaryo) va respublika (O‘zbekiston) miqyosigacha kengayadigan, **Open311** standartidagi ochiq fuqarolik monitoringi va **CleanSpot** rag‘batlantirish platformasi.

## Asosiy imkoniyatlar

- **Mikro → Mezo → Makro kengayish va Geofencing (`lib/geofence.mjs`)**: Guliston shahri, Sirdaryo viloyati va O‘zbekiston Respublikasi chegaralari bo‘yicha poligon geofencing, koordinatalarni tekshirish va JPEG EXIF GPS aniqlash.
- **Ko‘p tarmoqli Open311 taksonomiyasi (`lib/taxonomy.mjs`)**: Chiqindi monitoringi bilan birga buzilgan yo‘l chetlari/bordyurlar (`road_damage`), ishlamaydigan ko‘cha chiroqlari (`street_lighting`), ariq/drenaj (`drainage`) va yashil hududlar (`green_space`).
- **Avtomatik AI tahlil — ResNet-50 + Gemini 3.5 Vision (`lib/ai.mjs`, `ml/resnet50_service.py`)**: Murojaat saqlanishi bilanoq orqa fonda avtomatik tahlil ishga tushadi (`autoAnalyze: true`), rasmni tasniflaydi, soxta/bo‘sh rasmlarni filtrlaydi (`ai_valid`) va 0–100 standartlashtirilgan **og‘irlik darajasi (`severity_score`: `low` / `medium` / `high` / `critical`)** ni hisoblaydi.
- **Haqiqiy SMS OTP identifikatsiyasi (`lib/auth.mjs`, `lib/sms.mjs`)**: Ortiqcha va noqonuniy savollarsiz (pasport/JSHSHIR so‘ralmaydi) minimal qonuniy identifikatsiya: ism-familiya, `+998` telefon va Eskiz.uz / Twilio / Webhook orqali SMS tasdiqlash (anti-spam cooldown va soatlik limitlar bilan).
- **Proof of Work (`operations.mjs`)**: Brigada tozalashdan keyingi rasm va 150 m geofence doirasidagi GPS koordinatasini yuklaydi (`proof_submitted`); operator "Oldin vs Keyin" rasmini va AI dalil tekshiruvini ko‘rib tasdiqlagandan keyingina murojaat `resolved` bo‘ladi.
- **CleanSpot 4 darajali rag‘batlantirish (`lib/cleanspot.mjs`)**:
  1. *Eko-Kuzatuvchi* (0–99 EcoBall)
  2. *Mahalla Himoyachisi* (100–299 EcoBall)
  3. *Shahar Qahramoni* (300–699 EcoBall)
  4. *CleanSpot Elchisi* (700+ EcoBall)
- **Interaktiv rollar bo‘yicha yo‘riqnomalar (`public/guide.js`)**: Aholi, CleanSpot, Ochiq ma’lumotlar, Operator va Brigada uchun bosqichma-bosqich 3 tilli vizual ko‘rsatmalar (`Yo‘riqnoma` tugmasi orqali istalgan vaqtda qayta ochiladi) hamda operator panelida tezkor qo‘llanma.
- **3 tilli interfeys va API (`public/i18n.js`, `lib/i18n-server.mjs`)**: O‘zbek (`uz`), Rus (`ru`) va Ingliz (`en`).
- **Standartlashgan Ochiq API**: `/api/open/v1/services`, `/api/open/v1/requests`, `/api/open/v1/requests.geojson`, `/api/open/v1/stats` (shaxsiy ma’lumotlarsiz va grid-yaxlitlangan koordinatalar bilan).

## Ishga tushirish

Talab: Node.js `>= 22.13` (asosiy server tashqi npm paketlarsiz ishlaydi).

```bash
TOZAPULSE_DEV_OTP=1 node server.mjs
```

### Muhit o‘zgaruvchilari (Environment Variables)

- `HOST` — tinglash manzili (standart `127.0.0.1`)
- `PORT` — port (standart `4177`, Docker/Fly.io da `8080`)
- `OPERATOR_PASSWORD` — operator kirish paroli (kamida 12 belgi)
- `GEMINI_API_KEY` — Google Gemini Vision API kaliti
- `GEMINI_MODEL` — standart `gemini-3.5-flash-lite`
- `RESNET50_ENDPOINT` — ixtiyoriy PyTorch ResNet-50 mikroservis manzili (masalan, `http://127.0.0.1:8000`)
- `HF_API_TOKEN` — ixtiyoriy Hugging Face `microsoft/resnet-50` Inference API tokeni
- `SMS_PROVIDER` — `eskiz`, `twilio` yoki `webhook` (ko‘rsatilmasa kalitlar bo‘yicha avtomatik aniqlanadi)
- `ESKIZ_EMAIL`, `ESKIZ_PASSWORD`, `ESKIZ_FROM` (standart `4546`) — Eskiz.uz SMS shlyuzi
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` / `TWILIO_MESSAGING_SERVICE_SID` — Twilio SMS shlyuzi
- `SMS_PROVIDER_URL` — umumiy JSON webhook SMS shlyuzi (`{ phone, code, message }`)
- `SMS_TEMPLATE` — SMS matni shabloni (standart `TozaPulse tasdiqlash kodi: {code}`)
- `TOZAPULSE_DEV_OTP` — faqat mahalliy ishlab chiqish va avtomatik testlar uchun (`1` bo‘lsa SMS shlyuzsiz OTP kodni API javobida qaytaradi; production da o‘chirilgan)
- `TOZAPULSE_SCOPE` — `city` (Guliston), `region` (Sirdaryo, standart), `republic` (O‘zbekiston)
- `TOZAPULSE_DB` — SQLite baza fayli yo‘li (standart `data/tozapulse.sqlite`)
- `SECURE_COOKIES=1` — HTTPS proksi ortida majburiy

### ResNet-50 Python mikroservisini ishga tushirish (ixtiyoriy)

```bash
cd ml
pip install -r requirements.txt
uvicorn resnet50_service:app --host 0.0.0.0 --port 8000
```

## Sinovlar (Tests)

```bash
node --test
node browser-check.mjs
```
