import { expect, type Page, test } from "@playwright/test";

import { expectFrame } from "./frame-match";

/**
 * I-16 (0005 §٣٠٢) — PUR-06 تفاصيل أمر الشراء (بلا إطار مرسوم: النصوص تُفحص حرفياً): «محفوظ — لم
 * يُرسل» حتى يُطبع أو يُشارَك فعلاً (د-٦)، و«ألغِ الأمر» بسبب إلزامي، وأمين المخزن يرى الكميات بلا
 * الأسعار ولا يرسل ولا يلغي. صفّ القائمة يفتح التفاصيل لا مستند شراء.
 */
const json = (status: number, body: unknown) => ({ status, json: body });

const LINE = {
  id: "l1",
  item_id: "i1",
  item_name: "دقيق فاخر",
  unit_code: "bag",
  unit_name: "كيس",
  factor_milli: "1000",
  qty_milli: "40000",
  base_qty_milli: "40000",
  received_base_qty_milli: "10000",
  line_no: 1,
};
const ORDER = {
  id: "o1",
  number: "122",
  supplier_id: "s1",
  supplier_name: "مطاحن سيقا",
  branch_id: "b1",
  status: "open",
  status_label: "محفوظ — لم يُرسل",
  status_hint: "محفوظ ولم يُرسل بعد. لا يتحرّك مخزون قبل الاستلام.",
  items_summary: "دقيق فاخر",
  lines_count: 1,
  estimated_total_minor: "900000",
  value_hidden: false,
  note: "التوريد صباحاً",
  created_by_name: "سالم",
  created_at: "2026-12-01T08:00:00Z",
  sent_at: "",
  send_error: "",
  cancelled_at: "",
  cancelled_reason: "",
  lines: [{ ...LINE, est_unit_price_minor: "22500", est_total_minor: "900000" }],
};

async function login(page: Page, next: string) {
  await page.route("**/api/auth/account/login", (route) =>
    route.fulfill(
      json(200, { access: "a", refresh: "r", session_id: "s", tenant_id: "t1", user_id: "u1" }),
    ),
  );
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel("رقم الهاتف أو البريد").fill("owner@sting.example");
  await page.getByLabel("كلمة المرور").fill("sting-demo-2026");
  await page.getByRole("button", { name: "دخول" }).click();
  await expect(page).toHaveURL(new RegExp(`${next.replace(/[/?]/g, (c) => `\\${c}`)}$`));
}

async function stubSend(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __prints: number; __opened: string[] };
    w.__prints = 0;
    w.__opened = [];
    window.print = () => {
      w.__prints += 1;
    };
    window.open = (url?: string | URL) => {
      w.__opened.push(String(url));
      return null;
    };
  });
}

test.describe("PUR-06", () => {
  test("المالك: ready «محفوظ — لم يُرسل» ← اطبع ← success «أُرسل»، والمطبوع بلا أسعار", async ({
    page,
  }, info) => {
    const sent: unknown[] = [];
    await stubSend(page);
    await page.route("**/api/inventory/purchasing/orders/o1", (route) =>
      route.fulfill(
        json(200, { order: ORDER, can_manage: true, ask_name: "عثمان", shop_name: "الواحة" }),
      ),
    );
    await page.route("**/api/inventory/purchasing/orders/o1/send", (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill(
        json(200, {
          order: { ...ORDER, status: "sent", status_label: "مُرسل", sent_at: ORDER.created_at },
        }),
      );
    });
    await login(page, "/purchasing/orders/o1");
    const root = page.locator('[data-screen="PUR-06"]');
    await expectFrame(page, info, {
      screenId: "PUR-06",
      state: "ready",
      texts: [
        "أمر الشراء",
        "محفوظ — لم يُرسل",
        "اطبعه أو شاركه عبر واتساب — يُعلَّم «مُرسل» بعدها.",
        "السعر التقديري",
        "القيمة التقديرية",
        "دقيق فاخر",
        "سجّل مستند الشراء",
        "شارك عبر واتساب",
        "ألغِ الأمر",
      ],
    });
    await expect(root).toContainText("225.00");
    await expect(root).toContainText("9,000.00");
    await expect(root).toContainText("40 كيس");
    await expect(root).toContainText("10 كيس"); // استُلم
    // الورقة: الأصناف والكميات وحدها — السعر التقديري لا يصل المورد
    const doc = page.locator(".c-print-doc");
    await expect(doc).toHaveAttribute("data-print-title", "أمر شراء 122 — الواحة");
    await expect(doc).toContainText("مطاحن سيقا");
    await expect(doc).toContainText("التوريد صباحاً");
    await expect(doc).not.toContainText("9,000.00");
    expect(sent).toEqual([]);
    await page.getByRole("button", { name: "اطبع", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __prints: number }).__prints))
      .toBe(1);
    await expect(root).toHaveAttribute("data-state", "success");
    await expect(root).toContainText("أُرسل الأمر 122");
    await expect(root).toContainText("الأمر محفوظ ومُرسل. لم يتحرّك مخزون ولا ذمّة.");
    expect(sent).toEqual([{ channel: "print" }]);
    // المُرسل يُعاد طبعه بلا نداء ثانٍ
    await page.getByRole("button", { name: "اطبع", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __prints: number }).__prints))
      .toBe(2);
    expect(sent).toHaveLength(1);
  });

  test("ألغِ الأمر: بلا سبب validation_error ولا نداء؛ بسبب يُلغى ويبقى بسببه", async ({
    page,
  }) => {
    const cancels: unknown[] = [];
    await page.route("**/api/inventory/purchasing/orders/o1", (route) =>
      route.fulfill(json(200, { order: ORDER, can_manage: true, ask_name: "", shop_name: "" })),
    );
    await page.route("**/api/inventory/purchasing/orders/o1/cancel", (route) => {
      cancels.push(route.request().postDataJSON());
      return route.fulfill(
        json(200, {
          order: {
            ...ORDER,
            status: "cancelled",
            status_label: "ملغى",
            status_hint: "الأمر يبقى في السجل ولا يُحذف.",
            cancelled_reason: "المورد أوقف الصنف",
          },
        }),
      );
    });
    await login(page, "/purchasing/orders/o1");
    const root = page.locator('[data-screen="PUR-06"]');
    await page.getByRole("button", { name: "ألغِ الأمر" }).click();
    await page.getByRole("button", { name: "ألغِ الأمر" }).click();
    await expect(root).toHaveAttribute("data-state", "validation_error");
    await expect(root).toContainText("السبب مطلوب");
    expect(cancels).toEqual([]);
    await page.getByLabel("السبب — إلزامي").fill("المورد أوقف الصنف");
    await page.getByRole("button", { name: "ألغِ الأمر" }).click();
    await expect(root).toHaveAttribute("data-state", "success");
    await expect(root).toContainText(
      "أُلغي بسبب مكتوب: المورد أوقف الصنف. الأمر يبقى في السجل ولا يُحذف.",
    );
    expect(cancels).toEqual([{ reason: "المورد أوقف الصنف" }]);
    await expect(page.getByRole("button", { name: "سجّل مستند الشراء" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "ألغِ الأمر" })).toHaveCount(0);
  });

  test("أمين المخزن: الكميات بلا أسعار، ولا إرسال ولا إلغاء ولا مستند", async ({ page }, info) => {
    await page.route("**/api/inventory/purchasing/orders/o1", (route) =>
      route.fulfill(
        json(200, {
          order: { ...ORDER, value_hidden: true, estimated_total_minor: "", lines: [LINE] },
          can_manage: false,
          ask_name: "عثمان",
          shop_name: "الواحة",
        }),
      ),
    );
    await login(page, "/purchasing/orders/o1");
    const root = page.locator('[data-screen="PUR-06"]');
    await expectFrame(page, info, {
      screenId: "PUR-06",
      state: "ready",
      texts: [
        "دقيق فاخر",
        "عمود القيمة محجوب عن أمين المخزن.",
        "أمين المخزن يرى الأمر ليستلم بناءً عليه. الإرسال والإلغاء للمالك والمحاسب.",
      ],
    });
    await expect(root).toContainText("40 كيس");
    await expect(root).not.toContainText("السعر التقديري");
    await expect(root).not.toContainText("9,000.00");
    for (const name of ["اطبع", "شارك عبر واتساب", "ألغِ الأمر", "سجّل مستند الشراء"]) {
      await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
    }
    await expect(page.locator(".c-print-doc")).toHaveCount(0);
  });

  test("الكاشير: permission_denied", async ({ page }) => {
    await page.route("**/api/inventory/purchasing/orders/o1", (route) =>
      route.fulfill(json(403, { detail: "permission_denied" })),
    );
    await login(page, "/purchasing/orders/o1");
    const root = page.locator('[data-screen="PUR-06"]');
    await expect(root).toHaveAttribute("data-state", "permission_denied");
    await expect(root).toContainText("أوامر الشراء لمن يستلم أو يلتزم");
  });

  test("PUR-01: صفّ الأمر يفتح التفاصيل لا مستند شراء", async ({ page }) => {
    let documents = 0;
    await page.route("**/api/inventory/purchasing/orders/o1/document", (route) => {
      documents += 1;
      return route.fulfill(json(500, {}));
    });
    await page.route("**/api/inventory/purchasing/orders/o1", (route) =>
      route.fulfill(json(200, { order: ORDER, can_manage: true, ask_name: "", shop_name: "" })),
    );
    await page.route(/\/api\/inventory\/purchasing\/orders(\?.*)?$/, (route) =>
      route.fulfill(
        json(200, {
          orders: [{ ...ORDER, value_hidden: false }],
          open_count: 1,
          closed_count: 0,
          scope: "open",
          supplier_id: "",
          suppliers: [{ id: "s1", name: "مطاحن سيقا" }],
          can_create: true,
          value_hidden: false,
          ask_name: "",
          last_closed: null,
          as_of: ORDER.created_at,
        }),
      ),
    );
    await login(page, "/purchasing/orders");
    await page.getByText("دقيق فاخر", { exact: false }).first().click();
    await expect(page).toHaveURL(/\/purchasing\/orders\/o1$/);
    await expect(page.locator('[data-screen="PUR-06"]')).toHaveAttribute("data-state", "ready");
    expect(documents).toBe(0);
  });
});
