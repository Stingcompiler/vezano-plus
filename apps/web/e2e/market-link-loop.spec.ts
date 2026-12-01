import { expect, type Page, test } from "@playwright/test";

import { expectFrame } from "./frame-match";
import { navTo } from "./nav";

/**
 * السوق — المرحلة ٢ «إغلاق حلقة الربط» (0005 §٣٠٣):
 * - M-01 (د-١): ORD-09 فعل واحد «سجّل الاستلام وأدخل المخزون» بمعاينة أثر LINK-03 حين تكتمل الشروط،
 *   وإلا الخطوة الناقصة بزرّها؛
 * - M-02: LINK-06 «طلبات ربط من عملائك» قبولاً ورفضاً بسبب؛
 * - M-12: LINK-00 «الربط بالدفتر» يجمع LINK-01…05 من التنقل؛
 * - M-06 (د-٢): ORD-13 خيار «سجّل الدفع في دفترك أيضاً (سند صرف)» صريح لا افتراضي.
 * النصوص الجديدة تنتظر الاعتماد — تُفحص بـ`toContainText` لا `fromFrame` (0005 §١٦٩).
 */
const json = (status: number, body: unknown) => ({ status, json: body });

const ORDER = (o: Record<string, unknown> = {}) => ({
  id: "po1",
  op_id: "op1",
  number: 2041,
  number_label: "PO-2041",
  kind: "order",
  kind_label: "طلب",
  status: "preparing",
  status_label: "قيد التجهيز",
  version: 3,
  supplier_tenant_id: "t2",
  supplier_name: "مخزن البركة — تجريبي",
  buyer_name: "بقالة النيل — تجريبي",
  currency: "SDG",
  lines: [],
  lines_count: 1,
  total_minor: "",
  delivery_to: "الفرع الرئيسي",
  fees_label: "",
  note: "",
  response_hours: 72,
  deadline_at: "2026-09-22T10:00:00Z",
  sent_at: "2026-09-10T10:00:00Z",
  updated_at: "2026-09-12T10:00:00Z",
  responsibilities: [],
  no_reply: false,
  near_deadline: false,
  remaining_hours: 0,
  content_line: "",
  buyer_step: "",
  supplier_step: "",
  flagged: false,
  list_status_label: "مشحون",
  shipped_percent: 100,
  remaining_cancelled: false,
  cancel_reason: "",
  paid_minor: "0",
  ...o,
});

const LEDGER = (o: Record<string, unknown> = {}) => ({
  m3: true,
  supplier_linked: true,
  can_convert: true,
  one_step: true,
  missing: "",
  party_name: "مخزن البركة",
  branch_name: "فرع بحري",
  lines: [
    {
      offer_id: "o1",
      offer_name: "سكر أبيض",
      supplier_unit: "كرتونة",
      item_name: "سكر أبيض",
      unit_name: "كيس 1كغ",
      factor_milli: "12000",
      price_minor: "118000",
    },
  ],
  unmapped: [],
  ...o,
});

const RECEIVE = (ledger: Record<string, unknown>) => ({
  order: ORDER(),
  shipment: {
    id: "sh2",
    number: 2,
    ref_label: "SH-02",
    shipped_at: "2026-09-12T08:00:00Z",
    received_at: "",
    received_lines: [],
    dispute_opened: false,
  },
  pending_shipments: ["SH-02"],
  lines: [
    {
      offer_id: "o1",
      public_name: "سكر أبيض",
      pack_label: "كرتونة 12×1كغ",
      unit_name: "كرتونة",
      requested: 10,
      confirmed: 8,
      shipped_in_this: 8,
      received_before: 0,
      shipped_total: 8,
      price_minor: "118000",
    },
  ],
  ledger,
});

const AFTER = (posted: unknown) => ({
  order: ORDER({ status: "received", status_label: "استُلم" }),
  side: "buyer",
  versions: [],
  events: [],
  agreed_version: 3,
  latest_version: 3,
  conflict: false,
  partial: false,
  ladder: [],
  received_value_minor: String(7 * 118000),
  gap_value_minor: "118000",
  ladder_rule: "",
  received: "SH-02",
  shipment_id: "sh2",
  gap: 1,
  dispute_opened: false,
  ledger: {
    m3: true,
    supplier_linked: true,
    shipments: [{ shipment_id: "sh2", ref_label: "SH-02", local_number: "PD-12" }],
  },
  posted,
});

async function login(page: Page, next: string, urlRe: RegExp) {
  await page.route("**/api/auth/account/login", (route) =>
    route.fulfill(
      json(200, { access: "a", refresh: "r", session_id: "s", tenant_id: "t1", user_id: "u1" }),
    ),
  );
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel("رقم الهاتف أو البريد").fill("owner@sting.example");
  await page.getByLabel("كلمة المرور").fill("sting-demo-2026");
  await page.getByRole("button", { name: "دخول" }).click();
  await expect(page).toHaveURL(urlRe);
}

test.describe("ORD-09 الاستلام بفعل واحد (M-01)", () => {
  test("مربوط ومطابَق: المعاينة ثم «سجّل الاستلام وأدخل المخزون» ← مستند الشراء", async ({
    page,
  }, info) => {
    const posted: Record<string, unknown>[] = [];
    await page.route(/\/api\/market\/orders\/po1\/receive(\?.*)?$/, (route) => {
      if (route.request().method() === "GET") return route.fulfill(json(200, RECEIVE(LEDGER())));
      posted.push(route.request().postDataJSON() as Record<string, unknown>);
      return route.fulfill(json(200, AFTER({ converted: true, code: "", local_number: "PD-12" })));
    });
    await login(page, "/market/orders/po1/receive", /\/market\/orders\/po1\/receive$/);
    const root = page.locator('[data-screen="ORD-09"]');
    await expect(root).toContainText("ما يكتبه هذا الإجراء في دفترك:");
    await expect(root).toContainText(
      "إدخال مخزون بالكميات المستلمة فعلاً، وذمة للمورد بقيمة المستلم وحده. المشحون غير المستلم لا يُخصم من مخزونك ولا يُحتسب عليك.",
    );
    await expect(root).not.toContainText("يسجّل في السوق ما استلمته فعلاً وما رفضته.");
    await page.getByLabel("مستلم فعلاً — سكر أبيض").fill("7");
    await page.getByLabel("سبب الفارق — سكر أبيض").fill("كرتونة تالفة");
    // معاينة LINK-03 نفسها بالعدّ المكتوب: 7 كراتين × 12 = 84 كيساً، والذمّة 7 × 1,180.00
    await expect(root).toContainText("معاينة الأثر قبل التحويل");
    await expect(root).toContainText("المخزون — فرع بحري");
    await expect(root).toContainText("سكر أبيض · 84 كيس 1كغ (7 كرتونة × 12)");
    await expect(root).toContainText("8,260.00");
    await expect(root).toContainText("لا سداد");
    await expectFrame(page, info, {
      screenId: "ORD-09",
      state: "partial",
      texts: ["سجّل الاستلام وأدخل المخزون", "مستند استلام جديد في دفترك", "ما لا يحدث"],
    });
    await expect(page.getByRole("button", { name: "تسجيل الاستلام دون خلاف" })).toHaveCount(0);
    await page.getByRole("button", { name: "سجّل الاستلام وأدخل المخزون" }).click();
    await expect(root).toHaveAttribute("data-state", "success");
    await expect(root).toContainText("سُجّل الاستلام ودخل المخزون. SH-02");
    await expect(root).toContainText("مستند الشراء: PD-12");
    await expect(root).toContainText("تُقيَّد قيمة ما استُلم فقط.");
    await expect(page.getByRole("button", { name: "أدخِل المخزون الآن" })).toHaveCount(0);
    expect(posted[0]).toMatchObject({ post_to_ledger: true, open_dispute: false });
  });

  test("مربوط بلا مطابقة: يُعلن أنه في السوق وحده وزرّ «طابق الأصناف»", async ({ page }, info) => {
    const posted: Record<string, unknown>[] = [];
    const ledger = LEDGER({
      one_step: false,
      missing: "mapping",
      lines: [],
      unmapped: [{ offer_id: "o1", name: "سكر أبيض", unit_name: "كرتونة" }],
    });
    await page.route(/\/api\/market\/orders\/po1\/receive(\?.*)?$/, (route) => {
      if (route.request().method() === "GET") return route.fulfill(json(200, RECEIVE(ledger)));
      posted.push(route.request().postDataJSON() as Record<string, unknown>);
      return route.fulfill(json(200, AFTER(null)));
    });
    await login(page, "/market/orders/po1/receive", /\/market\/orders\/po1\/receive$/);
    const root = page.locator('[data-screen="ORD-09"]');
    await expect(root).toContainText("ما يكتبه هذا الإجراء:");
    await expect(root).toContainText("يسجّل في السوق ما استلمته فعلاً وما رفضته.");
    await expect(root).toContainText("الاستلام فيه صنف لم يُطابَق بعد، فلا يُعرف أيّ مخزون يدخل.");
    await expect(root).toContainText("سكر أبيض");
    await expectFrame(page, info, {
      screenId: "ORD-09",
      state: "ready",
      texts: ["طابق الأصناف", "تسجيل الاستلام"],
    });
    await expect(page.getByRole("button", { name: "سجّل الاستلام وأدخل المخزون" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "تحويل الاستلام إلى مستند مخزني" })).toHaveCount(
      0,
    );
    await page.getByRole("button", { name: "تسجيل الاستلام", exact: true }).click();
    await expect(root).toHaveAttribute("data-state", "success");
    await expect(root).toContainText("سُجّل الاستلام في السوق. لم يدخل المخزون بعد.");
    expect(posted[0]).toMatchObject({ post_to_ledger: false });
  });
});

const REQ = (o: Record<string, unknown> = {}) => ({
  id: "l1",
  party_id: "p1",
  party_name: "مخزن البركة",
  counterparty_tenant_id: "t2",
  counterparty_name: "مخزن البركة — تجريبي",
  status: "requested",
  status_label: "بانتظار موافقة المنشأة",
  requested_by_name: "سالم",
  requested_at: "2026-11-30T10:00:00Z",
  decided_at: "",
  decided_by_name: "",
  note: "",
  requester_tenant_id: "t1",
  requester_name: "بقالة النيل",
  ...o,
});

test.describe("LINK-06 طلبات ربط من عملائك (M-02)", () => {
  test("empty ← ready ← validation_error ← success (رفض بسبب) ← conflict", async ({
    page,
  }, info) => {
    let requests: Record<string, unknown>[] = [];
    const posted: { url: string; body: unknown }[] = [];
    await page.route(/\/api\/market\/link\/incoming$/, (route) =>
      route.fulfill(
        json(200, {
          state: "ready",
          can_decide: true,
          requests,
          pending_count: requests.filter((r) => r.status === "requested").length,
        }),
      ),
    );
    await page.route(/\/api\/market\/link\/incoming\/l\d\/(accept|reject)$/, (route) => {
      const url = route.request().url();
      posted.push({ url, body: route.request().postDataJSON() });
      if (url.includes("/l2/"))
        return route.fulfill(json(400, { detail: "already_decided", field: "status" }));
      const reject = url.endsWith("/reject");
      const done = REQ({
        status: reject ? "rejected" : "accepted",
        status_label: reject ? "رُفض" : "مربوط",
        decided_by_name: "المالك",
        decided_at: "2026-12-01T09:00:00Z",
        note: reject ? "لا نتعامل مع هذا الفرع" : "",
      });
      requests = requests.map((r) => (r.id === "l1" ? done : r));
      return route.fulfill(json(200, { link: done }));
    });
    await login(page, "/market/link/incoming", /\/market\/link\/incoming$/);
    const root = page.locator('[data-screen="LINK-06"]');
    await expectFrame(page, info, {
      screenId: "LINK-06",
      state: "empty",
      texts: ["طلبات ربط من عملائك", "لا طلبات ربط"],
    });
    await expect(root).toContainText("حين يطلب محلّ ربط دفتره بمنشأتك يظهر طلبه هنا ويصلك إشعار.");
    requests = [REQ(), REQ({ id: "l2", requester_name: "سوبرماركت الواحة" })];
    await page.reload();
    await login(page, "/market/link/incoming", /\/market\/link\/incoming$/);
    await expectFrame(page, info, {
      screenId: "LINK-06",
      state: "ready",
      texts: ["بقالة النيل", "يربط بمنشأتك المورّد «مخزن البركة» في دفتره.", "اقبل الربط", "ارفض"],
    });
    // الرفض بلا سبب لا يُرسل
    const first = root.locator("li", { hasText: "بقالة النيل" });
    await first.getByRole("button", { name: "ارفض" }).click();
    await expect(root).toHaveAttribute("data-state", "validation_error");
    await expect(first).toContainText("اكتب سبب الرفض.");
    expect(posted).toHaveLength(0);
    await first.getByLabel("سبب الرفض — يراه المحل").fill("لا نتعامل مع هذا الفرع");
    await first.getByRole("button", { name: "ارفض" }).click();
    await expect(root).toHaveAttribute("data-state", "success");
    await expect(root).toContainText("رُفض الطلب");
    await expect(root).toContainText("يرى بقالة النيل سببك في شاشة الربط عنده.");
    await expect(root).toContainText("طلبات حُسمت");
    await expect(root).toContainText("لا نتعامل مع هذا الفرع");
    expect(posted[0]?.url).toMatch(/\/l1\/reject$/);
    expect(posted[0]?.body).toEqual({ reason: "لا نتعامل مع هذا الفرع" });
    // طلب حسمه غيرك قبلك
    await root
      .locator("li", { hasText: "سوبرماركت الواحة" })
      .getByRole("button", { name: "اقبل الربط" })
      .click();
    await expectFrame(page, info, {
      screenId: "LINK-06",
      state: "conflict",
      texts: ["حُسم هذا الطلب من قبل", "لم يتغيّر شيء بضغطك. القائمة محدَّثة."],
    });
  });

  test("permission_denied للموظف، ومدخل «السوق — البيع» في التنقل", async ({ page }, info) => {
    await page.route(/\/api\/market\/link\/incoming$/, (route) =>
      route.fulfill(
        json(200, { state: "ready", can_decide: false, requests: [REQ()], pending_count: 1 }),
      ),
    );
    await page.route(/\/api\/market\/link\/parties$/, (route) =>
      route.fulfill(json(200, { state: "ready", can_link: true, parties: [], linked_count: 0 })),
    );
    await login(page, "/market/link", /\/market\/link$/);
    await navTo(page, "طلبات ربط من عملائك");
    await expect(page).toHaveURL(/\/market\/link\/incoming$/);
    await expectFrame(page, info, {
      screenId: "LINK-06",
      state: "permission_denied",
      texts: ["القرار للمالك", "قبول الربط أو رفضه قرار مالك المنشأة."],
    });
    await expect(page.getByRole("button", { name: "اقبل الربط" })).toHaveCount(0);
  });
});

test.describe("LINK-00 الربط بالدفتر (M-12)", () => {
  test("ready: خمس خطوات بترتيبها، والبند تحت «السوق — الشراء» يفتح LINK-01", async ({
    page,
  }, info) => {
    await page.route(/\/api\/market\/link\/parties$/, (route) =>
      route.fulfill(
        json(200, {
          state: "ready",
          can_link: true,
          parties: [
            {
              party_id: "p1",
              party_name: "مخزن البركة",
              created_at: "2026-03-12T10:00:00Z",
              documents: 2,
              balance_minor: "0",
              link: null,
              rejected: {
                id: "l1",
                party_id: "p1",
                party_name: "مخزن البركة",
                counterparty_tenant_id: "t2",
                counterparty_name: "مخزن البركة — تجريبي",
                status: "rejected",
                status_label: "رُفض",
                requested_by_name: "سالم",
                requested_at: "2026-11-30T10:00:00Z",
                decided_at: "2026-12-01T09:00:00Z",
                decided_by_name: "المالك",
                note: "لا نتعامل مع هذا الفرع",
              },
            },
          ],
          linked_count: 0,
        }),
      ),
    );
    await login(page, "/market/link/parties", /\/market\/link\/parties$/);
    await navTo(page, "الربط بالدفتر");
    await expect(page).toHaveURL(/\/market\/link$/);
    await expectFrame(page, info, {
      screenId: "LINK-00",
      state: "ready",
      texts: [
        "الربط بالدفتر",
        "ربط الموردين بمنشآتهم",
        "مطابقة الأصناف",
        "تحويل الاستلام إلى مستند",
        "المستندات والفروق",
        "المرتجعات إلى مستند عكسي",
      ],
    });
    const root = page.locator('[data-screen="LINK-00"]');
    await expect(root).toContainText("مربوط 0 من 1");
    await page.getByRole("button", { name: /ربط الموردين بمنشآتهم/ }).click();
    await expect(page).toHaveURL(/\/market\/link\/parties$/);
    // الرفض بسببه يراه طالب الربط
    await expect(page.locator('[data-screen="LINK-01"]')).toContainText(
      "رفضت مخزن البركة — تجريبي الطلب: لا نتعامل مع هذا الفرع",
    );
  });

  test("phase_locked: المرحلة لم تُفتح", async ({ page }, info) => {
    await page.route(/\/api\/market\/link\/parties$/, (route) =>
      route.fulfill(
        json(200, { state: "phase_locked", can_link: true, parties: [], linked_count: 0 }),
      ),
    );
    await login(page, "/market/link", /\/market\/link$/);
    await expectFrame(page, info, {
      screenId: "LINK-00",
      state: "phase_locked",
      texts: ["مرحلة الربط لم تُفتح بعد"],
    });
  });
});

const PAY = (o: Record<string, unknown> = {}) => ({
  id: "pay1",
  number: 1,
  ref_label: "PAY-1",
  amount_minor: "826000",
  transfer_ref: "TRX-1",
  transferred_on: "2026-11-30",
  allocations: [],
  evidence_name: "",
  note: "",
  status: "recorded",
  status_label: "مسجَّل — غير مطابق",
  uploaded_at: new Date().toISOString(),
  matched_at: "",
  matched_by_name: "",
  decision_note: "",
  reminded_at: "",
  hours_since_upload: 0,
  stale: false,
  ledger_receipt_number: "",
  ...o,
});

const PAYMENTS = (payments: unknown[], o: Record<string, unknown> = {}) => ({
  order: ORDER({ status: "received", status_label: "استُلم" }),
  side: "buyer",
  payments,
  due_minor: "826000",
  paid_minor: "0",
  open_orders: [],
  stale_hours: 24,
  ledger: { available: true, missing: "", party_name: "مخزن البركة" },
  ...o,
});

test.describe("ORD-13 سند صرف باختيار صريح (M-06)", () => {
  test("الخيار مطفأ افتراضياً؛ تشغيله يُرسل record_in_ledger ويظهر رقم السند", async ({
    page,
  }, info) => {
    const posted: Record<string, unknown>[] = [];
    let rows: unknown[] = [];
    await page.route(/\/api\/market\/orders\/po1\/payments$/, (route) => {
      if (route.request().method() === "GET") return route.fulfill(json(200, PAYMENTS(rows)));
      const b = route.request().postDataJSON() as Record<string, unknown>;
      posted.push(b);
      const created = PAY({
        ledger_receipt_number: b.record_in_ledger ? "MKT-PAY-1" : "",
      });
      rows = [created];
      return route.fulfill(json(201, { ...PAYMENTS(rows), created }));
    });
    await login(page, "/market/orders/po1/payment", /\/market\/orders\/po1\/payment$/);
    const root = page.locator('[data-screen="ORD-13"]');
    const toggle = page.getByRole("switch", { name: /سجّل الدفع في دفترك أيضاً \(سند صرف\)/ });
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();
    await expect(root).toContainText("سند صرف إلى مخزن البركة بالمبلغ والمرجع نفسيهما");
    await expectFrame(page, info, {
      screenId: "ORD-13",
      state: "ready",
      texts: ["سجّل الدفع في دفترك أيضاً (سند صرف)"],
    });
    await toggle.click();
    await expect(root).toContainText("التحويل الصادر يخفّض ما له علينا فوراً — أرسلته أنت.");
    await page.getByLabel("مرجع التحويل").fill("TRX-1");
    await page.getByRole("button", { name: "ارفع الإيصال — مسجَّل لا مسدَّد" }).click();
    await expect(root).toContainText("سند صرف MKT-PAY-1");
    expect(posted[0]).toMatchObject({
      amount_minor: "826000",
      transfer_ref: "TRX-1",
      record_in_ledger: true,
    });
  });

  test("بلا ربط لا خيار؛ ومرجع مستعمل في سند آخر يُرفض بلا إيصال", async ({ page }) => {
    await page.route(/\/api\/market\/orders\/po1\/payments$/, (route) => {
      if (route.request().method() === "GET")
        return route.fulfill(
          json(
            200,
            PAYMENTS([], { ledger: { available: false, missing: "link", party_name: "" } }),
          ),
        );
      return route.fulfill(
        json(400, { detail: "ledger_reference_used", field: "record_in_ledger" }),
      );
    });
    await login(page, "/market/orders/po1/payment", /\/market\/orders\/po1\/payment$/);
    const root = page.locator('[data-screen="ORD-13"]');
    await expect(root).toContainText("إيصال مرفوع بحالته");
    await expect(page.getByRole("switch", { name: /سند صرف/ })).toHaveCount(0);
    await page.getByLabel("مرجع التحويل").fill("TRX-3");
    await page.getByRole("button", { name: "ارفع الإيصال — مسجَّل لا مسدَّد" }).click();
    await expect(root).toContainText(
      "مرجع التحويل مستعمل في سند آخر في دفترك — لم يُسجَّل الإيصال ولا السند.",
    );
  });
});
