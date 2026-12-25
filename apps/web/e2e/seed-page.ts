import type { Page } from "@playwright/test";

/**
 * صفحة البذر: يفتحها وينتظر أن ينشئ التطبيق قاعدته بمخازنها، ثم يكتب الاختبار فيها.
 *
 * التطبيق يفتح قاعدته في أثر بعد حدث التحميل؛ والبذر كان يفتحها فور `goto` — فإن سبق التطبيقَ أنشأ
 * قاعدة فارغة بلا مخازن وفشل بـ«One of the specified object stores was not found». يظهر تحت الحمل
 * (CI، خادم بارد، لقطات المراجعة) ويختفي بالإعادة (مراجعة 2026-11-10 ع-٢٠).
 */
export async function openSeedPage(page: Page, path = "/welcome"): Promise<void> {
  await page.goto(path);
  // حلقة داخل الصفحة لا `waitForFunction`: ذاك لا ينتظر وعد دالة غير متزامنة فيعود فوراً
  await page.evaluate(async () => {
    for (;;) {
      const ready = (await indexedDB.databases()).some(
        // Dexie `version(1)` = الإصدار 10 في IndexedDB
        (d) => d.name === "sting-bootstrap" && (d.version ?? 0) >= 10,
      );
      if (ready) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  });
}

/**
 * تُنفَّذ داخل الصفحة (`page.evaluate(holdLocalWrites, ms)`): تمسك مخازن الدفتر بمعاملة كتابة مدة `ms`،
 * فكل كتابة تالية تنتظر حتى تنتهي. بها تُرى حالة «جارٍ الحفظ»، وعمرها الحفظ المحلي لا ردّ الخادم
 * (مراجعة 2026-12-24 ج٨).
 */
export async function holdLocalWrites(ms: number): Promise<void> {
  const req = indexedDB.open("sting-bootstrap");
  const db = await new Promise<IDBDatabase>((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(new Error(String(req.error)));
  });
  const stores = [...db.objectStoreNames];
  const tx = db.transaction(stores, "readwrite");
  const until = Date.now() + ms;
  const spin = () => {
    // طلب بعد طلب يُبقي المعاملة حيّة؛ بانقضاء المدة تُترك فتُختم
    if (Date.now() < until) tx.objectStore(stores[0] ?? "meta").count().onsuccess = spin;
  };
  spin();
  tx.oncomplete = () => db.close();
}
