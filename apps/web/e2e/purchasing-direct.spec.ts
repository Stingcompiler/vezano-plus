import { expect, type Page, test } from "@playwright/test";

import { expectFrame } from "./frame-match";

/**
 * I-15 (0005 §٣٠٤) — PUR-07 «مستند شراء مباشر» بلا أمر ولا استلام، والسطر اليدوي في PUR-03 (بلا إطار
 * مرسوم: النصوص تُفحص حرفياً). المسوّدة الفارغة لا تُعتمد؛ السطر يُضاف ويُزال؛ المعتمد لا يقبل سطراً.
 */
const json = (status: number, body: unknown) => ({ status, json: body });

const ITEMS = [
  {
    id: "i1",
    name: "سكر ناعم",
    base_unit_code: "bag",
    base_unit_name: "كيس",
    base_unit_decimal_places: 0,
    units: [{ code: "carton", name: "كرتون", factor_milli: "10000" }],
  },
];

const LINE = {
  id: "l1",
  item_id: "i1",
  item_name: "سكر ناعم",
  unit_code: "carton",
  unit_name: "كرتون",
  factor_milli: "10000",
  ordered_qty_milli: "0",
  received_qty_milli: "10000",
  base_qty_milli: "100000",
  unit_price_minor: "90000",
  est_unit_price_minor: "",
  line_total_minor: "900000",
  est_total_minor: "",
  excess_reason: "",
  is_gift: false,
  returned_qty_milli: "0",
  diff: "",
  removable: true,
  line_no: 1,
};

const doc = (o: Record<string, unknown> = {}) => ({
  id: "d9",
  number: "12",
  order_id: "",
  order_number: "",
  supplier_id: "s1",
  supplier_name: "جملة السوق المركزي",
  branch_name: "الرئيسي",
  supplier_invoice_number: "",
  status: "draft",
  status_label: "مسوّدة",
  total_minor: "0",
  order_estimated_minor: "",
  diff_count: 0,
  due_days: 30,
  lines: [] as unknown[],
  approved_by_name: "",
  approved_at: "",
  referred_to_name: "",
  effects: {},
  linked_receipts: [],
  receipt_candidates: [],
  blockers: [
    { code: "invoice_number_required", title: "رقم الفاتورة" },
    { code: "lines_required", title: "الأصناف" },
  ],
  can_edit_lines: true,
  approval: { viewer_name: "عثمان", limit_minor: "", over_limit: false, can_approve: true },
  ...o,
});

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

const list = (o: Record<string, unknown> = {}) => ({
  orders: [],
  open_count: 0,
  closed_count: 0,
  scope: "open",
  supplier_id: "",
  suppliers: [
    { id: "s0", name: "مؤسسة الرياض" },
    { id: "s1", name: "جملة السوق المركزي" },
  ],
  can_create: true,
  value_hidden: false,
  ask_name: "",
  last_closed: null,
  as_of: "2026-12-01T08:00:00Z",
  ...o,
});

test.describe("PUR-07 + السطر اليدوي", () => {
  test("PUR-07 ready ← المورد ← مسوّدة؛ PUR-03 تمنع الفارغة، تضيف السطر وتزيله، ثم تعتمد", async ({
    page,
  }, info) => {
    let current = doc();
    const created: unknown[] = [];
    const added: unknown[] = [];
    const removed: unknown[] = [];
    await page.route(/\/api\/inventory\/purchasing\/orders(\?.*)?$/, (route) =>
      route.fulfill(json(200, list())),
    );
    await page.route(/\/api\/catalog\/items(\?.*)?$/, (route) =>
      route.fulfill(json(200, { items: ITEMS, total: 1, all_total: 1, groups: [], offset: 0 })),
    );
    await page.route("**/api/inventory/purchasing/documents", (route) => {
      created.push(route.request().postDataJSON());
      return route.fulfill(json(201, { document: current }));
    });
    await page.route("**/api/inventory/purchasing/documents/d9", (route) => {
      if (route.request().method() === "PATCH") {
        const b = route.request().postDataJSON() as { supplier_invoice_number: string };
        current = {
          ...current,
          supplier_invoice_number: b.supplier_invoice_number,
          blockers: b.supplier_invoice_number
            ? current.blockers.filter((x) => x.code !== "invoice_number_required")
            : current.blockers,
        };
      }
      return route.fulfill(json(200, { document: current }));
    });
    await page.route("**/api/inventory/purchasing/documents/d9/add_line", (route) => {
      added.push(route.request().postDataJSON());
      current = doc({
        lines: [LINE],
        total_minor: "900000",
        blockers: [{ code: "invoice_number_required", title: "رقم الفاتورة" }],
      });
      return route.fulfill(json(200, { document: current }));
    });
    await page.route("**/api/inventory/purchasing/documents/d9/remove_line", (route) => {
      removed.push(route.request().postDataJSON());
      current = doc();
      return route.fulfill(json(200, { document: current }));
    });
    await page.route("**/api/inventory/purchasing/documents/d9/approve", (route) => {
      current = doc({
        lines: [LINE],
        total_minor: "900000",
        supplier_invoice_number: "W-77",
        status: "approved",
        status_label: "معتمد",
        approved_by_name: "عثمان",
        approved_at: "2026-12-01T09:00:00Z",
        blockers: [],
        can_edit_lines: false,
        effects: {
          stock: [{ item_name: "سكر ناعم", qty_milli: "10000", unit_name: "كرتون" }],
          cost: [],
          branch_name: "الرئيسي",
          payable_minor: "900000",
        },
      });
      return route.fulfill(json(200, { document: current }));
    });

    await login(page, "/purchasing/documents/new");
    await expectFrame(page, info, {
      screenId: "PUR-07",
      state: "ready",
      texts: [
        "مستند شراء مباشر",
        "فاتورة من بائع جملة بلا أمر: المورد والأصناف والأسعار. الاعتماد يُدخل المخزون ويرفع ذمّة المورد.",
        "ابدأ المستند",
      ],
    });
    await page.getByLabel("المورد").selectOption("s1");
    await page.getByRole("button", { name: "ابدأ المستند" }).click();
    await expect(page).toHaveURL(/\/purchasing\/documents\/d9$/);
    expect(created).toEqual([{ supplier_id: "s1" }]);

    const root = page.locator('[data-screen="PUR-03"]');
    await expect(root).toContainText("أضف الأصناف كما في فاتورة المورد.");
    // الفارغة لا تُعتمد: «أضف صنفاً واحداً على الأقل»
    await page.getByRole("button", { name: /اعتمد باسم/ }).click();
    await expect(root).toHaveAttribute("data-state", "validation_error");
    await expect(root).toContainText("الأصناف · أضف صنفاً واحداً على الأقل");

    const form = page.getByTestId("pur-add-line");
    await form.getByLabel("الصنف").selectOption("i1");
    await form.getByLabel("وحدة الشراء").selectOption("carton");
    await form.getByLabel("الكمية").fill("10");
    await form.getByLabel("سعر الوحدة").fill("900");
    await form.getByRole("button", { name: "أضف صنفاً" }).click();
    await expect(root).toContainText("سكر ناعم");
    await expect(root).toContainText("9,000.00");
    expect(added).toEqual([
      { item_id: "i1", unit_code: "carton", qty_milli: "10000", unit_price_minor: "90000" },
    ]);
    // السطر اليدوي لا يُقارن بأمر — لا «كما في الأمر» ولا «المطلوب»
    await expect(root).not.toContainText("كما في الأمر");
    await expect(root).not.toContainText("المطلوب 0");

    await page.getByRole("button", { name: "أزل", exact: true }).click();
    await expect.poll(() => removed).toEqual([{ line_id: "l1" }]);
    await expect(root).toContainText("أضف الأصناف كما في فاتورة المورد.");

    await form.getByLabel("الصنف").selectOption("i1");
    await form.getByLabel("وحدة الشراء").selectOption("carton");
    await form.getByLabel("الكمية").fill("10");
    await form.getByLabel("سعر الوحدة").fill("900");
    await form.getByRole("button", { name: "أضف صنفاً" }).click();
    await expect(root).toContainText("9,000.00");
    await page.getByLabel("رقم فاتورة المورد").fill("W-77");
    await page.getByRole("button", { name: /اعتمد باسم/ }).click();
    await expect(root).toHaveAttribute("data-state", "success");
    await expect(root).toContainText("تحرّك المخزون وتحرّكت الذمّة الآن.");
    await expect(page.getByTestId("pur-add-line")).toHaveCount(0);
  });

  test("السطر المكرّر يُرفض برسالته", async ({ page }) => {
    const current = doc({ lines: [LINE], total_minor: "900000" });
    await page.route(/\/api\/catalog\/items(\?.*)?$/, (route) =>
      route.fulfill(json(200, { items: ITEMS, total: 1, all_total: 1, groups: [], offset: 0 })),
    );
    await page.route("**/api/inventory/purchasing/documents/d9", (route) =>
      route.fulfill(json(200, { document: current })),
    );
    await page.route("**/api/inventory/purchasing/documents/d9/add_line", (route) =>
      route.fulfill(json(400, { detail: "line_exists", field: "item_id", extra: {} })),
    );
    await page.route(/\/api\/inventory\/purchasing\/orders(\?.*)?$/, (route) =>
      route.fulfill(json(200, list({ can_create: false, value_hidden: true }))),
    );
    await login(page, "/purchasing/documents/d9");
    const form = page.getByTestId("pur-add-line");
    await form.getByLabel("الصنف").selectOption("i1");
    await form.getByLabel("وحدة الشراء").selectOption("carton");
    await form.getByLabel("الكمية").fill("2");
    await form.getByRole("button", { name: "أضف صنفاً" }).click();
    await expect(form).toContainText("الصنف في المستند — عدّل كميته.");
  });

  test("PUR-07: أمين المخزن permission_denied، وبلا موردين empty بـ«مورد جديد»", async ({
    browser,
  }) => {
    for (const [body, state, text] of [
      [
        list({ can_create: false, value_hidden: true }),
        "permission_denied",
        "الاعتماد للمالك والمحاسب",
      ],
      [list({ suppliers: [] }), "empty", "لا موردين"],
    ] as const) {
      const page = await browser.newPage();
      await page.route(/\/api\/inventory\/purchasing\/orders(\?.*)?$/, (route) =>
        route.fulfill(json(200, body)),
      );
      await login(page, "/purchasing/documents/new");
      const root = page.locator('[data-screen="PUR-07"]');
      await expect(root).toHaveAttribute("data-state", state);
      await expect(root).toContainText(text);
      await page.close();
    }
  });
});
