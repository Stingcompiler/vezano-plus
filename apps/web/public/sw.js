/* Service Worker — Sting (WEB-01/WEB-02؛ §١١.٦، §١٢.٥، §١٣.٢؛ ACC-76، 93، 95، 107)
 *
 * - يخزّن هيكل التطبيق والأصول الثابتة والخطوط (cache-first)، والتنقّل network-first مع الرجوع
 *   بلا اتصال إلى الصفحة المخزَّنة **لمسارها**. ما لا مستند له يُحوَّل إلى القفل بوجهته (جهاز له
 *   جلسة منشأة) أو إلى «/»: مستند مسار آخر تحت هذا العنوان يُبقي محتواه حتى بعد فتح القفل.
 * - حمولات التنقّل الداخلي (طلبات Next بترويسة `RSC`) تُخزَّن بمسارها وتُخدم حين لا يردّ الخادم: بدونها
 *   كان كل انتقال بين شاشتين بلا اتصال تحميلاً كاملاً يُضيع الجلسة التي في الذاكرة (مراجعة 2026-12-24 ج١).
 *   الشاشات الأساسية تُحمَّل مسبقاً مرة لكل بناء (`WARM_ROUTES`)، والمسار المتغيّر (`/pos/receipt/<id>`)
 *   يُخزَّن مرة واحدة لنمطه ويُخدم لأي معرّف.
 * - لا يخزّن ردود `/api/` أبداً (لا cache-all) ولا نطاق بوابة الزبون `/portal/` — شبكة فقط.
 * - التحديث الآمن: العامل الجديد لا يستبدل الحالي من تحت يد المستخدم؛ الصفحة تطلب `SKIP_WAITING`
 *   بعد إذنه وبعد التحقق من خلوّ الطابور من معلّق (ACC-93)، أو يُطبَّق عند إغلاق آخر تبويب.
 * - Web Push (WEB-02): الحمولة عناوين ثابتة بلا محتوى حساس (لا مبالغ ولا أسماء)؛ النقر يفتح
 *   التطبيق على المسار المرفق أو يركّز تبويباً مفتوحاً. الاشتراك المنتهي يُبلَّغ للصفحة لتجدّد صامتاً.
 */
const SW_VERSION = "sting-sw-v5";
const SHELL_CACHE = `${SW_VERSION}-shell`;
const ASSET_CACHE = `${SW_VERSION}-assets`;
const FLIGHT_CACHE = `${SW_VERSION}-flight`;
// الأيقونات مع الهيكل: شاشة البداية والأيقونة المثبَّتة تعملان بلا اتصال (0005 §١٢٤)
const SHELL_URLS = [
  "/",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
];

const isApi = (url) => url.pathname.startsWith("/api/");
const isPortal = (url) => url.pathname.startsWith("/portal/");
const isAsset = (url) =>
  url.pathname.startsWith("/_next/static/") ||
  url.pathname.startsWith("/fonts/") ||
  /\.(woff2?|ttf|otf|png|svg|ico|webp)$/.test(url.pathname);

// صفحات التنقّل المخزَّنة بمساراتها محدودة العدد: مسارات الإيصالات والعملاء لا تنتهي، والأقدم يخرج
const MAX_PAGES = 60;

// ملفات البناء: كل نشر يضيف ملفاته، وكانت تتراكم ما دام SW_VERSION ثابتاً حتى يمتلئ حصّة الموقع —
// وهي حصّة الدفتر المحلي نفسه (مراجعة 2026-12-23 م٢٣). الخطوط والأيقونات لا تُمسّ.
const MAX_BUILD_FILES = 1200;

async function rememberAsset(req, response) {
  const cache = await caches.open(ASSET_CACHE);
  await cache.put(req, response);
  const build = (await cache.keys()).filter((r) =>
    new URL(r.url).pathname.startsWith("/_next/static/"),
  );
  await Promise.all(
    build.slice(0, Math.max(0, build.length - MAX_BUILD_FILES)).map((r) => cache.delete(r)),
  );
}

// مستند القفل يُحمَّل مع الشاشات الأساسية ولا يخرج بالعدّ: إليه تُحوَّل إعادة التحميل بلا اتصال
const LOCK_PATH = "/lock";

async function rememberPage(pathname, response) {
  const cache = await caches.open(SHELL_CACHE);
  await cache.put(pathname, response);
  const kept = (r) => {
    const path = new URL(r.url).pathname;
    return SHELL_URLS.includes(path) || path === LOCK_PATH;
  };
  const pages = (await cache.keys()).filter((r) => !kept(r));
  await Promise.all(
    pages.slice(0, Math.max(0, pages.length - MAX_PAGES)).map((r) => cache.delete(r)),
  );
}

// ── حمولات التنقّل الداخلي (مراجعة 2026-12-24 ج١) ─────────────────────────────────────────
// الحمولة ~300 ك.ب لكل شاشة (الأنماط مضمَّنة فيها)، فعددها محدود والأقدم يخرج. الشاشات الأساسية
// المحمَّلة مسبقاً خارج العدّ: تصفّح شاشات كثيرة لا يُخرج شاشة الإيصال
const MAX_FLIGHTS = 60;
// خادم لا يردّ (متصل بلا إنترنت): لا ننتظره أكثر من هذا إن كانت للشاشة حمولة مخزَّنة
const FLIGHT_WAIT_MS = 5000;
const FLIGHT_TYPE = "text/x-component";
const WARM_MARK = "/__flight-warmed";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// وسيط أو خادم في منتصف نشر: يُعامل كانقطاع إن كان للطلب بديل مخزَّن
const isGatewayError = (res) => res.status === 502 || res.status === 503 || res.status === 504;
const isFlight = (res) => (res.headers.get("content-type") || "").startsWith(FLIGHT_TYPE);
// الحمولة الكاملة تبدأ من جذر الشجرة؛ الجزئية (مسار متغيّر طُلب بحالة الموجّه) تصلح لانتقال بعينه فقط
const isFullTree = (text) => text.includes('"f":[[["",');
// معرّف البناء في الصف الأول: العميل يرفض حمولة بناء آخر ويعيد تحميل الصفحة كاملة
const buildOf = (text) => (text.match(/0:\{(?:"P":null,)?"b":"([^"]+)"/) || [])[1] || "";

/** مفتاح الحمولة: المسار ومعرّفاته (UUID) مستبدلة بـ«_» — حمولة واحدة لكل نمط مسار. */
function flightKey(pathname, search) {
  const ids = [];
  const path = pathname
    .split("/")
    .map((seg) => (UUID.test(seg) ? (ids.push(seg), "_") : seg))
    .join("/");
  return { key: `/__flight${path === "/" ? "/index" : path}${search || ""}`, ids };
}

/** استعلام الطلب بلا مفتاح Next المضاد للتخزين (`_rsc`). */
function flightSearch(url) {
  const q = new URLSearchParams(url.search);
  q.delete("_rsc");
  const s = q.toString();
  return s ? `?${s}` : "";
}

async function rememberFlight(pathname, search, text, warm = "") {
  if (!isFullTree(text)) return false;
  // الصفحة الثابتة لا تعرف الاستعلام (حمولة واحدة لكل استعلام)؛ ما يقرؤه الخادم يُخزَّن باستعلامه
  const { key, ids } = flightKey(pathname, text.includes('"__PAGE__?') ? search : "");
  const cache = await caches.open(FLIGHT_CACHE);
  const build = buildOf(text);
  // حمولة الشاشة لا تتغيّر داخل البناء الواحد: لا تُكتب 300 ك.ب مع كل انتقال
  const have = warm ? undefined : await cache.match(key);
  if (have && build && have.headers.get("x-sw-build") === build) return true;
  await cache.put(
    key,
    new Response(text, {
      headers: {
        "content-type": FLIGHT_TYPE,
        "x-sw-ids": ids.join(","),
        "x-sw-build": build,
        "x-sw-warm": warm,
      },
    }),
  );
  const core = (await warmState(cache)).keys;
  const all = (await cache.keys()).filter((r) => {
    const path = new URL(r.url).pathname;
    return path !== WARM_MARK && !core.includes(path);
  });
  await Promise.all(
    all.slice(0, Math.max(0, all.length - MAX_FLIGHTS)).map((r) => cache.delete(r)),
  );
  return true;
}

/** آخر تحميل مسبق اكتمل: بناؤه ومفاتيح شاشاته. */
async function warmState(cache) {
  const mark = await cache.match(WARM_MARK);
  const state = mark ? await mark.json().catch(() => null) : null;
  return state && Array.isArray(state.keys) ? state : { build: "", keys: [] };
}

async function storedFlight(pathname, search) {
  const cache = await caches.open(FLIGHT_CACHE);
  const withSearch = search ? await cache.match(flightKey(pathname, search).key) : undefined;
  return withSearch || (await cache.match(flightKey(pathname, "").key));
}

/** الحمولة المخزَّنة للمسار، بمعرّفات الطلب بدل معرّفات يوم التخزين. */
async function cachedFlight(pathname, search) {
  const hit = await storedFlight(pathname, search);
  if (!hit) return undefined;
  const { ids } = flightKey(pathname, "");
  const stored = (hit.headers.get("x-sw-ids") || "").split(",").filter(Boolean);
  let text = await hit.text();
  // المعرّفات بطول واحد، فأطوال صفوف الحمولة لا تتغيّر
  stored.forEach((old, i) => {
    if (ids[i] && ids[i] !== old) text = text.split(old).join(ids[i]);
  });
  // ردّ جديد بلا عنوان: المتصفح ينسبه إلى عنوان الطلب نفسه
  return new Response(text, { headers: { "content-type": FLIGHT_TYPE } });
}

/** الشبكة أولاً؛ وحين تنقطع أو لا يردّ الخادم تُخدم الحمولة المخزَّنة فيبقى التنقّل داخل التطبيق. */
async function flightResponse(event, req, url) {
  const search = flightSearch(url);
  const network = fetch(req).then((res) => {
    // ردّ محوَّل يحمل شاشة عنوان آخر: لا يُخزَّن تحت هذا العنوان
    if (res.ok && !res.redirected && isFlight(res)) {
      const copy = res.clone();
      event.waitUntil(
        copy
          .text()
          .then(async (text) => {
            if (await rememberFlight(url.pathname, search, text)) return;
            await refreshFlight(url.pathname, search, buildOf(text));
          })
          .catch(() => undefined),
      );
    }
    return res;
  });
  let timer;
  const waited = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), FLIGHT_WAIT_MS);
  });
  try {
    const res = await Promise.race([network, waited]);
    if (res && !isGatewayError(res)) return res;
    return (await cachedFlight(url.pathname, search)) || res || (await network);
  } catch {
    return (await cachedFlight(url.pathname, search)) || Response.error();
  } finally {
    clearTimeout(timer);
    network.catch(() => undefined);
  }
}

/**
 * حمولة كاملة للمسار بطلب من العامل نفسه (بلا حالة الموجّه) — لما وصل ردّه جزئياً ولا نسخة له من
 * هذا البناء. مرة لكل نمط مسار لكل بناء، لا مع كل انتقال.
 */
async function refreshFlight(pathname, search, build) {
  const hit = await storedFlight(pathname, search);
  if (hit && hit.headers.get("x-sw-build") === build) return;
  await fetchFlight(pathname + search);
}

async function fetchFlight(route, warm = "") {
  const res = await fetch(route, { headers: { RSC: "1" }, credentials: "same-origin" });
  if (!res.ok || res.redirected || !isFlight(res)) throw new Error(`flight ${res.status}`);
  const text = await res.text();
  const url = new URL(route, self.location.origin);
  if (!(await rememberFlight(url.pathname, url.search, text, warm)))
    throw new Error("flight partial");
  return text;
}

/** ملفات البناء التي تذكرها الحمولة (شيفرة الشاشة وأنماطها) — تُجلب إن لم تكن مخزَّنة. */
async function warmAssets(text) {
  const found = text.match(/static\/(?:chunks|css|media)\/[\w\-./%@~()]+\.(?:js|css|woff2)/g) || [];
  const cache = await caches.open(ASSET_CACHE);
  for (const path of new Set(found)) {
    const href = `/_next/${path}`;
    if (await cache.match(href)) continue;
    const res = await fetch(href);
    if (res.ok) await rememberAsset(href, res);
  }
}

/**
 * الشاشات الأساسية تُحمَّل مسبقاً مرة لكل بناء: الكاشير الذي لم يفتح شاشة الإيصال وهو متصل يجدها
 * حين تنقطع الشبكة. أي تعثّر يوقف التحميل بلا علامة؛ الطلب التالي يُكمل ما لم يُحمَّل لهذا البناء.
 */
let warming = null;
function warmRoutes(build, routes) {
  warming ??= warmOnce(build, routes).finally(() => {
    warming = null;
  });
  return warming;
}

async function warmOnce(build, routes) {
  const cache = await caches.open(FLIGHT_CACHE);
  if ((await warmState(cache)).build === build) return;
  const keys = [];
  for (const route of routes) {
    if (typeof route !== "string" || !route.startsWith("/") || route.startsWith("//")) continue;
    const url = new URL(route, self.location.origin);
    const { key } = flightKey(url.pathname, "");
    keys.push(key);
    const have = await cache.match(key);
    if (have && have.headers.get("x-sw-warm") === build) continue;
    // علامة البناء على الحمولة نفسها: تحميل انقطع لا يعيد ما جلبه
    await warmAssets(await fetchFlight(route, build));
  }
  const lock = await fetch(LOCK_PATH);
  if (!lock.ok || lock.redirected) throw new Error(`lock ${lock.status}`);
  // ملفات التشغيل الأساسية يذكرها المستند لا الحمولات: صفحة حُمّلت قبل أن يتحكم بها العامل لم
  // تخزّنها، فيُفتح القفل بلا اتصال مرسوماً وأزراره لا تعمل
  await warmAssets(await lock.clone().text());
  await rememberPage(LOCK_PATH, lock);
  await cache.put(WARM_MARK, new Response(JSON.stringify({ build, keys })));
}

/**
 * بلا اتصال: المستند المخزَّن للمسار. وما لا مستند له لا يُخدم بمستند مسار آخر تحت عنوانه — الموجّه
 * يحفظ شجرة أول مستند لعنوانه، فتظهر الرئيسية تحت `/pos` حتى بعد فتح القفل (مراجعة 2026-12-24 ج١).
 * يُحوَّل إلى القفل بوجهته إن كان مستنده محمَّلاً (جهاز دخلته جلسة منشأة)، وإلا إلى «/».
 */
async function offlinePage(url) {
  const cache = await caches.open(SHELL_CACHE);
  const own = await cache.match(url.pathname);
  if (own) return own;
  if (await cache.match(LOCK_PATH)) {
    const next = encodeURIComponent(url.pathname + url.search);
    return Response.redirect(`${url.origin}${LOCK_PATH}?next=${next}`, 302);
  }
  if (url.pathname !== "/" && (await cache.match("/")))
    return Response.redirect(`${url.origin}/`, 302);
  return Response.error();
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS).catch(() => undefined)),
  );
  // لا skipWaiting هنا — الاستبدال بإذن الصفحة (ACC-93)
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => !k.startsWith(SW_VERSION)).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
  if (event.data && event.data.type === "GET_VERSION" && event.source)
    event.source.postMessage({ type: "SW_VERSION", version: SW_VERSION });
  if (event.data && event.data.type === "WARM_ROUTES" && Array.isArray(event.data.routes))
    event.waitUntil(
      // صفحة كانت في منتصف انتقال لحظة تفعيل العامل لا يضمّها `claim` الأول، فتبقى بلا حماية
      // حتى تحميلها التالي — تُضمّ هنا (لا أثر إن كانت مضمومة)
      self.clients
        .claim()
        .catch(() => undefined)
        .then(() => warmRoutes(String(event.data.build), event.data.routes))
        .catch(() => undefined),
    );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isApi(url) || isPortal(url)) return; // شبكة فقط — لا تخزين لردود API ولا لبوابة الزبون

  if (isAsset(url)) {
    event.respondWith(
      caches.open(ASSET_CACHE).then((cache) =>
        cache.match(req).then(
          (hit) =>
            hit ||
            fetch(req).then((res) => {
              if (res.ok) {
                const copy = res.clone();
                event.waitUntil(rememberAsset(req, copy).catch(() => undefined));
              }
              return res;
            }),
        ),
      ),
    );
    return;
  }

  // تنقّل Next الداخلي: حمولة الشاشة لا مستندها. طلب المقاطع (غير مفعَّل) بصيغة أخرى فلا يُمسّ
  if (req.headers.get("rsc") === "1" && !req.headers.get("next-router-segment-prefetch")) {
    event.respondWith(flightResponse(event, req, url));
    return;
  }

  if (req.mode === "navigate") {
    // كل صفحة تُخزَّن بمسارها هي: كان آخر تنقّل يُكتب تحت «/» فيعود بلا اتصال لأي مسار — صفحة
    // المستخدمين تحت عنوان نقطة البيع (مراجعة 2026-11-10). ما لم يُزَر متصلاً يرجع إلى الهيكل «/».
    event.respondWith(
      fetch(req)
        .then(async (res) => {
          if (res.ok && !res.redirected) {
            const copy = res.clone();
            event.waitUntil(rememberPage(url.pathname, copy));
          }
          // خادم في منتصف نشر (502–504): المستند المخزَّن أولى من صفحة خطأ الوسيط
          if (!isGatewayError(res)) return res;
          return (await (await caches.open(SHELL_CACHE)).match(url.pathname)) || res;
        })
        .catch(() => offlinePage(url)),
    );
  }
});

self.addEventListener("push", (event) => {
  let data = { title: "فيزانو بلص", body: "", path: "/", kind: "" };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    // حمولة غير JSON — نعرض العنوان الافتراضي فقط
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: data.kind || "sting",
      dir: "rtl",
      lang: "ar",
      data: { path: data.path || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = (event.notification.data && event.notification.data.path) || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ("focus" in c) {
          c.navigate(path).catch(() => undefined);
          return c.focus();
        }
      }
      return self.clients.openWindow(path);
    }),
  );
});

// انتهى الاشتراك عند المزوّد — نُبلّغ الصفحات المفتوحة لتجدّد بلا سؤال إن كان الإذن قائماً
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    self.clients
      .matchAll({ type: "window" })
      .then((list) => list.forEach((c) => c.postMessage({ type: "PUSH_EXPIRED" }))),
  );
});
