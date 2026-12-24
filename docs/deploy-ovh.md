# النشر على خادم خاص (OVHcloud VPS) — فيزانو بلص

- القرار في 0005 §١٤٠. المالك يملك خادماً خاصاً على OVHcloud، فجُهِّز بديل لـRender (`docs/deploy-render.md` باقٍ كما هو).
- التعريف كاملاً في `deploy/ovh/` بخمس حاويات Docker Compose.

## ما يُنشأ

| الحاوية | ماذا تفعل |
|---|---|
| `caddy` | المنفذان 80 و443، وشهادة HTTPS تلقائية من Let's Encrypt لنطاقك |
| `web` | Next.js؛ يمرّر `/api/*` داخلياً إلى `api` (أصل واحد، بلا CORS) |
| `api` | Django + gunicorn، بلا منفذ خارجي. الهجرات و`apply_launch_flags` عند كل تشغيل |
| `worker` | النسخة الليلية 01:00 UTC (تُحفظ 14 يوماً، وتظهر في «النسخ» عند المشغّل)، و`grow_compute` 04:00 UTC (06:00 بالخرطوم) |
| `db` | PostgreSQL 16 |

**عزل المستأجرين**:
- التطبيق يتصل بدور `vezano`، وهو ليس مشرفاً ولا يتجاوز RLS (`init-db.sh`).
- المشرف `postgres` للنسخ الليلي وحده، إذ يرفض `pg_dump` الجداول المحمية بغيره.

## ⚠️ قبل أن تعتمده للمتاجر الحقيقية

- مراكز OVHcloud في أوروبا وأمريكا الشمالية وآسيا وأستراليا، لا في السودان.
- **الخادم الخاص لا يحلّ مسألة «لائحة الحوسبة السحابية لسنة 2025»** (0005 §١٣٩، `docs/research/sudan-legal.md` الأسئلة 1–3): البيانات تبقى خارج السودان.
- مزاياه على Render:
  - عنوان IP ثابت، يُضاف إلى القوائم المسموحة لمزوّدي البريد والرسائل.
  - كلفة ثابتة.
  - تحكّم كامل في النسخ.
- للعرض والتجربة التجريبية لا مانع.

## المتطلبات

- Ubuntu 24.04 أو Debian 12.
- **2 vCPU و4 GB ذاكرة على الأقل**: بناء Next يحتاج نحو 2–3 GB. بأقل من ذلك أضف ملف swap 4 GB.
- نطاق (أو نطاق فرعي) تملك تعديل سجلات DNS له.

## أول نشر — خطوات المالك على الخادم

1. **الدخول والجدار الناري** (بمفتاح SSH، لا كلمة مرور):
   ```bash
   sudo apt update && sudo apt -y upgrade
   sudo ufw allow OpenSSH && sudo ufw allow 80 && sudo ufw allow 443 && sudo ufw enable
   ```
2. **Docker**:
   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER   # ثم اخرج وادخل
   ```
3. **DNS**:
   - أضف سجل `A` لنطاقك يشير إلى عنوان الخادم.
   - تأكد قبل الخطوة 6 أن النطاق يحلّ إلى الخادم، وإلا تعذّرت الشهادة.
4. **المستودع**: خاص، فاستعمل مفتاح نشر للقراءة فقط من GitHub (Settings ← Deploy keys).
   ```bash
   git clone git@github.com:Stingcompiler/vezano-plus.git && cd vezano-plus/deploy/ovh
   cp .env.example .env && chmod 600 .env
   ```
5. **الأسرار** في `.env` (لا تُلتزم ولا تُرسل):
   - `DOMAIN` و`ACME_EMAIL`.
   - `POSTGRES_PASSWORD` و`APP_DB_PASSWORD`، من `openssl rand -base64 32` لكلٍّ منهما.
   - `DJANGO_SECRET_KEY`، من `openssl rand -base64 48`.
   - قنوات التحقق حين تتوفر. الغائب يعطّل قناته وحدها، ويبقى التحقق اليدوي.
6. **التشغيل** — على خادم فارغ بوكيل Caddy داخل Compose:
   ```bash
   docker compose --profile caddy up -d --build
   docker compose logs -f api   # انتظر «Listening at: http://0.0.0.0:8000»
   ```
   على خادم فيه وكيل عكسي أصلاً (كخادم المالك الذي يخدم `vezano.app`): شغّل بلا الملف الشخصي `caddy`، فتُنشر الواجهة على `127.0.0.1:3100` وحدها، وأضف إلى Caddy النظام كتلة مستقلة:
   ```
   plus.vezano.app {
   	encode zstd gzip
   	reverse_proxy 127.0.0.1:3100
   }
   ```
   ثم `sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo systemctl reload caddy` (إعادة تحميل بلا انقطاع للمواقع الأخرى).
7. **مفاتيح الإشعارات** (مرة واحدة): يطبع الأمر ثلاثة أسطر، الصقها في `.env` ثم `docker compose up -d`.
   ```bash
   docker compose run --rm api uv run --no-sync python manage.py gen_vapid_keys
   ```
8. **أول مشغّل**:
   ```bash
   docker compose exec -e FIRST_ADMIN_PASSWORD='…12 حرفاً على الأقل…' api \
     uv run --no-sync python manage.py create_first_admin --email you@yourdomain --name "اسمك"
   ```
   - الأوامر `seed_*` و`showcase` **لا تُشغَّل في الإنتاج**.
   - للعرض على خادم منفصل، شغّلها على قاعدة غير الإنتاج فقط.
9. **تحقق**:
   - `https://نطاقك/` يفتح الواجهة.
   - `/status` أخضر.
   - `/platform/login` يدخل، ثم يطلب تغيير كلمة المرور إن كانت مؤقتة (§١٣٨).
   - «الأعلام»: `market_m3` مرفوع و`market_m4` منخفض.

## التحديث

```bash
cd vezano-plus && git pull && cd deploy/ovh && docker compose up -d --build
```

`api` يطبّق الهجرات وأعلام الإطلاق الغائبة عند إقلاعه.

### التراجع عن إصدار (مراجعة 2026-11-10)

الصورة ترجع، والهجرات لا ترجع وحدها: `api` يطبّق الهجرات الجديدة عند إقلاعه ولا يعكسها عند العودة إلى صورة أقدم.

1. **قبل أي تحديث فيه هجرات** خذ نسخة: `docker compose exec worker /app/deploy/backup.sh`. النشر التلقائي (`auto-deploy.sh`) يأخذها بنفسه قبل التشغيل ويتوقف إن فشلت (مراجعة 2026-12-23 م٥)؛ تظهر في «النسخ» بملاحظة «قبل نشر <الإيداع>».
2. **إصدار بلا هجرات، أو بهجرات إضافية فقط** (جدول أو عمود جديد يقبل الفراغ، فهرس، تعبئة بيانات): ارجع بالصورة وحدها — الكود الأقدم يتجاهل ما لا يعرفه.
   ```bash
   cd vezano-plus && git checkout <الإيداع السابق> && cd deploy/ovh && docker compose up -d --build
   ```
3. **إصدار بهجرة تحذف أو تعيد تسمية أو تشدّد قيداً:** الكود الأقدم لا يعمل على المخطط الجديد. إمّا عكس الهجرة قبل الرجوع بالصورة (`docker compose exec api uv run --no-sync python manage.py migrate <التطبيق> <رقم الهجرة السابقة>` — يفقد ما كُتب في الأعمدة الجديدة)، وإمّا استعادة النسخة المأخوذة في الخطوة ١ (يفقد ما سُجّل بعدها).
4. بعد الرجوع: `docker compose exec api uv run --no-sync python manage.py showmigrations | grep "\[ \]"` يجب ألا يعرض شيئاً لا يعرفه الكود الجاري.

## النشر التلقائي بعد الدمج (0005 §١٥٣)

كل دمج في `main` يُنشر وحده **بعد نجاح CI عليه**، عبر `.github/workflows/deploy.yml`:

> «CI» هنا مسار `ci.yml` وحده (الخلفية، الحزم، الجوال، الويب، الحاسوب على المتصفح، بوابة القبول). ترجمة غلاف Tauri على macOS وWindows في `desktop-shell.yml` ولا توقف النشر: كانت جزءاً من `ci.yml`، فغياب جهاز macOS عند GitHub أبقى إصلاحات مدموجة خارج الموقع (مراجعة 2026-12-24 ج٣). إن ظهر النشر «متخطّى» بعد دمج، فمسار `CI` على ذلك الالتزام لم ينجح — أعد تشغيله من صفحة Actions.

1. GitHub Actions يتصل بالخادم بمفتاح `VPS_DEPLOY_KEY`.
2. هذا المفتاح مقيَّد في `authorized_keys` بأمر واحد: `deploy/ovh/auto-deploy.sh`. لا صدفة له، ولا نقل ملفات، ولا وصول إلى Vezano ERP على الخادم نفسه.
3. السكربت يقبل التزاماً من `main` وحده، ثم:
   - ينسخ الشجرة إلى `/srv/apps/vezano-plus` (بلا `.env`)؛
   - يبني ويشغّل؛
   - يفحص `/` و`/api/health`.
4. إن فشل الفحص أعاد الصور السابقة، وفشل سير العمل فيصل بريد GitHub.

**ترحيلات قاعدة البيانات لا تُعكس تلقائياً.** إن رجع النشر بعد ترحيل، فراجع السجل `~/vezano-plus-deploy.log` قبل إعادة المحاولة.

**التجهيز — مرة واحدة:**
```bash
# 1) على الخادم (بعد أن يصله هذا الكود بنشر يدوي أخير):
ssh ubuntu@51.161.178.11 'bash /srv/apps/vezano-plus/deploy/ovh/setup-auto-deploy.sh'
# 2) من جهازك: المفتاح الخاص إلى أسرار GitHub دون أن يُعرض، ويُحذف من الخادم في الخطوة نفسها.
#    الشرط [ -n ] يمنع حفظ سرّ فارغ إن لم يوجد الملف.
k=$(ssh ubuntu@51.161.178.11 'cat ~/.ssh/vezano_plus_actions && rm ~/.ssh/vezano_plus_actions') && [ -n "$k" ] && printf '%s\n' "$k" | gh secret set VPS_DEPLOY_KEY -R Stingcompiler/vezano-plus
# 3) تجربة: نشر آخر main الآن
gh workflow run deploy.yml -R Stingcompiler/vezano-plus
```

**مفتاح جديد** (ضاع أو تسرّب أو حُفظ فارغاً): `bash …/setup-auto-deploy.sh --rotate` على الخادم، ثم الخطوة 2. هذا يُبطل المفتاح القديم.

بلا السرّ يتخطّى سير العمل بإشعار، ولا يفشل. ولإيقاف النشر التلقائي: احذف السرّ، أو احذف سطر المفتاح من `~/.ssh/authorized_keys`. والنشر اليدوي (القسم السابق) يبقى صالحاً.

## النسخ والاستعادة

- **النسخ الليلي** (01:00 UTC، ونسخة ثانية 13:00 UTC — مراجعة 2026-12-23 م٢٠):
  - في الحجم `backups` داخل `worker`.
  - يُرفع كل ليلة مشفّراً خارج الخادم حين يُضبط التخزين (القسم التالي). قبل ذلك تقول شاشة «النسخ»: «النسخ على هذا الخادم وحده».
- **تجربة استعادة** على قاعدة مؤقتة (ACC-75 — وجود النسخة ليس صلاحيتها):
  ```bash
  docker compose exec db createdb -U postgres restore_test
  docker compose cp worker:/backups/<الملف>.dump /tmp/x.dump && docker compose cp /tmp/x.dump db:/tmp/x.dump
  docker compose exec db pg_restore -U postgres -d restore_test --no-owner /tmp/x.dump
  ```

## النسخ خارج الخادم (0005 §١٥١)

بعد كل نسخة ليلية صالحة:
1. تُشفَّر على الخادم بعبارة سرّ لا يعرفها مزوّد التخزين.
2. تُرفع إلى تخزين كائنات متوافق مع S3، ويُتحقَّق من حجمها هناك.
3. يُحتفظ في التخزين بآخر 90 نسخة عادية (نحو شهر) و12 أسبوعية.

الحالة تظهر في عمود «خارج الخادم» بشاشة «النسخ». وإن لم تُرفع آخر نسخة خلال ساعتين، يرسل الفحص الذاتي بريداً.

**الضبط — مرة واحدة، على Cloudflare R2** (اختيار المالك؛ 0005 §١٥٢):

R2 متوافق مع S3، فيعمل بالكود نفسه. ولا رسوم على تنزيل البيانات منه، وهذا يهمّ يوم الاستعادة. ويصلح أي مزوّد متوافق آخر بتغيير القيم وحدها.

1. **فعّل R2** من لوحة Cloudflare ← R2 Object Storage. قد تطلب Cloudflare وسيلة دفع حتى ضمن الحصة المجانية.
2. **أنشئ حاوية** (Create bucket) باسم مثل `vezano-plus-backups`:
   - الموقع: Automatic، فتختار Cloudflare مركزاً قريباً.
   - الحاوية تبقى خاصة: لا Public access ولا r2.dev.
3. **أنشئ مفتاح API**: R2 ← Manage R2 API Tokens ← Create API token.
   - الصلاحية **Object Read & Write**، **محصورة في هذه الحاوية وحدها**.
   - انسخ فوراً **Access Key ID** و**Secret Access Key** (يظهر السرّي مرة واحدة)، و**Endpoint** الحساب بصيغة `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.
   - المنطقة لـR2 هي `auto`.
4. **ولّد عبارة سرّ التشفير** في مدير كلماتك: 20 حرفاً فأكثر، بلا علامة `'`. **احفظها هناك.** بدونها لا تُفكّ أي نسخة، ولا يمكن استرجاعها.
5. **اكتب القيم على الخادم** بالسكربت. يسأل عن كل قيمة، ويخفي السرّية منها، ويحفظ نسخة من `.env` قبل التعديل:
   ```bash
   cd /srv/apps/vezano-plus/deploy/ovh && sudo bash set-offsite.sh
   sudo docker compose up -d worker
   sudo docker compose exec worker /app/deploy/backup.sh   # نسخة ورفع الآن للتجربة
   ```
   آخر سطر يجب أن يكون `offsite: ok vezano-plus/…`. وشاشة «النسخ» تعرض «خارج الخادم».

**الاستعادة من التخزين الخارجي** (والخادم الأصلي ضائع):

1. انشر خادماً جديداً بالخطوات أعلاه، بنفس قيم `STING_OFFSITE_*` و`STING_BACKUP_PASSPHRASE`.
2. اسرد النسخ، ثم نزّل واحدة وفكّها:
   ```bash
   sudo docker compose exec worker uv run --no-sync python manage.py offsite_restore --list
   sudo docker compose exec worker uv run --no-sync python manage.py offsite_restore \
     --key vezano-plus/nightly/vezano-<الطابع>.dump.vzb --out /backups/restore.dump
   ```
3. استعدها بـ`pg_restore` كما في «تجربة استعادة» أعلاه، على قاعدة مؤقتة أولاً.

## السجلات والأعطال

- `docker compose ps` حالة الحاويات.
- `docker compose logs -f --tail=200 api worker web caddy` السجلات. سطور الخادم بوقت ومستوى واسم المسجِّل، وأخطاء الطلبات (500) بأثرها كاملاً؛ `STING_LOG_LEVEL` في `.env` يغيّر المستوى (الافتراضي `INFO`). لا تتبّع أخطاء خارجي (Sentry أو مثله) — يحتاج قرار مزوّد.
- **البريد عبر Brevo**: أضف عنوان الخادم الثابت في Security ← Authorised IPs، ثم اختبر:
  ```bash
  docker compose exec api uv run --no-sync python manage.py send_test_email --to plus@vezano.app
  ```
- **حدّ طلبات «اطلب الجولة»** (20 في الساعة لكل زائر) يقرأ الزائر الحقيقي خلف Caddy وNext (`STING_PROXY_HOPS=2`)، لا عنوان الحاوية.

## المراقبة والتنبيه (0005 §١٤٨)

- **خارجية**: `.github/workflows/uptime.yml` يفحص من خارج الخادم — **مجدول كل 5 دقائق، لكنه يعمل فعلياً كل 3 إلى 10 ساعات** (GitHub يؤجّل الجداول القصيرة؛ قيس في مراجعة 2026-11-10). يفحص: الواجهة البرمجية والصفحة الرئيسية وحالة الخدمة، بثلاث محاولات.
  - الفشل يُرسل عنه GitHub بريداً لصاحب المستودع (Settings ← Notifications ← Actions ← «Send notifications for failed workflows only»).
  - يكشف توقّف الخادم كاملاً.
  - **للكشف خلال دقائق** (قرار المالك — يحتاج حساباً): خدمة مراقبة خارجية (UptimeRobot أو Better Stack أو healthchecks.io) تفحص `https://plus.vezano.app/api/health` كل دقيقة إلى 5 دقائق وتنبّه بالبريد أو الهاتف. العنوان يفحص القاعدة ويردّ `{"ok": true}`؛ لا يلزمه تغيير في الخادم.
- **داخلية**: `worker` يشغّل `manage.py ops_selfcheck` كل ساعة:
  - آخر نسخة ليلية صالحة خلال 26 ساعة.
  - رفعها خارج الخادم خلال ساعتين، حين يُضبط التخزين (§١٥١).
  - القرص أقل من 85٪.
  - عند مشكلة: بريد واحد في اليوم لكل نوع إلى `STING_ALERT_EMAIL` في `.env`.

