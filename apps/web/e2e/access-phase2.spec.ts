import { expect, type Page, test } from "@playwright/test";

import { openSeedPage } from "./seed-page";

/**
 * مراجعة المنشأة 2026-11-22 — المرحلة ٢ «الخادم يحكم العمليات المرفوعة» (O-03؛ د-٢؛ 0005 §٢٩٧):
 * ORG-12 «عمليات فوق الصلاحية» — من وماذا ودوره والصلاحية وحدّها والمبلغ، و«اطّلعت» بملاحظة؛ ومنفّذ
 * العملية لا يطّلع على وسمه؛ وحالات المنع والفراغ والخطأ. النصوص جديدة تنتظر الاعتماد — تُفحص
 * بـ`toContainText` لا `fromFrame` (0005 §١٦٩).
 */
const json = (status: number, body: unknown) => ({ status, json: body });

async function login(page: Page, next: string) {
  await page.route("**/api/auth/account/login", (route) =>
    route.fulfill(
      json(200, { access: "a", refresh: "r", session_id: "s", tenant_id: "t1", user_id: "u1" }),
    ),
  );
  await page.route("**/api/devices/verifiers", (route) => route.fulfill(json(403, {})));
  await openSeedPage(page);
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel("رقم الهاتف أو البريد").fill("owner@sting.example");
  await page.getByLabel("كلمة المرور").fill("sting-demo-2026");
  await page.getByRole("button", { name: "دخول" }).click();
  await expect(page).toHaveURL(new RegExp(`${next.replace(/[/?]/g, (c) => `\\${c}`)}$`));
}

const NOW = () => new Date().toISOString();

function saleMembers(total: string) {
  return [
    {
      entity: "sales.Sale",
      id: "s1",
      payload: { sale_id: "s1", invoice_number: "INV-KRT-A2-26-000042", total_minor: total },
    },
    {
      entity: "sales.Payment",
      id: "p1",
      payload: { payment_id: "p1", sale_id: "s1", method: "cash", amount_minor: total },
    },
  ];
}

function flag(over: { readonly id: string } & Record<string, unknown>) {
  return {
    operation_id: `op-${over.id}`,
    kind: "sale",
    members: saleMembers("25000"),
    permission: "sell",
    permission_label: "البيع وإصدار الفاتورة",
    reason: "role_forbidden",
    cell_value: "no",
    limit_minor: null,
    amount_minor: "25000",
    executor_name: "حسن",
    role_code: "storekeeper",
    role_name: "أمين مخزن",
    branch_name: "الفرع الرئيسي",
    device_name: "جهاز المخزن",
    occurred_at: NOW(),
    received_at: NOW(),
    acknowledged_at: "",
    acknowledged_by_name: "",
    acknowledge_note: "",
    can_acknowledge: true,
    ...over,
  };
}

test.describe("ORG-12 عمليات فوق الصلاحية", () => {
  test("من وماذا ودوره والحدّ والمبلغ، و«اطّلعت» بملاحظة", async ({ page }) => {
    const posted: { url: string; body: { note: string } }[] = [];
    let items = [
      flag({ id: "f1" }),
      flag({
        id: "f2",
        kind: "sale_return",
        members: [
          {
            entity: "sales.SaleReturn",
            id: "r1",
            payload: {
              return_id: "r1",
              return_number: "RET-KRT-A2-26-000007",
              total_minor: "60000",
            },
          },
        ],
        permission: "refund",
        permission_label: "مرتجع",
        reason: "over_limit",
        cell_value: "limit",
        limit_minor: "50000",
        amount_minor: "60000",
        executor_name: "سالم",
        role_code: "cashier",
        role_name: "كاشير",
      }),
      flag({ id: "f3", executor_name: "عمر", role_name: "مدير فرع", can_acknowledge: false }),
    ];
    await page.route("**/api/sync/flags", (route) =>
      route.fulfill(json(200, { can_review: true, items, as_of: NOW() })),
    );
    await page.route(/\/api\/sync\/flags\/[\w-]+\/acknowledge$/, (route) => {
      const body = JSON.parse(route.request().postData() ?? "{}") as { note: string };
      posted.push({ url: route.request().url(), body });
      const id = route.request().url().split("/").slice(-2)[0];
      const done = items.find((i) => i.id === id)!;
      items = items.filter((i) => i.id !== id);
      return route.fulfill(
        json(200, { item: { ...done, acknowledged_by_name: "ندى", can_acknowledge: false } }),
      );
    });
    await login(page, "/org/flags");
    const root = page.locator('[data-screen="ORG-12"]');
    await expect(root).toHaveAttribute("data-state", "ready");
    await expect(root).toContainText(
      "قُبلت لأن الجهاز عمل بلا اتصال. لا يُحذف شيء، واطّلاعك يُسجَّل في سجل التدقيق.",
    );

    const sale = root.locator("li", { hasText: "عملية فوق صلاحية حسن — تنتظر قرارك" });
    await expect(sale).toContainText("فاتورة — بيع نقدي");
    await expect(sale).toContainText("أمين مخزن · الفرع الرئيسي · جهاز المخزن");
    await expect(sale).toContainText("الصلاحية: البيع وإصدار الفاتورة — لا. ليست من صلاحية دوره.");
    await expect(sale).toContainText("المبلغ 250.00");
    // الأرقام لاتينية داخل mono
    await expect(sale.locator(".sting-mono", { hasText: "INV-KRT-A2-26-000042" })).toBeVisible();

    const refund = root.locator("li", { hasText: "عملية فوق صلاحية سالم" });
    await expect(refund).toContainText("الصلاحية: مرتجع — حتى 500.00. فوق حدّ دوره.");
    await expect(refund).toContainText("المبلغ 600.00 · الحدّ 500.00");

    const own = root.locator("li", { hasText: "عملية فوق صلاحية عمر" });
    await expect(own).toContainText("عمليتك — يطّلع عليها غيرك.");
    await expect(own.getByRole("button", { name: "اطّلعت" })).toHaveCount(0);

    await sale.getByLabel("ملاحظة (اختياري)").fill("جرّبها في التدريب");
    const ack = sale.getByRole("button", { name: "اطّلعت" });
    expect((await ack.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await ack.click();
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0]?.url).toContain("/api/sync/flags/f1/acknowledge");
    expect(posted[0]?.body).toEqual({ note: "جرّبها في التدريب" });
    await expect(root).toContainText("اطّلعتَ · عملية فوق صلاحية حسن");
    await expect(root.locator("li", { hasText: "عملية فوق صلاحية حسن" })).toHaveCount(0);
  });

  test("بلا دور في الفرع", async ({ page }) => {
    await page.route("**/api/sync/flags", (route) =>
      route.fulfill(
        json(200, {
          can_review: true,
          items: [flag({ id: "f9", role_code: "", role_name: "", cell_value: "" })],
          as_of: NOW(),
        }),
      ),
    );
    await login(page, "/org/flags");
    const root = page.locator('[data-screen="ORG-12"]');
    await expect(root).toContainText("بلا دور في الفرع · الفرع الرئيسي");
    await expect(root).toContainText("الصلاحية: البيع وإصدار الفاتورة. لا دور له في هذا الفرع.");
  });

  for (const [mode, state, texts] of [
    [
      "denied",
      "permission_denied",
      ["العمليات فوق الصلاحية للمالك", "يراها المالك ومن منحه «مراجعة تعارض وحجر»."],
    ],
    [
      "empty",
      "empty",
      ["لا عمليات فوق الصلاحية", "كل ما رُفع من الأجهزة ضمن صلاحيات أدوار منفّذيه."],
    ],
    ["error", "server_error", ["تعذّر جلب العمليات", "لم يتغيّر شيء. أعد المحاولة بعد قليل."]],
  ] as const) {
    test(`حالة ${state}`, async ({ page }) => {
      await page.route("**/api/sync/flags", (route) =>
        mode === "error"
          ? route.fulfill(json(500, {}))
          : route.fulfill(json(200, { can_review: mode === "empty", items: [], as_of: NOW() })),
      );
      await login(page, "/org/flags");
      const root = page.locator('[data-screen="ORG-12"]');
      await expect(root).toHaveAttribute("data-state", state);
      for (const t of texts) await expect(root).toContainText(t);
    });
  }
});
