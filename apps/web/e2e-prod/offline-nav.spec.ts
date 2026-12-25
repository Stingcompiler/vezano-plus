import { expect, type Page, test } from "@playwright/test";

import { navTo } from "../e2e/nav";
import { openSeedPage } from "../e2e/seed-page";
import { OFFLINE_ROUTES } from "../src/lib/offline-routes";

/**
 * اختبار القبول على بناء الإنتاج (مراجعة 2026-12-24 ج١، ج٥٣): الوعد «بيعك مستمر حتى بدون إنترنت»
 * يُحرس هنا. عامل الخدمة يعمل، والشبكة تُقطع فعلاً، والتنقل بين الشاشات يبقى داخل التطبيق: لا
 * تحميل كامل يُضيع الجلسة التي في الذاكرة، ولا صفحة هبوط تحت عنوان نقطة البيع.
 *
 * علامة `__alive` على `window` تزول بأي تحميل كامل — بقاؤها دليل أن الانتقال كان داخلياً.
 */
const json = (status: number, body: unknown) => ({ status, json: body });
// PIN 123456 (المتجه نفسه في e2e/acc-invite-lock.spec.ts)
const ENCODED =
  "pbkdf2_sha256$1000$AAAAAAAAAAAAAAAAAAAAAA==$xLL5EYZbGlWr9962Y1Y77xBK9jK/wka5FYHqDqwRYw8=";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** وردية مفتوحة وسلة فيها صنف واحد بـ100.00، وجهاز مُجهَّز له رمز PIN لصاحب الجلسة. */
async function seed(page: Page) {
  await openSeedPage(page);
  await page.evaluate(
    async ({ openedAt, encoded }) => {
      const req = indexedDB.open("sting-bootstrap");
      const db = await new Promise<IDBDatabase>((res, rej) => {
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(new Error(String(req.error)));
      });
      await new Promise<void>((res, rej) => {
        const tx = db.transaction(["meta", "projections", "operations"], "readwrite");
        const meta = tx.objectStore("meta");
        meta.put({
          key: "device.registration",
          value: JSON.stringify({
            deviceId: "d1",
            prefix: "A2",
            branchId: "b1",
            branchCode: "KRT",
          }),
        });
        meta.put({ key: "sync_epoch", value: "epoch-A" });
        meta.put({
          key: "shift.context",
          value: JSON.stringify({
            branchId: "b1",
            branchName: "الفرع الرئيسي",
            branchCode: "KRT",
            deviceId: "d1",
            deviceName: "كاشير 2",
            devicePrefix: "A2",
            userId: "u1",
            userName: "سميرة ع.",
            roleName: "كاشير",
          }),
        });
        meta.put({
          key: "pos.cart",
          value: JSON.stringify({
            lines: [
              {
                id: "l1",
                item_id: "i2",
                item_name: "شاي أسود 250غ",
                unit_id: "u-pack",
                unit_code: "عبوة",
                unit_name: "عبوة",
                factor_milli: "1000",
                decimal_places: 0,
                qty_milli: "1000",
                unit_price_minor: "10000",
              },
            ],
            updated_at: openedAt,
          }),
        });
        meta.put({
          key: "shift.open",
          value: JSON.stringify({ shift_id: "s1", opened_at: openedAt }),
        });
        meta.put({ key: "device.setup", value: "done" });
        meta.put({
          key: "pin.verifiers",
          value: JSON.stringify({
            device_id: "d1",
            prefix: "A2",
            branch_name: "الفرع الرئيسي",
            pin_length: 6,
            fetched_at: openedAt,
            verifiers: [
              {
                user_id: "u1",
                display_name: "سميرة ع.",
                role_name: "كاشير",
                branch_name: "الفرع الرئيسي",
                encoded,
                version: 1,
              },
            ],
          }),
        });
        tx.objectStore("projections").put({
          key: "entity:shifts.Shift:s1",
          value: {
            id: "s1",
            number: "OPEN-0091",
            branch_id: "b1",
            branch_name: "الفرع الرئيسي",
            device_id: "d1",
            device_name: "كاشير 2",
            user_id: "u1",
            user_name: "سميرة ع.",
            opening_float_minor: "184000",
            business_date: openedAt.slice(0, 10),
            opened_at: openedAt,
            state: "open",
            closed_at: "",
            operation_id: "op-open-1",
          },
        });
        tx.objectStore("projections").put({
          key: "entity:inventory.Balance:i2",
          value: { item_id: "i2", qty_milli: "6000", as_of: openedAt },
        });
        tx.objectStore("operations").put({
          operationId: "op-open-1",
          kind: "shift_open",
          opVersion: 1,
          dependencies: [],
          members: [
            {
              entity: "shifts.ShiftOpened",
              id: "s1",
              schemaVersion: 1,
              payload: { shift_id: "s1", opening_float_minor: "184000" },
              serverSeq: null,
            },
          ],
          state: "synced",
          createdLocalSeq: 1,
          snapshotRelation: "none",
        });
        tx.oncomplete = () => res();
        tx.onerror = () => rej(new Error(String(tx.error)));
      });
      db.close();
    },
    { openedAt: new Date().toISOString(), encoded: ENCODED },
  );
}

async function login(page: Page, next: string) {
  await page.route("**/api/auth/account/login", (route) =>
    route.fulfill(
      json(200, { access: "a", refresh: "r", session_id: "s", tenant_id: "t1", user_id: "u1" }),
    ),
  );
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel("رقم الهاتف أو البريد").fill("cashier@sting.example");
  await page.getByLabel("كلمة المرور").fill("sting-demo-2026");
  await page.getByRole("button", { name: "دخول" }).click();
  await expect(page).toHaveURL(new RegExp(`${next.replace(/\//g, "\\/")}$`));
}

/** ينتظر أن يتحكم عامل الخدمة بالصفحة وأن يُتمّ تحميل الشاشات الأساسية مسبقاً. */
async function offlineReady(page: Page) {
  const state = await page.evaluate(async () => {
    const until = Date.now() + 40_000;
    let seen = "";
    while (Date.now() < until) {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const flights: string[] = [];
      for (const name of await caches.keys()) {
        if (!name.endsWith("-flight")) continue;
        const cache = await caches.open(name);
        if (navigator.serviceWorker.controller && (await cache.match("/__flight-warmed")))
          return "ready";
        flights.push(...(await cache.keys()).map((r) => new URL(r.url).pathname));
      }
      seen = JSON.stringify({
        controller: Boolean(navigator.serviceWorker.controller),
        active: reg?.active?.state ?? null,
        waiting: Boolean(reg?.waiting),
        installing: Boolean(reg?.installing),
        flights: flights.length,
        last: flights.at(-1) ?? null,
      });
      await new Promise((r) => setTimeout(r, 100));
    }
    return seen;
  });
  expect(state, "التحميل المسبق لم يكتمل").toBe("ready");
}

async function goOffline(page: Page) {
  await page.evaluate(() => {
    (window as unknown as { __alive?: boolean }).__alive = true;
  });
  await page.context().setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
}

const alive = (page: Page) =>
  page.evaluate(() => (window as unknown as { __alive?: boolean }).__alive === true);

async function typePin(page: Page, digits: string) {
  for (const d of digits)
    await page.locator(".acc-keypad").getByRole("button", { name: d, exact: true }).click();
}

test.afterEach(async ({ context }) => {
  await context.setOffline(false);
});

test("بلا اتصال: حفظ البيع ثم الإيصال ثم بيع جديد ثم الفواتير — كلها داخل التطبيق", async ({
  page,
}) => {
  await seed(page);
  await login(page, "/pos/pay");
  await expect(page.locator('[data-screen="POS-05"][data-state="ready"]')).toBeVisible();
  await offlineReady(page);
  await goOffline(page);

  await page.getByRole("button", { name: "500", exact: true }).click();
  await page.getByRole("button", { name: /حفظ البيع/ }).click();
  await expect(page.locator(".pos-pay__change--big")).toContainText("400.00");

  // الإيصال: مسار متغيّر بمعرّف بيع وُلد الآن على الجهاز — الخادم لم يره قط
  await page.getByRole("button", { name: "طباعة الإيصال" }).click();
  await expect(page).toHaveURL(new RegExp(`/pos/receipt/${UUID}$`));
  await expect(page.locator('[data-screen="POS-08"]')).toBeVisible();
  await expect(page.locator('[data-screen="POS-08"]')).toContainText("INV-KRT-A2-");
  expect(await alive(page)).toBe(true);

  await page.getByRole("button", { name: "بيع جديد" }).first().click();
  await expect(page).toHaveURL(/\/pos$/);
  await expect(page.locator('[data-screen="POS-01"]')).toBeVisible();
  expect(await alive(page)).toBe(true);

  // شاشة لم تُفتح قط وهذا الجهاز متصل: تأتي من التحميل المسبق
  await navTo(page, "الفواتير", { exact: true });
  await expect(page).toHaveURL(/\/pos\/invoices$/);
  await expect(page.locator('[data-screen="POS-09"]')).toBeVisible();
  await expect(page.locator('[data-screen="POS-09"]')).toContainText("INV-KRT-A2-");
  expect(await alive(page)).toBe(true);
});

test("بلا اتصال: إعادة تحميل نقطة البيع تمرّ بالقفل ثم تعود إليها", async ({ page }) => {
  await seed(page);
  await login(page, "/pos");
  await expect(page.locator('[data-screen="POS-01"]')).toBeVisible();
  await offlineReady(page);
  await goOffline(page);

  // مستند `/pos` لم يُحمَّل كاملاً قط (الدخول كان انتقالاً داخلياً): العامل يحوّل إلى القفل بوجهته
  await page.reload();
  await expect(page).toHaveURL(/\/lock\?next=%2Fpos$/);
  await expect(page.locator('[data-screen="ACC-07"]')).toBeVisible();
  await typePin(page, "123456");
  await expect(page).toHaveURL(/\/pos$/);
  await expect(page.locator('[data-screen="POS-01"]')).toBeVisible();
  await expect(page.locator('[data-screen="POS-01"]')).toContainText("شاي أسود 250غ");
});

test("كل شاشة في قائمة التحميل المسبق موجودة وتردّ بحمولة كاملة", async ({ request }) => {
  for (const route of OFFLINE_ROUTES) {
    const res = await request.get(route, { headers: { RSC: "1" } });
    expect(res.status(), route).toBe(200);
    expect(res.headers()["content-type"], route).toContain("text/x-component");
    // الحمولة الكاملة تبدأ من جذر الشجرة — وهي ما يخزّنه عامل الخدمة
    expect(await res.text(), route).toContain('"f":[[["",');
  }
});
