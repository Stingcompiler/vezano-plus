import { expect, type Page, test } from "@playwright/test";

import { openSeedPage } from "./seed-page";

/**
 * مراجعة البيع 2026-11-22 — المرحلة ٣ «التحويل البنكي والفواتير» (0005 §٢٩٦):
 * - S-07: شريحة «تحويل» (POS-14) بمرجع لازم؛ الإيصال «تحويل بنكي · المرجع» بلا «غير مطابق»؛ عمود
 *   «تحويل» في القائمة وحقله في التفاصيل؛ تحويلات البيع في PTY-10 مع السندات؛ تحويلات الوردية عند
 *   الإقفال بجانب النقد.
 * - S-15: البحث برقم الفاتورة أو اسم العميل، والمدى المخصّص، وسطر «خصم» في التفاصيل.
 * - S-16: الإيصال بالمستلَم والباقي والكاشير والفرع (وثيقة المرتجع في `pos-return.spec.ts`).
 * النصوص جديدة تنتظر الاعتماد — تُفحص بـ`toContainText` لا `fromFrame` (0005 §١٦٩).
 */
const json = (status: number, body: unknown) => ({ status, json: body });

interface SeedOpts {
  /** بيع بتحويل محفوظ على الجهاز في الوردية المفتوحة (240.00، المرجع BNK-77). */
  readonly bankSale?: boolean;
}

async function seed(page: Page, o: SeedOpts = {}) {
  await openSeedPage(page);
  await page.evaluate(
    async ({ openedAt, bankSale }) => {
      const req = indexedDB.open("sting-bootstrap");
      const db = await new Promise<IDBDatabase>((res, rej) => {
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(new Error(String(req.error)));
      });
      await new Promise<void>((res) => {
        const tx = db.transaction(["meta", "projections", "operations"], "readwrite");
        const meta = tx.objectStore("meta");
        const proj = tx.objectStore("projections");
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
            roleCode: "cashier",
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
                unit_price_minor: "24000",
              },
            ],
            updated_at: openedAt,
          }),
        });
        meta.put({
          key: "shift.open",
          value: JSON.stringify({ shift_id: "s1", opened_at: openedAt }),
        });
        proj.put({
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
            opening_float_minor: "1840000",
            business_date: openedAt.slice(0, 10),
            opened_at: openedAt,
            state: "open",
            closed_at: "",
            operation_id: "op-open-1",
          },
        });
        if (bankSale)
          proj.put({
            key: "entity:sales.Sale:sale-b",
            value: {
              id: "sale-b",
              invoice_number: "INV-KRT-A2-26-000041",
              shift_id: "s1",
              branch_id: "b1",
              device_id: "d1",
              user_id: "u1",
              user_name: "سميرة ع.",
              party_id: "",
              party_name: "",
              subtotal_minor: "24000",
              discount_minor: "0",
              total_minor: "24000",
              cash_minor: "0",
              bank_minor: "24000",
              credit_minor: "0",
              received_minor: "",
              change_minor: "",
              bank_reference: "BNK-77",
              lines: [],
              business_date: openedAt.slice(0, 10),
              occurred_at: openedAt,
              operation_id: "op-sale-b",
            },
          });
        tx.oncomplete = () => res();
      });
      db.close();
    },
    { openedAt: new Date().toISOString(), bankSale: o.bankSale ?? false },
  );
}

async function login(page: Page, next: string) {
  await page.route("**/api/auth/account/login", (route) =>
    route.fulfill(
      json(200, { access: "a", refresh: "r", session_id: "s", tenant_id: "t1", user_id: "u1" }),
    ),
  );
  await page.route("**/api/catalog/balances**", (route) =>
    route.fulfill(json(200, { branch_id: "b1", as_of: new Date().toISOString(), balances: [] })),
  );
  await page.route("**/api/shifts/s1", (route) => route.fulfill(json(200, { id: "s1" })));
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel("رقم الهاتف أو البريد").fill("cashier@sting.example");
  await page.getByLabel("كلمة المرور").fill("sting-demo-2026");
  await page.getByRole("button", { name: "دخول" }).click();
  await expect(page).toHaveURL(new RegExp(`${next.replace(/[/?]/g, (c) => `\\${c}`)}$`));
}

interface PushedOp {
  readonly kind: string;
  readonly members: { readonly entity: string; readonly payload: Record<string, unknown> }[];
}

function acceptPush(page: Page, seen: PushedOp[]) {
  return page.route("**/api/sync/push", (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as {
      operations: (PushedOp & { operation_id: string })[];
      request_id: string;
    };
    seen.push(...body.operations);
    return route.fulfill(
      json(200, {
        protocol_version: 1,
        sync_epoch: "epoch-A",
        request_id: body.request_id,
        results: body.operations.map((op) => ({
          operation_id: op.operation_id,
          status: "accepted",
          member_receipts: [],
        })),
        server_seq_high: "9",
      }),
    );
  });
}

const serverSale = (over: Record<string, unknown> = {}) => ({
  id: "srv-1",
  invoice_number: "INV-KRT-B1-26-000687",
  branch_id: "b1",
  device_id: "d2",
  device_name: "كاشير 1",
  shift_id: "s9",
  user_name: "منى",
  party_id: "",
  party_name: "",
  subtotal_minor: "1640000",
  discount_minor: "0",
  exceeds_discount_cap: false,
  total_minor: "1640000",
  cash_minor: "0",
  bank_minor: "1640000",
  credit_minor: "0",
  business_date: new Date().toISOString().slice(0, 10),
  occurred_at: new Date().toISOString(),
  received_at: new Date().toISOString(),
  date_suspect: false,
  sync_state: "synced",
  ...over,
});

test.describe("S-07 التحويل البنكي", () => {
  test("POS-14: «تحويل» شريحة رابعة بمرجع لازم، والإيصال «تحويل بنكي · المرجع» بلا «غير مطابق»", async ({
    page,
  }) => {
    await seed(page);
    const pushed: PushedOp[] = [];
    await acceptPush(page, pushed);
    await login(page, "/pos/pay/bank");
    const root = page.locator('[data-screen="POS-14"]');
    await expect(root).toHaveAttribute("data-state", "ready");
    const chips = page.getByRole("group", { name: "وسيلة الدفع" });
    await expect(chips.getByRole("button")).toHaveText(["نقداً", "آجل", "تحويل", "مختلط"]);
    await expect(chips.getByRole("button", { name: "تحويل" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(root).toContainText("الدفع بتحويل");
    await expect(root).toContainText(
      "التحويل خارج الدرج. يظهر في «تحويلات تنتظر المطابقة» حتى يطابقه المالك من كشف البنك.",
    );
    await expect(root).toContainText("بلا عميل مسمّى: إن لم يصل التحويل يبقى المبلغ غير محصَّل.");
    const save = page.getByRole("button", { name: /حفظ البيع —/ });
    await expect(save).toBeDisabled();
    const ref = page.getByLabel("مرجع التحويل");
    await ref.fill("   ");
    await ref.blur();
    await expect(root).toHaveAttribute("data-state", "validation_error");
    await expect(root).toContainText("اكتب مرجع التحويل.");
    await ref.fill(" BNK-123 ");
    await save.click();
    await expect(root).toHaveAttribute("data-state", "success");
    await expect(root).toContainText("تحويل بنكي · المرجع");
    await expect(root).toContainText("BNK-123");
    const sale = pushed.find((o) => o.kind === "sale")!;
    const pays = sale.members.filter((m) => m.entity === "sales.Payment").map((m) => m.payload);
    expect(pays).toEqual([
      expect.objectContaining({ method: "bank", amount_minor: "24000", reference: "BNK-123" }),
    ]);

    await page.getByRole("button", { name: "طباعة الإيصال" }).click();
    const receipt = page.locator('[data-screen="POS-08"]');
    await expect(receipt).toContainText("تحويل بنكي");
    await expect(receipt).toContainText("· المرجع");
    await expect(receipt).toContainText("BNK-123");
    await expect(receipt).toContainText("الكاشير");
    await expect(receipt).toContainText("سميرة ع.");
    await expect(receipt).toContainText("الفرع");
    await expect(receipt).toContainText("الفرع الرئيسي");
    await expect(receipt).not.toContainText("غير مطابق");
  });

  test("SHIFT-04: تحويلات الوردية بجانب النقد قبل العدّ — والمتوقَّع يبقى محجوباً", async ({
    page,
  }) => {
    await seed(page, { bankSale: true });
    await login(page, "/shifts/close");
    const root = page.locator('[data-screen="SHIFT-04"]');
    await expect(root).toContainText("المتوقَّع محجوب.");
    const line = page.getByTestId("shift-transfers");
    await expect(line).toContainText("تحويلات الوردية");
    await expect(line).toContainText("240.00");
    await expect(line).toContainText("خارج الدرج — تُطابَق من كشف البنك.");
  });

  test("POS-09: عمود «تحويل» وفاتورة «بنكك» بمرجعها ووضع مطابقتها في التفاصيل", async ({
    page,
  }) => {
    await seed(page);
    await page.route(/\/api\/sales(\?.*)?$/, (route) =>
      route.fulfill(
        json(200, {
          scope: "branch",
          can_all_branches: true,
          can_totals: true,
          can_decide: true,
          role_name: "مالك",
          branch_name: "الفرع الرئيسي",
          branches: [],
          as_of: new Date().toISOString(),
          range: "today",
          from: "",
          to: "",
          q: "",
          rows: [serverSale()],
          totals: { count: 1, total_minor: "1640000" },
          last_sale_at: new Date().toISOString(),
        }),
      ),
    );
    await page.route(/\/api\/sales\/srv-1$/, (route) =>
      route.fulfill(
        json(200, {
          ...serverSale({ subtotal_minor: "1660000", discount_minor: "20000" }),
          discount_mode: "amount",
          discount_value: "20000",
          discount_reason: "عميل دائم",
          bank_reference: "BNK-88214",
          bank_state: "pending",
          branch_name: "الفرع الرئيسي",
          lines: [],
          payments: [],
          reversal: null,
          returns: [],
          kept_of: [],
        }),
      ),
    );
    await login(page, "/pos/invoices");
    const root = page.locator('[data-screen="POS-09"]');
    await expect(root.getByRole("columnheader", { name: "تحويل" })).toBeVisible();
    const row = root.getByRole("row", { name: /INV-KRT-B1-26-000687/ });
    await expect(row).toContainText("16,400.00");
    await row.getByRole("button", { name: "فتح" }).click();
    await expect(page).toHaveURL(/\/pos\/invoices\/srv-1$/);
    const detail = page.locator('[data-screen="POS-09"]');
    await expect(detail).toContainText("تحويل بنكي · المرجع");
    await expect(detail).toContainText("BNK-88214");
    await expect(detail).toContainText("ينتظر المطابقة");
    await expect(detail).toContainText("خصم");
    await expect(detail).toContainText("−200.00");
    await expect(detail).toContainText("عميل دائم");
  });

  test("PTY-10: تحويل البيع مع السندات — «مطابق» في البيع، والمرجع المكرّر معلَن", async ({
    page,
  }) => {
    await seed(page);
    const now = new Date().toISOString();
    let rows: Record<string, unknown>[] = [
      {
        id: "pay-1",
        source: "sale",
        sale_id: "srv-1",
        receipt_number: "INV-KRT-B1-26-000687",
        kind: "sale",
        party_id: "",
        party_name: "",
        amount_minor: "1640000",
        reference: "BNK-55",
        business_date: now.slice(0, 10),
        occurred_at: now,
        user_name: "منى",
        branch_name: "الخرطوم",
        reference_also_in: ["REC-KRT-A2-26-000003"],
      },
      {
        id: "pay-2",
        source: "sale",
        sale_id: "srv-2",
        receipt_number: "INV-KRT-B1-26-000688",
        kind: "sale",
        party_id: "p1",
        party_name: "أحمد الطيب",
        amount_minor: "500000",
        reference: "BNK-56",
        business_date: now.slice(0, 10),
        occurred_at: now,
        user_name: "منى",
        branch_name: "الخرطوم",
        reference_also_in: [],
      },
    ];
    await page.route(/\/api\/parties\/receipts\/unmatched$/, (route) =>
      route.fulfill(
        json(200, {
          rows,
          totals: { count: rows.length, receipts_minor: "0", sales_minor: "2140000" },
          computed_at: now,
        }),
      ),
    );
    await page.route(/\/api\/sales\/payments\/pay-1\/match$/, (route) => {
      rows = rows.filter((r) => r["id"] !== "pay-1");
      return route.fulfill(json(200, { payment: {}, sale_id: "srv-1", invoice_number: "x" }));
    });
    let lost: unknown = null;
    await page.route(/\/api\/sales\/payments\/pay-2\/not-arrived$/, (route) => {
      lost = JSON.parse(route.request().postData() ?? "{}");
      rows = [];
      return route.fulfill(json(200, { payment: {}, sale_id: "srv-2", invoice_number: "x" }));
    });
    await login(page, "/parties/receipts/matching");
    const root = page.locator('[data-screen="PTY-10"]');
    await expect(root).toHaveAttribute("data-state", "ready");
    await expect(root).toContainText("بيع بالتحويل · المرجع");
    await expect(root).toContainText("نقدي");
    await expect(root).toContainText("بيع بالتحويل ينتظر");
    await expect(root).toContainText("21,400.00");
    await expect(root).toContainText("⚠ المرجع نفسه في");
    await expect(root).toContainText("REC-KRT-A2-26-000003");

    await page.getByRole("button", { name: "مطابق" }).first().click();
    await expect(root).toContainText("طوبق — وصل المال");
    await expect(root).not.toContainText("BNK-55");

    await page.getByRole("button", { name: "لم يصل", exact: true }).click();
    await expect(root).toContainText("يُضاف المبلغ إلى ذمّة أحمد الطيب.");
    await page.getByRole("button", { name: "سجّل أنه لم يصل" }).click();
    await expect(root).toContainText("سُجّل أنه لم يصل");
    await expect(root).toContainText("· أُضيف المبلغ إلى ذمّة العميل.");
    await expect(root).toHaveAttribute("data-state", "empty");
    expect(lost).toEqual({ reason: "لم يصل التحويل إلى الحساب" });
  });
});

test.describe("S-15 البحث والمدى", () => {
  test("POS-09: البحث يرسل q في كل التواريخ، والمدى المخصّص يرسل من وإلى ويرفض المعكوس", async ({
    page,
  }) => {
    await seed(page);
    const seen: URL[] = [];
    await page.route(/\/api\/sales(\?.*)?$/, (route) => {
      const url = new URL(route.request().url());
      seen.push(url);
      const q = url.searchParams.get("q") ?? "";
      return route.fulfill(
        json(200, {
          scope: "branch",
          can_all_branches: true,
          can_totals: true,
          can_decide: false,
          role_name: "مالك",
          branch_name: "الفرع الرئيسي",
          branches: [],
          as_of: new Date().toISOString(),
          range: url.searchParams.get("range") ?? "today",
          from: url.searchParams.get("from") ?? "",
          to: url.searchParams.get("to") ?? "",
          q,
          rows: q
            ? [
                serverSale({
                  id: "old",
                  invoice_number: "INV-OLD-77",
                  party_name: "سلمى عثمان",
                  occurred_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
                  bank_minor: "0",
                  credit_minor: "1640000",
                }),
              ]
            : [],
          totals: { count: q ? 1 : 0, total_minor: q ? "1640000" : "0" },
          last_sale_at: "",
        }),
      );
    });
    await login(page, "/pos/invoices");
    const root = page.locator('[data-screen="POS-09"]');
    await expect(root).toContainText("يبحث في كل التواريخ ما لم تختر مدى مخصّصاً.");
    await page.getByLabel("بحث برقم الفاتورة أو اسم العميل").fill("سلمى");
    await expect(root).toContainText("INV-OLD-77");
    await expect(root).toContainText("سلمى عثمان");
    await expect(root).toContainText("إجمالي النتائج");
    expect(seen.some((u) => u.searchParams.get("q") === "سلمى")).toBe(true);

    await page.getByLabel("بحث برقم الفاتورة أو اسم العميل").fill("لا شيء");
    await page.getByRole("button", { name: "مدى مخصّص" }).click();
    await page.getByRole("textbox", { name: "من", exact: true }).fill("2026-11-20");
    await page.getByRole("textbox", { name: "إلى", exact: true }).fill("2026-11-10");
    await expect(root).toContainText("تاريخ البداية بعد النهاية.");
    await page.getByRole("textbox", { name: "إلى", exact: true }).fill("2026-11-25");
    await expect
      .poll(() =>
        seen.some(
          (u) =>
            u.searchParams.get("range") === "custom" &&
            u.searchParams.get("from") === "2026-11-20" &&
            u.searchParams.get("to") === "2026-11-25",
        ),
      )
      .toBe(true);
    // المعكوس لم يُرسَل
    expect(seen.some((u) => u.searchParams.get("to") === "2026-11-10")).toBe(false);
  });
});
