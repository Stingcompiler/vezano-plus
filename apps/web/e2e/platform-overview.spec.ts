import { expect, type Page, test } from "@playwright/test";

import { expectFrame } from "./frame-match";
import { goSection, landOnTenants } from "./platform-nav";

/**
 * PLT-00 (بأمر المالك 2026-09-21؛ 0005 §١٠٢) — النظرة العامة: عدّادات الاستحقاق والطوابير
 * والتشغيل بختم وقتها، «يحتاج انتباهاً»، وكل بطاقة تفتح شاشتها بمرشّحها. بلا إطار مرسوم → بلا `fromFrame`.
 */
const json = (status: number, body: unknown) => ({ status, json: body });

const tile = (
  key: string,
  label: string,
  value: number,
  note: string,
  href: string,
  tone: "ok" | "info" | "warn" | "danger",
) => ({ key, label, value, note, href, tone });

const OVERVIEW = {
  measured_at: new Date().toISOString(),
  tenants_total: 128,
  trial_renewals: { eligible: 4, paid: 1 },
  attention: 9,
  subscriptions: [
    tile("active", "اشتراكات سارية", 97, "اشتراك سارٍ", "/platform/tenants", "ok"),
    tile("trial", "تجريبي", 18, "مدة التجارب الجديدة 14 يوماً", "/platform/tenants", "info"),
    tile(
      "due14",
      "ينتهي خلال 14 يوماً",
      7,
      "يحتاج تذكيراً أو إثبات دفع",
      "/platform/tenants?filter=due14",
      "warn",
    ),
    tile(
      "late",
      "متأخرو السداد",
      4,
      "الدفتر لا يُحجب — الميزات المدفوعة تتوقف بعد المهلة",
      "/platform/tenants?filter=late",
      "warn",
    ),
    tile(
      "suspended",
      "موقوفون",
      2,
      "إيقاف من المشغّل بسبب مسجَّل",
      "/platform/tenants?filter=suspended",
      "danger",
    ),
  ],
  queues: [
    tile("proofs", "إثباتات دفع معلّقة", 3, "الاعتماد يمدّد شهراً", "/platform/proofs", "warn"),
    tile(
      "verifications",
      "طلبات تحقّق",
      1,
      "شارة هوية لا تزكية",
      "/platform/verifications",
      "warn",
    ),
    tile(
      "reports",
      "بلاغات قيد المراجعة",
      0,
      "تعليق النشر بمسار مسجَّل",
      "/platform/reports",
      "ok",
    ),
    tile("disputes", "خلافات مفتوحة", 1, "1 قرب حدّ التدخّل", "/platform/disputes", "danger"),
    tile("demo", "طلبات جولة تنتظر", 2, "1 لم يُتواصل معه بعد", "/platform/demo-requests", "warn"),
  ],
  technical: [
    tile(
      "sync_stuck",
      "تأخر ظهور الأجهزة",
      0,
      "منشآت غابت جلسات أجهزتها 3 أيام أو أكثر",
      "/platform/tenants?filter=sync_stuck",
      "ok",
    ),
    tile(
      "health",
      "مؤشرات صحة غير سليمة",
      0,
      "المزامنة والخادم — يغذّي صفحة الحالة",
      "/platform/health",
      "ok",
    ),
  ],
  rule: "أرقام من السجل لا من تخمين — كل بطاقة تفتح شاشتها. لا مبيعات ولا أسماء زبائن هنا.",
};

async function operatorLogin(page: Page) {
  await page.route("**/api/platform/login", (route) =>
    route.fulfill(
      json(200, { access: "op", refresh: "r", session_id: "s", display_name: "هدى — تشغيل" }),
    ),
  );
  await page.route(/\/api\/platform\/tenants(\?.*)?$/, (route) => {
    const f = new URL(route.request().url()).searchParams.get("filter") ?? "all";
    return route.fulfill(
      json(200, {
        tenants: [],
        total: 128,
        shown: 0,
        active_count: 97,
        filter: f,
        q: "",
        access_rule: "قراءة بيانات مستأجر تحتاج تذكرة دعم مفتوحة منه.",
        fetched_at: new Date().toISOString(),
      }),
    );
  });
  await page.goto("/platform/login");
  await page.getByLabel("بريد المشغّل").fill("ops.huda@sting.internal");
  await page.getByLabel("كلمة المرور").fill("very-secret-ops");
  await page.getByRole("button", { name: "دخول مساحة المشغّل" }).click();
  await landOnTenants(page);
}

test.describe("PLT-00", () => {
  test("فحص 2026-10-17 F07/VP11: درج الهاتف بزرّ إغلاق ظاهر في رأسه، والتركيز يعود إلى زرّ القائمة", async ({
    page,
  }) => {
    test.skip((page.viewportSize()?.width ?? 0) >= 834, "درج الهاتف وحده");
    await page.route("**/api/platform/overview", (route) => route.fulfill(json(200, OVERVIEW)));
    await operatorLogin(page);
    await page.locator(".c-frame--sidebar .c-frame__menu").click();
    await expect(page.locator(".c-frame--nav-open")).toHaveCount(1);
    const close = page.getByRole("button", { name: "إغلاق القائمة" });
    await expect(close).toBeVisible();
    await expect(close).toBeFocused();
    const box = await close.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    await close.click();
    await expect(page.locator(".c-frame--nav-open")).toHaveCount(0);
    await expect(page.locator(".c-frame--sidebar .c-frame__menu")).toBeFocused();
  });

  test("فحص 2026-10-17 VP01: الرابط المباشر يُستأنف من الـCookie، وبلا جلسة يعود إلى الدخول ثم إلى وجهته", async ({
    page,
  }) => {
    await page.route("**/api/platform/overview", (route) => route.fulfill(json(200, OVERVIEW)));
    await page.route(/\/api\/platform\/tenants(\?.*)?$/, (route) =>
      route.fulfill(
        json(200, {
          tenants: [],
          total: 1,
          shown: 0,
          active_count: 0,
          filter: "active",
          q: "",
          access_rule: "قراءة بيانات مستأجر تحتاج تذكرة دعم مفتوحة منه.",
          fetched_at: new Date().toISOString(),
        }),
      ),
    );
    let resumes = 0;
    await page.route("**/api/platform/resume", (route) => {
      resumes += 1;
      return route.fulfill(
        json(200, { access: "op2", refresh: "r2", session_id: "s", display_name: "هدى — تشغيل" }),
      );
    });
    await page.goto("/platform/tenants?filter=active");
    await expect(page.locator('[data-screen="PLT-02"]')).toBeVisible();
    expect(resumes).toBe(1);
    await expect(page).toHaveURL(/\/platform\/tenants\?filter=active$/);
    // بلا Cookie صالح: الدخول بوجهته، ثم العودة إليها بعد الدخول
    await page.unroute("**/api/platform/resume");
    let denied = 0;
    await page.route("**/api/platform/resume", (route) => {
      denied += 1;
      return route.fulfill(json(401, {}));
    });
    await page.route("**/api/platform/login", (route) =>
      route.fulfill(
        json(200, { access: "op", refresh: "r", session_id: "s", display_name: "هدى — تشغيل" }),
      ),
    );
    await page.goto("/platform/tenants?filter=active");
    await expect(page).toHaveURL(
      /\/platform\/login\?next=%2Fplatform%2Ftenants%3Ffilter%3Dactive$/,
    );
    await page.getByLabel("بريد المشغّل").fill("ops.huda@sting.internal");
    await page.getByLabel("كلمة المرور").fill("very-secret-ops");
    await page.getByRole("button", { name: "دخول مساحة المشغّل" }).click();
    // الشاشة نفسها لا العنوان وحده: كان الحاجز يستأنف ثانيةً بعد الدخول فيمرّ العنوان لحظةً ثم يعود إلى الدخول
    await expect(page.locator('[data-screen="PLT-02"]')).toBeVisible();
    await expect(page).toHaveURL(/\/platform\/tenants\?filter=active$/);
    expect(denied).toBe(1);
  });

  test("ready: العدّادات بختم وقتها و«يحتاج انتباهاً»؛ بطاقة «موقوفون» تفتح المستأجرين بمرشّحها", async ({
    page,
  }, info) => {
    await page.route("**/api/platform/overview", (route) => route.fulfill(json(200, OVERVIEW)));
    await operatorLogin(page);
    await goSection(page, "النظرة العامة");
    await expect(page).toHaveURL(/\/platform$/);
    await expectFrame(page, info, {
      screenId: "PLT-00",
      state: "ready",
      texts: [
        "النظرة العامة — ما ينتظر فعلاً",
        "عدّادات من السجل بختم وقتها؛ كل بطاقة تفتح شاشتها. لا مبيعات ولا أسماء زبائن هنا.",
        "128",
        "الدفع بعد تجربة ميزة مدفوعة",
        "مستأجراً",
        "يحتاج انتباهاً",
        "المستأجرون والاشتراكات",
        "اشتراكات سارية",
        "تجريبي",
        "ينتهي خلال 14 يوماً",
        "متأخرو السداد",
        "موقوفون",
        "ما ينتظر قراراً",
        "إثباتات دفع معلّقة",
        "طلبات تحقّق",
        "بلاغات قيد المراجعة",
        "خلافات مفتوحة",
        "1 قرب حدّ التدخّل",
        "طلبات جولة تنتظر",
        "1 لم يُتواصل معه بعد",
        "صحة النظام",
        "تأخر ظهور الأجهزة",
        "مؤشرات صحة غير سليمة",
        "أرقام من السجل لا من تخمين — كل بطاقة تفتح شاشتها. لا مبيعات ولا أسماء زبائن هنا.",
      ],
    });
    const root = page.locator('[data-screen="PLT-00"]');
    await expect(root.locator(".plt-tile", { hasText: "موقوفون" })).toHaveAttribute(
      "data-tone",
      "danger",
    );
    await expect(
      root.locator(".plt-tile", { hasText: "موقوفون" }).locator(".plt-tile__value"),
    ).toHaveText("2");
    await expect(root).not.toContainText("المبيعات");
    await root.locator(".plt-tile", { hasText: "موقوفون" }).click();
    await expect(page).toHaveURL(/\/platform\/tenants\?filter=suspended$/);
    await expect(page.getByRole("button", { name: "موقوفون" })).toHaveClass(/pos-chip--on/);
  });

  test("ready بلا منشآت (0005 §١٤٠): خطوات أول يوم بدل صفوف الأصفار، والأصفار باهتة", async ({
    page,
  }, info) => {
    const zero = <T extends { value: number; tone: string }>(t: T) => ({
      ...t,
      value: 0,
      tone: "ok",
    });
    await page.route("**/api/platform/overview", (route) =>
      route.fulfill(
        json(200, {
          ...OVERVIEW,
          tenants_total: 0,
          attention: 0,
          subscriptions: OVERVIEW.subscriptions.map(zero),
          queues: OVERVIEW.queues.map(zero),
          technical: OVERVIEW.technical.map(zero),
        }),
      ),
    );
    await operatorLogin(page);
    await goSection(page, "النظرة العامة");
    await expectFrame(page, info, {
      screenId: "PLT-00",
      state: "ready",
      texts: [
        "لا منشآت مسجَّلة بعد",
        "الخدمة تعمل وجاهزة. أول منشأة تسجّل من رابط التسجيل، وتظهر هنا عدّاداتها فور تسجيلها.",
        "انسخ رابط التسجيل",
        "راجع الباقات والأسعار",
        "تابع طلبات الجولة",
        "أضف زميلاً مشغّلاً",
        "راقب صحة الخدمة",
        "لا شيء ينتظر قرارك",
        "كل المؤشرات سليمة",
        "لا شيء ينتظر",
      ],
    });
    const root = page.locator('[data-screen="PLT-00"]');
    await expect(root.locator(".plt-start")).toContainText("/register");
    await expect(root.locator(".plt-tile[data-zero]")).toHaveCount(
      OVERVIEW.subscriptions.length + OVERVIEW.queues.length + OVERVIEW.technical.length,
    );
    await expect(root.locator(".plt-dist")).toHaveCount(0);
    await root.getByRole("button", { name: /راجع الباقات والأسعار/ }).click();
    await expect(page).toHaveURL(/\/platform\/plans$/);
  });

  test("permission_denied: جلسة بلا صفة مشغّل", async ({ page }, info) => {
    await page.route("**/api/platform/overview", (route) =>
      route.fulfill(json(403, { detail: "operator_required" })),
    );
    await operatorLogin(page);
    await goSection(page, "النظرة العامة");
    await expectFrame(page, info, {
      screenId: "PLT-00",
      state: "permission_denied",
      texts: ["مساحة المشغّل فقط", "النظرة العامة تُقرأ بصفة مشغّل — لا دفاتر فيها ولا باب خلفي."],
    });
  });
});
