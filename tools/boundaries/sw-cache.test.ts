import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { expect, it, vi } from "vitest";

/** م٢٣: عامل الخدمة يحذف ملفات البناء الأقدم ولا يمسّ الخطوط والأيقونات. */
it("ملفات البناء محدودة العدد والخطوط تبقى", async () => {
  const stores = new Map<string, Map<string, unknown>>();
  const open = (name: string) => {
    const m = stores.get(name) ?? new Map<string, unknown>();
    stores.set(name, m);
    return Promise.resolve({
      put: (r: { url: string }, v: unknown) => Promise.resolve(void m.set(r.url, v)),
      match: (r: { url: string }) => Promise.resolve(m.get(r.url)),
      keys: () => Promise.resolve([...m.keys()].map((url) => ({ url }))),
      delete: (r: { url: string }) => Promise.resolve(m.delete(r.url)),
    });
  };
  const handlers = new Map<string, (e: unknown) => void>();
  runInNewContext(readFileSync("apps/web/public/sw.js", "utf8"), {
    self: {
      location: { origin: "https://x.test" },
      addEventListener: (k: string, f: (e: unknown) => void) => handlers.set(k, f),
    },
    caches: { open, keys: () => Promise.resolve([...stores.keys()]) },
    fetch: () => Promise.resolve({ ok: true, clone: () => ({}) }),
    URL,
    Promise,
  });
  const get = async (path: string) => {
    const waits: Promise<unknown>[] = [];
    handlers.get("fetch")!({
      request: { method: "GET", url: `https://x.test${path}`, mode: "no-cors" },
      respondWith: (p: Promise<unknown>) => waits.push(p),
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    for (let i = 0; i < waits.length; i++) await waits[i];
  };
  await get("/fonts/a.woff2");
  for (let i = 0; i < 1210; i++) await get(`/_next/static/chunks/${i}.js`);
  const urls = [...stores.get("sting-sw-v5-assets")!.keys()];
  expect(urls.length).toBe(1201);
  expect(urls).toContain("https://x.test/fonts/a.woff2");
  expect(urls).not.toContain("https://x.test/_next/static/chunks/9.js");
  expect(urls).toContain("https://x.test/_next/static/chunks/1209.js");
});

// ── حمولات التنقّل الداخلي (مراجعة 2026-12-24 ج١) ─────────────────────────────────────────
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const full = (build: string, id = "") =>
  `1:"$Sreact.fragment"\n0:{"b":"${build}","f":[[["",{"children":["pos",{}]}],["$","$L1",null,{"saleId":"${id}"}]]]}\n` +
  `2:I[1,["7","static/chunks/app/pos/page-${build}.js"],"default"]\n`;
const partial = (build: string) => `0:{"b":"${build}","f":[["children","pos",["pos",{}]]]}\n`;
const flight = (text: string, status = 200) =>
  new Response(text, { status, headers: { "content-type": "text/x-component" } });

interface Sent {
  readonly url: string;
  readonly own: boolean;
}

/** عامل الخدمة في سياق معزول: مخازن في الذاكرة، وشبكة يحدّدها الاختبار. */
function worker(network: (url: string, own: boolean) => Promise<Response>) {
  const stores = new Map<string, Map<string, Response>>();
  const key = (r: string | { url: string }) =>
    new URL(typeof r === "string" ? r : r.url, "https://x.test").href;
  const open = (name: string) => {
    const m = stores.get(name) ?? new Map<string, Response>();
    stores.set(name, m);
    return Promise.resolve({
      put: (r: string | { url: string }, v: Response) => {
        m.delete(key(r));
        m.set(key(r), v);
        return Promise.resolve();
      },
      match: (r: string | { url: string }) => Promise.resolve(m.get(key(r))?.clone()),
      keys: () => Promise.resolve([...m.keys()].map((url) => ({ url }))),
      delete: (r: string | { url: string }) => Promise.resolve(m.delete(key(r))),
    });
  };
  const sent: Sent[] = [];
  const claims: number[] = [];
  const handlers = new Map<string, (e: unknown) => void>();
  runInNewContext(readFileSync("apps/web/public/sw.js", "utf8"), {
    self: {
      location: { origin: "https://x.test" },
      addEventListener: (k: string, f: (e: unknown) => void) => handlers.set(k, f),
      clients: { claim: () => Promise.resolve(void claims.push(1)) },
    },
    caches: { open, keys: () => Promise.resolve([...stores.keys()]) },
    fetch: (r: string | { url: string }) => {
      const own = typeof r === "string";
      sent.push({ url: key(r), own });
      return network(key(r), own);
    },
    URL,
    URLSearchParams,
    Response,
    Promise,
    // يُقرآن عند النداء: الاختبار قد يبدّل المؤقّتات بعد إنشاء العامل
    setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
    clearTimeout: (t: ReturnType<typeof setTimeout>) => clearTimeout(t),
  });
  /** تنقّل داخلي من الصفحة: طلب بترويسة `RSC` ومفتاح `_rsc`. */
  const navigate = async (path: string): Promise<Response> => {
    const waits: Promise<unknown>[] = [];
    let answer: Promise<Response> | undefined;
    handlers.get("fetch")!({
      request: {
        method: "GET",
        url: `https://x.test${path}${path.includes("?") ? "&" : "?"}_rsc=abc`,
        mode: "cors",
        headers: { get: (h: string) => (h.toLowerCase() === "rsc" ? "1" : null) },
      },
      respondWith: (p: Promise<Response>) => (answer = p),
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    const res = await answer!;
    for (let i = 0; i < waits.length; i++) await waits[i];
    return res;
  };
  /** تحميل كامل (شريط العنوان أو إعادة التحميل). */
  const load = async (path: string): Promise<Response> => {
    let answer: Promise<Response> | undefined;
    handlers.get("fetch")!({
      request: {
        method: "GET",
        url: `https://x.test${path}`,
        mode: "navigate",
        headers: { get: () => null },
      },
      respondWith: (p: Promise<Response>) => (answer = p),
      waitUntil: () => undefined,
    });
    return answer!;
  };
  const warm = async (build: string, routes: string[]) => {
    const waits: Promise<unknown>[] = [];
    handlers.get("message")!({
      data: { type: "WARM_ROUTES", build, routes },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    await Promise.all(waits);
  };
  return { navigate, load, warm, sent, stores, claims };
}

it("حمولة مسار متغيّر تُخزَّن لنمطه وتُخدم بلا اتصال لمعرّف آخر", async () => {
  let online = true;
  const sw = worker((url) =>
    online ? Promise.resolve(flight(full("b1", A))) : Promise.reject(new TypeError(url)),
  );
  expect(await (await sw.navigate(`/pos/receipt/${A}`)).text()).toContain(A);
  online = false;
  const res = await sw.navigate(`/pos/receipt/${B}`);
  const text = await res.text();
  expect(res.headers.get("content-type")).toBe("text/x-component");
  expect(text).toContain(`"saleId":"${B}"`);
  expect(text).not.toContain(A);
  // مسار لم يُخزَّن: الخطأ يصل العميل كما كان (فيحمّل الصفحة كاملة)
  expect((await sw.navigate("/reports")).type).toBe("error");
});

it("502 من الوسيط: الحمولة المخزَّنة لا صفحة الخطأ", async () => {
  let down = false;
  const sw = worker(() => Promise.resolve(down ? flight("bad gateway", 502) : flight(full("b1"))));
  await sw.navigate("/pos");
  down = true;
  const res = await sw.navigate("/pos");
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('"b":"b1"');
  // بلا مخزَّن يمرّ ردّ الخادم كما هو
  expect((await sw.navigate("/reports")).status).toBe(502);
});

it("الحمولة الجزئية لا تُخزَّن: العامل يطلب الكاملة بنفسه مرة لكل بناء", async () => {
  let build = "b1";
  const sw = worker((_url, own) => Promise.resolve(flight(own ? full(build, A) : partial(build))));
  const own = () => sw.sent.filter((s) => s.own && s.url.includes("/pos/invoices/")).length;
  await sw.navigate(`/pos/invoices/${A}`);
  expect(own()).toBe(1);
  await sw.navigate(`/pos/invoices/${B}`);
  expect(own()).toBe(1);
  build = "b2";
  await sw.navigate(`/pos/invoices/${B}`);
  expect(own()).toBe(2);
});

it("خادم لا يردّ: الحمولة المخزَّنة بعد 5 ثوانٍ لا انتظار بلا نهاية", async () => {
  let hung = false;
  const sw = worker(() =>
    hung ? new Promise<Response>(() => undefined) : Promise.resolve(flight(full("b1"))),
  );
  await sw.navigate("/pos");
  hung = true;
  vi.useFakeTimers();
  try {
    let done = false;
    const pending = sw.navigate("/pos").then((r) => ((done = true), r));
    await vi.advanceTimersByTimeAsync(4900);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await (await pending).text()).toContain('"b":"b1"');
  } finally {
    vi.useRealTimers();
  }
});

it("التحميل المسبق: الشاشات وملفاتها مرة لكل بناء، والتعثّر يُعاد", async () => {
  let build = "b1";
  let online = true;
  const sw = worker((url) => {
    if (!online) return Promise.reject(new TypeError(url));
    if (url.includes("/_next/static/")) return Promise.resolve(new Response("js"));
    return Promise.resolve(flight(full(build, A)));
  });
  const routes = ["/pos", `/pos/receipt/${A}`, "//evil.test/x"];
  online = false;
  await sw.warm("v1", routes);
  online = true;
  await sw.warm("v1", routes);
  expect(sw.sent.filter((s) => s.url.includes("evil")).length).toBe(0);
  const assets = [...sw.stores.get("sting-sw-v5-assets")!.keys()];
  expect(assets).toEqual(["https://x.test/_next/static/chunks/app/pos/page-b1.js"]);
  const before = sw.sent.length;
  await sw.warm("v1", routes);
  expect(sw.sent.length).toBe(before);
  // كل طلب يضمّ الصفحة: التي كانت في منتصف انتقال لحظة التفعيل تبقى بلا عامل حتى تحميلها التالي
  expect(sw.claims.length).toBe(3);
  // بناء جديد: تُجلب من جديد، والمخزَّن يحمل معرّف البناء الجديد
  build = "b2";
  await sw.warm("v2", routes);
  online = false;
  expect(await (await sw.navigate(`/pos/receipt/${B}`)).text()).toContain('"b":"b2"');
});

it("إعادة تحميل بلا اتصال: مستند المسار، وإلا القفل بالوجهة — لا مستند مسار آخر تحت العنوان", async () => {
  let online = true;
  const sw = worker((url) =>
    online ? Promise.resolve(flight(full("b1"))) : Promise.reject(new TypeError(url)),
  );
  // جهاز لم تدخله جلسة منشأة ولا مستند له: الخطأ كما هو
  online = false;
  expect((await sw.load("/pos")).type).toBe("error");
  online = true;
  await sw.warm("v1", ["/pos"]);
  online = false;
  const res = await sw.load("/pos/pay?x=1");
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("https://x.test/lock?next=%2Fpos%2Fpay%3Fx%3D1");
  // القفل نفسه مستنده مخزَّن فيُخدم بلا تحويل
  expect((await sw.load("/lock?next=%2Fpos")).status).toBe(200);
});

it("تحميل مسبق انقطع في منتصفه يُكمل ولا يعيد ما جلبه", async () => {
  let failInvoices = true;
  const sw = worker((url) => {
    if (url.includes("/_next/static/")) return Promise.resolve(new Response("js"));
    if (failInvoices && url.endsWith("/pos/invoices")) return Promise.reject(new TypeError(url));
    return Promise.resolve(flight(full("b1")));
  });
  const fetched = (path: string) => sw.sent.filter((s) => s.url === `https://x.test${path}`).length;
  await sw.warm("v1", ["/pos", "/pos/invoices", "/sync"]);
  expect([fetched("/pos"), fetched("/pos/invoices"), fetched("/sync")]).toEqual([1, 1, 0]);
  failInvoices = false;
  await sw.warm("v1", ["/pos", "/pos/invoices", "/sync"]);
  expect([fetched("/pos"), fetched("/pos/invoices"), fetched("/sync")]).toEqual([1, 2, 1]);
});

it("الحمولات محدودة العدد، والشاشات المحمَّلة مسبقاً لا تخرج بالعدّ", async () => {
  const sw = worker((url) =>
    Promise.resolve(url.includes("/_next/static/") ? new Response("js") : flight(full("b1"))),
  );
  await sw.warm("v1", ["/pos", `/pos/receipt/${A}`]);
  for (let i = 0; i < 65; i++) await sw.navigate(`/reports/r${i}`);
  const keys = [...sw.stores.get("sting-sw-v5-flight")!.keys()].map((u) => new URL(u).pathname);
  expect(keys).toContain("/__flight/pos");
  expect(keys).toContain("/__flight/pos/receipt/_");
  expect(keys.filter((k) => k.startsWith("/__flight/reports/")).length).toBe(60);
  expect(keys).not.toContain("/__flight/reports/r0");
  expect(keys).toContain("/__flight/reports/r64");
});
