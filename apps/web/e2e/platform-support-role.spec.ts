import { expect, type Page, test } from "@playwright/test";

import { goSection } from "./platform-nav";

/**
 * مراجعة صلاحيات المشغّلين 2026-12-27: «الدعم» يقرأ كل شاشة، ويرى سبباً واحداً بدل أزرار المدير التي
 * يرفضها الخادم (كانت تعرض `admin_required` خاماً أو لا تعرض شيئاً). ومن خُفّض دوره أثناء الجلسة تتحوّل
 * شاشته عند أول رفض.
 */
const ADMIN_ONLY = "هذا لمدير المنصة — صلاحيتك «الدعم» قراءة فقط.";
const json = (status: number, body: unknown) => ({ status, json: body });
const now = new Date().toISOString();

const PROOFS = {
  proofs: [
    {
      id: "p1",
      tenant_id: "t1",
      tenant_name: "متجر البركة",
      plan_label: "أساسي",
      amount_minor: "4500000",
      reference: "TRX-44821",
      submitted_at: now,
      claim: null,
      reference_used: null,
    },
  ],
  pending_count: 1,
  claim_minutes: 15,
};
const VERIFICATIONS = {
  requests: [
    {
      tenant_id: "t1",
      name: "مخزن البركة للجملة",
      docs_line: "رخصة تجارية",
      status: "pending",
      status_label: "مكتمل المستندات",
      note: "",
      reasons: {},
      submitted_at: now,
      waiting_hours: 3,
      reviewed_at: "",
      reviewer_name: "",
      has_doc: true,
      doc_name: "registry.jpg",
      checklist: [{ key: "identity", title: "هوية المسؤول", done: true, reason: "" }],
    },
  ],
  pending_count: 1,
  oldest_waiting_hours: 3,
  avg_review_hours_week: 4,
  reviewed_week: 6,
  badge_text: "منشأة موثَّقة",
  fetched_at: now,
};
const REPORTS = {
  reports: [
    {
      id: "r1",
      tenant_id: "t1",
      number: 2231,
      ref_label: "RP-2231",
      reason: "impersonation",
      reason_label: "انتحال اسم منشأة أو شارتها",
      target_label: "سكر أبيض",
      note: "",
      evidence_name: "",
      has_evidence: false,
      reporter_name: "مخزن البركة للجملة",
      created_at: now,
      hours_ago: 3,
      status: "under_review",
      status_label: "قيد المراجعة",
      outcome: "",
      offer: null,
    },
  ],
  open_count: 1,
  reasons: [{ code: "impersonation", label: "انتحال اسم منشأة موثَّقة" }],
  appeals: [],
};
const DISPUTES = {
  state: "partial",
  disputes: [
    {
      id: "d1",
      tenant_id: "t1",
      ref_label: "DSP-1",
      parties: "مستودع الشرق ↔ بقالة الصفا",
      subject: "صندوق لم يصل",
      turn_label: "بانتظار رد المشتري",
      remaining_hours: 4,
      overdue_hours: 0,
      days_open: 2,
      near_limit: true,
      over_limit: false,
      referred: false,
      mediator_note: "",
      limit_note: "قرب الحدّ",
    },
  ],
  open_count: 1,
  near_limit_count: 1,
  avg_response_hours: 6.5,
  response_target_hours: 8,
  within_target: true,
  response_samples: 12,
  referred_week: 0,
  closed_30d: 0,
  intervention_days: 14,
  fetched_at: now,
};
const OUTBOUND = {
  state: "ready",
  sent_today: 10,
  quota: { used: 10, max: 5000, remaining: 4990 },
  queue: {
    queued: 0,
    unconfirmed: 0,
    temp_failed: 0,
    held_waiting_channel: 0,
    deferred_campaigns: 0,
    announcements_due: 0,
  },
  delivery_rate_hour: "98.4",
  delivery_hour_total: 320,
  channels: [
    {
      key: "sms_primary",
      label: "الرسائل النصية — المزوّد الأساسي",
      purpose: "حصة الحملات",
      quota_line: "10 / 5000",
      used: 10,
      max: 5000,
      status: "ok",
      status_label: "يعمل",
      behaviour: "الحصة اليومية",
      note: "",
    },
  ],
  fetched_at: now,
};
const ANNOUNCEMENTS = {
  announcements: [
    {
      id: "a1",
      kind: "notice",
      kind_label: "إعلان عام",
      title: "إعلان مجدول",
      body: "نص",
      audience: "all",
      audience_label: "كل المتاجر",
      starts_at: now,
      ends_at: now,
      status: "scheduled",
      status_label: "مجدول",
      audience_count: 3,
    },
  ],
  plans: [],
  statuses: [],
};
const ENTITLEMENTS = {
  rows: [
    {
      feature: "campaigns",
      label: "حملات التسويق",
      note: "",
      kind: "toggle",
      kind_label: "مفعّلة",
    },
  ],
  plans: [
    {
      code: "single",
      name: "فرع واحد",
      cells: [
        {
          feature: "campaigns",
          enabled: true,
          overridden: false,
          changed_by_name: "",
          changed_at: "",
          limit: null,
          quota: null,
        },
      ],
    },
  ],
  flags: [],
};
const PLANS = {
  plans: [
    {
      code: "single",
      name: "فرع واحد",
      blurb: "",
      order: 1,
      is_active: true,
      trial: false,
      trial_days: 30,
      trial_base_code: "",
      trial_base_name: "",
      max_branches: 1,
      max_devices: 3,
      max_users: null,
      campaign_quota: 0,
      features: ["pos_core"],
      price_monthly_minor: "4500000",
      price_quarterly_minor: "0",
      price_yearly_minor: "0",
      next_price: null,
      subscribers: 1,
      updated_at: now,
    },
  ],
  features: ["pos_core"],
  cycles: [{ cycle: "monthly", label: "شهري", days: 30 }],
  changes: [],
  min_price_notice_days: 30,
  rule: "",
};
const BACKUPS = {
  state: "ready",
  measured_at: now,
  achieved: {
    rpo_minutes: null,
    rto_minutes: null,
    integrity_pct: null,
    drill_at: "",
    drill_by_name: "",
    backup_taken_at: "",
  },
  nightly_failed: false,
  last_valid_at: now,
  offsite: { configured: false, label: "", last_ok_at: "" },
  backups: [
    {
      id: "b1",
      kind: "nightly",
      kind_label: "ليلية",
      taken_at: now,
      size_bytes: 1000,
      status: "ok",
      status_label: "مكتملة",
      integrity_label: "صالحة",
      last_drill: null,
      usable: true,
      offsite_status: "none",
      offsite_label: "على الخادم وحده",
      offsite_at: "",
      offsite_note: "",
    },
  ],
  live_restore_requirements: [],
};
const OPERATORS = {
  operators: [
    {
      id: "o2",
      name: "هدى — تشغيل",
      email: "huda@example.com",
      active: true,
      created_at: now,
      last_login_at: now,
      is_me: false,
      role: "admin",
      role_label: "مدير المنصة",
    },
  ],
  active_count: 2,
  fetched_at: now,
  rule: "",
};

/** القسم · الشاشة · المسار · الردّ · ما يبقى مقروءاً · الأزرار التي لا تظهر للدعم. */
const SCREENS: [string, string, RegExp, unknown, string, (string | RegExp)[]][] = [
  ["مراجعة الدفع", "PLT-03", /\/proofs(\?.*)?$/, PROOFS, "متجر البركة", [/متجر البركة/]],
  [
    "البلاغات",
    "PLT-07",
    /\/reports(\?.*)?$/,
    REPORTS,
    "RP-2231",
    ["تعليق العرض مع بيان السبب", "إغلاق البلاغ بلا إجراء", "دفتر البائع ومخزونه"],
  ],
  [
    "طلبات التحقُّق",
    "PLT-06",
    /\/verifications(\?.*)?$/,
    VERIFICATIONS,
    "مخزن البركة للجملة",
    ["تُحقّق من المنشأة", "رفض بسبب", /افتح المستند/],
  ],
  [
    "الخلافات",
    "PLT-08",
    /\/disputes(\?.*)?$/,
    DISPUTES,
    "DSP-1",
    ["اقترح مساراً", "إحالة لمسار خارجي معلَن"],
  ],
  ["الإرسال", "PLT-05", /\/outbound$/, OUTBOUND, "حصة الحملات", ["إعلان تعذّر القناة"]],
  [
    "الإعلانات",
    "PLT-04",
    /\/announcements$/,
    ANNOUNCEMENTS,
    "إعلان مجدول",
    ["حفظ", /^جدولة/, "إلغاء — يُسجَّل باسمك"],
  ],
  ["الاستحقاقات", "PLT-12", /\/entitlements$/, ENTITLEMENTS, "حملات التسويق", ["حفظ العلم"]],
  [
    "الباقات والتسعير",
    "PLT-16",
    /\/plans$/,
    PLANS,
    "فرع واحد",
    ["باقة جديدة", "عدّل", "سعر مقبل بتاريخ"],
  ],
  [
    "النسخ",
    "PLT-10",
    /\/backups$/,
    BACKUPS,
    "ليلية",
    ["تشغيل تجربة استعادة معزولة", "استعادة حيّة — تتطلّب موافقة ثانية"],
  ],
  [
    "المشغّلون",
    "PLT-15",
    /\/operators$/,
    OPERATORS,
    "هدى — تشغيل",
    ["عطّل", "اجعله «الدعم»", "أعد تعيين كلمة المرور", "أنشئ المشغّل"],
  ],
  [
    "لوحة الاكتساب",
    "PLT-11",
    /\/m0(\?.*)?$/,
    { state: "loading", month: now.slice(0, 7), snapshot: null },
    "تجميعٌ عبر كل المستأجرين",
    ["احسب الآن"],
  ],
];

async function login(page: Page, role: "admin" | "support") {
  await page.route("**/api/platform/login", (route) =>
    route.fulfill(
      json(200, {
        access: "op",
        refresh: "r",
        session_id: "s",
        display_name: "طيب — دعم",
        role,
      }),
    ),
  );
  for (const [, , path, body] of SCREENS)
    await page.route(
      (url) => url.pathname.startsWith("/api/platform/") && path.test(url.pathname + url.search),
      (route) =>
        route.request().method() === "GET" ? route.fulfill(json(200, body)) : route.fallback(),
    );
  await page.goto("/platform/login");
  await page.getByLabel("بريد المشغّل").fill("ops.tayeb@sting.internal");
  await page.getByLabel("كلمة المرور").fill("very-secret-ops");
  await page.getByRole("button", { name: "دخول مساحة المشغّل" }).click();
  await expect(page).toHaveURL(/\/platform$/);
}

test("الدعم: كل شاشة تُقرأ، والسبب معلن مرة، ولا زرّ يرفضه الخادم ولا طلب كتابة", async ({
  page,
}) => {
  test.slow();
  const writes: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === "POST" && /\/api\/platform\/(?!login|resume|push|notices)/.test(path))
      writes.push(path);
  });
  await login(page, "support");
  for (const [section, id, , , readable, buttons] of SCREENS) {
    await goSection(page, section);
    const root = page.locator(`[data-screen="${id}"]`);
    await expect(root, section).toContainText(readable);
    if (id === "PLT-07") {
      await root.getByRole("button", { name: /RP-2231/ }).click();
      await expect(root.getByRole("button", { name: "رجوع" })).toBeVisible();
    }
    if (id === "PLT-06") {
      await root.getByRole("button", { name: "مخزن البركة للجملة" }).click();
      await expect(root.getByRole("button", { name: "رجوع" })).toBeVisible();
    }
    await expect(root.getByText(ADMIN_ONLY), section).toHaveCount(1);
    for (const name of buttons)
      await expect(
        root.getByRole("button", { name, exact: typeof name === "string" }),
        `${section}: ${String(name)}`,
      ).toHaveCount(0);
    if (id === "PLT-12") await expect(root.locator(".plt-ent__switch")).toBeDisabled();
  }
  expect(writes).toEqual([]);
});

test("خُفّض الدور أثناء الجلسة: رفض الخادم يبدّل الزرّ بالسبب لا بصمت", async ({ page }) => {
  await login(page, "admin");
  await page.route("**/api/platform/outbound/channels/*", (route) =>
    route.fulfill(json(403, { detail: "admin_required" })),
  );
  await goSection(page, "الإرسال");
  const root = page.locator('[data-screen="PLT-05"]');
  await expect(root.getByText(ADMIN_ONLY)).toHaveCount(0);
  await root.getByRole("button", { name: "إعلان تعذّر القناة" }).click();
  await expect(root.getByText(ADMIN_ONLY)).toBeVisible();
  await expect(root.getByRole("button", { name: "إعلان تعذّر القناة" })).toHaveCount(0);
});
