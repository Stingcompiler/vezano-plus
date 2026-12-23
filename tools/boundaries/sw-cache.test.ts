import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { expect, it } from "vitest";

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
