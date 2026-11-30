# TozaPulse · Guliston

Guliston shahrida chiqindi muammolarini qabul qilish, operator tomonidan tasdiqlash, brigadalarga biriktirish va yo‘l marshrutini rejalashtirish uchun tashqi npm paketlarisiz Node.js ilovasi.

## Mahalliy ishga tushirish

Node.js 22.13 yoki yangiroq versiyasi kerak. Loyiha tashqi npm paketlarisiz (`node:http`, `node:sqlite`) ishlaydi.

```powershell
node --env-file-if-exists=.env.local server.mjs
```

Brauzerda `http://127.0.0.1:4177` manzilini oching. «Operator» bo‘limi uchun terminalda ko‘ringan parolni kiriting. Doimiy parol uchun ishga tushirishdan oldin `OPERATOR_PASSWORD` muhit o‘zgaruvchisini o‘rnating (kamida 12 belgi).

Avtomatik testlarni ishga tushirish:

```powershell
node --test
node browser-check.mjs
```

## Jamoa bilan sinov

1. «Aholi» bo‘limida JPG, PNG yoki WebP rasm va Gulistondagi manzilni kiriting. Brauzer ruxsati bilan GPS koordinatasini qo‘shish yoki xaritadan nuqta tanlash mumkin.
2. Shu rasm va manzilni qayta yuborsangiz, ochiq murojaatga qo‘shiladi (yangi izoh mavjud izohga biriktiriladi). Boshqa rakursdagi rasmlar avtomatik birlashtirilmaydi.
3. Operator hisobida rasmni oching, chiqindi turi va taxminiy ko‘lamni tanlang, «Tasdiqlash»ni bosing.
4. Tasdiqlangan topshiriqqa brigada nomini biriktiring va `/#brigada=<token>` shaxsiy havolasini ulashing. Brigada ushbu sahifada chiqindining dastlabki rasmini ko‘rib, tozalangandan keyingi dalil rasmini yuklaydi.
5. «Aholi» bo‘limida murojaat raqami bilan 3 bosqichli holatni tekshiring.

## Sozlamalar

- `TOZAPULSE_DB` — SQLite fayli manzili. Standart qiymat `data/tozapulse.sqlite`. Rasm va murojaatlar WAL rejimida shu faylda saqlanadi va server yopilganda `PRAGMA wal_checkpoint(TRUNCATE)` bajariladi.
- `OPERATOR_PASSWORD` — operator kirish paroli (kamida 12 belgi). Kirish urinishlari har bir IP manzil bo‘yicha daqiqasiga 15 ta xato urinish bilan cheklangan (`429` va `Retry-After`).
- `GEMINI_API_KEY` — Google Gemini kaliti. Uni mahalliy `.env.local` yoki hostingning maxfiy muhit o‘zgaruvchilarida saqlang. Gemini tahliliga yuboruvchi alohida rozilik beradi va server faqat rasmning o‘zini yuboradi.
- `GEMINI_MODEL` — standart qiymat `gemini-2.5-flash`.
- `HOST` va `PORT` — standart qiymatlar `127.0.0.1` va `4177`. Tarmoqqa chiqarishda HTTPS proksi, doimiy disk, `SECURE_COOKIES=1` va `OPERATOR_PASSWORD` talab qilinadi.

## Operator va pilot

Xaritada chiqindi nuqtasini bosing yoki klaviatura bilan markazni tanlang. Operator 100 metr va 24 soat ichidagi taxminiy takrorlarni rasmga qarab birlashtiradi. Tasdiqlangan topshiriqqa brigada nomini biriktiring. Yakunlash uchun dalil rasmini yuklang. Eski murojaat raqamlari birlashtirilgandan so‘ng ham ishlaydi.

Marshrut hisobida depo va brigada nomini kiriting. OSRM umumiy yo‘l xizmati mavjud bo‘lsa, bekatlar tartibi, masofa va vaqt hisoblanadi. Internet cheklansa yaqinlik bo‘yicha tartib ko‘rsatiladi. Pilot hisoboti eski va yangi qatnovning o‘lchangan kilometr va daqiqalarini qabul qiladi.

## Hosting uchun

`Dockerfile` Node.js 22 konteynerini (`node` foydalanuvchisi, `8080` port, `/healthz` tekshiruvi) ishga tushiradi. Hostingda HTTPS, bitta ilova nusxasi va `/data` papkasiga doimiy disk ulang. Disk konteynerdagi `1000` UID foydalanuvchisi uchun yoziladigan bo‘lsin. `OPERATOR_PASSWORD` va `GEMINI_API_KEY` qiymatlarini hostingning maxfiy sozlamalarida bering.

Mahalliy ma’lumotlarni ko‘chirish kerak bo‘lsa, server to‘xtagan paytda SQLite faylini ko‘chiring yoki backup yarating. Hosting diskiga o‘sha faylni yuklang va so‘ng yangi serverni ishga tushiring.

## Qabul sinovi

- GPS qurilma nuqtasini taklif qiladi. Chiqindi aynan shu nuqtada bo‘lsa, uni tasdiqlang. 50 metrdan katta xatolikda xarita yoki qo‘lda kiritilgan koordinatadan foydalaning.
- Operator panelidagi «Tashqi xizmatlarni tekshirish» tugmasi serverdan Gemini modeli va OSRM bilan aloqa holatini tekshiradi. Surat tahlili uchun rozilik berilgan sinov murojaatida alohida tahlil boshlang.
- Telefonda HTTPS manzilini oching va joylashuvga ruxsat bering. Murojaat, brigada havolasi va yopilish holatini boshqa qurilmadan ham tekshiring.
- OSRM aloqa bermasa, taxminiy bekatlar tartibi mavjud. Pilot hisobotiga faqat o‘lchangan yo‘l va vaqtni kiriting.
