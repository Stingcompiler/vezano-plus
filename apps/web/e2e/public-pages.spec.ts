import { expect, test } from "@playwright/test";

import { expectFrame } from "./frame-match";
import { fromFrame } from "./frame-provenance";

/**
 * T2.16 — الصفحات العامة بلا جلسة: PUB-01 التعريف والباقات (ready/offline)، PUB-02 الشروط
 * (ready/loading/phase_locked)، PUB-03 حالة الخدمة (ready/stale/server_error)، PUB-04 غير موجودة /
 * رابط منتهٍ / تخصّ منشأة أخرى (empty/expired/permission_denied). لا بيانات مستأجر في أيٍّ منها.
 */
const json = (status: number, body: unknown) => ({ status, json: body });

const PLANS = {
  plans: [
    {
      code: "single",
      name: "فرع واحد",
      price_minor: "4500000",
      max_branches: 1,
      max_devices: 3,
      blurb: "3 أجهزة · مستخدمان بدور كامل · تقارير كاملة · بلا نشر في السوق",
      trial: false,
    },
    {
      code: "dual",
      name: "فرعان",
      price_minor: "8500000",
      max_branches: 2,
      max_devices: 6,
      blurb: "6 أجهزة · 5 مستخدمين · مقارنة الفروع · نشر في السوق واستقبال الطلبات",
      trial: false,
    },
    {
      code: "trial",
      name: "تجريبية",
      price_minor: "0",
      max_branches: 1,
      max_devices: 3,
      blurb: "كل ميزات باقة الفرع الواحد.",
      trial: true,
    },
  ],
  on_expiry: {
    hidden: ["السوق — التصفح والنشر", "الحملات والإرسال"],
    never_hidden: ["البيع كاملاً — نقدي وآجل ومختلط", "تصدير نسخة محلية كاملة"],
    grace_days: 14,
  },
  // PUB-05 (بأمر المالك 2026-09-21) — المقارنة: حدود رقماً وخصائص نعم/لا
  comparison: {
    limits: [
      { label: "الفروع", values: { single: "1", dual: "2", trial: "1" } },
      { label: "الأجهزة", values: { single: "3", dual: "6", trial: "3" } },
    ],
    features: [
      {
        code: "pos_core",
        label: "نقاط البيع والطباعة والجرد",
        note: "لا تتوقف في أي حال — حتى بعد انتهاء الاشتراك",
        values: { single: true, dual: true, trial: true },
      },
      {
        code: "multi_branch",
        label: "تعدّد الفروع",
        note: "",
        values: { single: false, dual: true, trial: false },
      },
      {
        code: "supplier_analytics",
        label: "تحليلات المورد المتقدّمة",
        note: "غير مشمولة في الباقات الحالية",
        values: { single: false, dual: false, trial: false },
      },
    ],
    continues: ["البيع كاملاً — نقدي وآجل ومختلط", "تصدير نسخة محلية كاملة"],
    stops: ["السوق — التصفح والنشر", "الحملات والإرسال"],
  },
};

const LEGAL = {
  blocked_on: "G-11",
  sections: [
    {
      id: "data",
      title: "ملكية البيانات والتصدير",
      status: "decided",
      summary: "بياناتك تبقى لك: تصدير كامل في أي وقت، وانتهاء الاشتراك لا يحجبها.",
    },
    { id: "market", title: "حدود مسؤولية المنصة في السوق", status: "pending", summary: "" },
    {
      id: "support",
      title: "وصول الدعم إلى بيانات المستأجر",
      status: "pending",
      summary: "",
      // مسودة نصّ (0005 §٩٨): بند له نصّ يحمل شارة المسودة لا «بانتظار النص»
      body: ["موظفو الدعم لا يرون بيانات منشأتك تلقائياً."],
    },
    { id: "retention", title: "الاحتفاظ بالبيانات بعد الإلغاء", status: "pending", summary: "" },
    { id: "consent", title: "قناة التنبيهات وموافقة الزبون", status: "pending", summary: "" },
  ],
};

const at = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};

const STATUS_OK = {
  checked_at: new Date().toISOString(),
  interval_seconds: 60,
  components: [
    { id: "pos", name: "البيع على الأجهزة", state: "ok", detail: "يعمل محلياً حتى أثناء العطل" },
    { id: "sync", name: "المزامنة", state: "ok", detail: "الرفع والمطابقة يعملان" },
    {
      id: "market",
      name: "السوق والطلبات",
      state: "not_launched",
      detail: "لم يُفتح بعد — المرحلة M3",
    },
    { id: "sms", name: "الرسائل النصية", state: "ok", detail: "الإرسال يعمل" },
  ],
  maintenance: { notice: "", from: "", until: "" },
  events: [{ at: at(9, 10), text: "تأخير في الرفع منذ 09:10 — استُعيد بعد 20 دقيقة." }],
  overall: "ok",
};

const STATUS_DOWN = {
  ...STATUS_OK,
  components: [
    {
      id: "pos",
      name: "البيع على الأجهزة المثبَّتة",
      state: "ok",
      detail: "محلي — لا يعتمد على الخادم",
    },
    { id: "sync", name: "المزامنة", state: "down", detail: "الرفع متوقف · المعلّق محفوظ عندك" },
    { id: "market", name: "السوق والطلبات", state: "down", detail: "التصفح والإرسال متوقفان" },
    {
      id: "sms",
      name: "بوابة الزبون والحملات",
      state: "affected",
      detail: "الطابور متوقف · لا رسائل ضائعة",
    },
  ],
  events: [
    { at: at(10, 5), text: "تأكيد التعطل في المزامنة والسوق. البيع المحلي غير متأثر." },
    {
      at: at(9, 50),
      text: "تقارير عن فشل المزامنة قيد التحقق. لم نؤكد بعد ولن نعلن «كل شيء سليم» قبل التحقق.",
    },
  ],
  overall: "down",
};

test.describe("PUB-01", () => {
  test("ready → offline: الوعود وما لا نعده به والأسعار كاملة؛ وبلا اتصال يُوجَّه إلى تطبيقه", async ({
    page,
    context,
  }, info) => {
    // خادم التطوير يعيد تحميل الصفحة حين يُترجم مساراً طلبه اختبار موازٍ؛ وإعادة التحميل وهي بلا اتصال
    // تترك صفحة فارغة. نقطع قناته هنا وحدها — لا وجود لها في الإنتاج، والنصوص المفحوصة كما هي
    await page.routeWebSocket(/_next\/webpack-hmr/, () => {});
    await page.route("**/api/public/plans", (route) => route.fulfill(json(200, PLANS)));
    await page.goto("/");
    await expectFrame(page, info, {
      screenId: "PUB-01",
      state: "ready",
      texts: fromFrame("PUB-01", "ready", [
        "ما نعده به — كل سطر قابل للإثبات",
        "نعم",
        "البيع يعمل بلا اتصال",
        "فواتير وورديات وذمم على الجهاز، وترفع عند عودة الشبكة.",
        "دفترك ملكك",
        "تصدير كامل في أي وقت، وحتى بعد انتهاء الاشتراك.",
        "عربية كاملة من اليمين",
        "الواجهة والإيصالات والتقارير — لا ترجمة جزئية.",
        "سعر معلن قبل التسجيل",
        "الباقات وما يُحجب عند الانتهاء مكتوبان على هذه الصفحة.",
        "ما لا نعده به — مكتوب قبل التسجيل لا بعده",
        "لا",
        "لا ضمان أرباح ولا نسبة زيادة مبيعات — لا نملك دليلاً على رقم كهذا.",
        "لا ضمان جودة موردي السوق: الشارة تحقق هوية لا تزكية بضاعة.",
        "لسنا طرفاً في الدفع بينك وبين موردك ولا ضامنين لأي طلب.",
        "الأسعار كاملة على هذه الصفحة: الباقات وما يحجبه الانتهاء وما لا يُحجب أبداً. لا «تواصل معنا للسعر» ولا تجربة تنتهي بخصم مفاجئ.",
        "الشروط وسياسة الخصوصية",
        "نقوله",
        "يعمل بلا إنترنت ويحفظ بيعك على الجهاز — مع شرح الفرق بين «محفوظ عندك» و«مؤكَّد عند الخادم».",
        "بياناتك تبقى لك: تصدير كامل في أي وقت، وانتهاء الاشتراك لا يحجبها.",
        "لا نقوله",
        "«محاسبة كاملة» أو «متوافق مع المعايير المحاسبية» — النظام دفتر تشغيلي لا نظام محاسبة.",
        "«يزيد مبيعاتك» أو نسب نجاح لا نملك قياسها عند تجّار لم نرَ دفاترهم.",
      ]),
    });
    // 0005 §١٢٧ + §١٦٠ — انحراف معتمد عن نصّ الإطار (مراجعة الهاتف): عنوان بفائدة واحدة، المحلية في
    // الشارة وقسم المزايا، زرّ تجربة واحد وإجراء ثانوي لعرض الاستخدام لا دخولاً مكرراً، وعملة
    const hero = page.locator(".lp__hero");
    await expect(hero.getByRole("heading", { level: 1 })).toHaveText("بيعك مستمر حتى بدون إنترنت");
    await expect(hero).toContainText("للمحلات والبقالات والموزعين في السودان");
    await expect(hero).toContainText("واعرف مخزون محلك من هاتفك");
    await expect(hero.getByRole("button", { name: "ابدأ تجربتك المجانية" })).toBeVisible();
    await expect(hero.getByRole("button", { name: "شاهد طريقة الاستخدام" })).toBeVisible();
    await expect(hero.getByRole("button", { name: "لديّ حساب — دخول" })).toHaveCount(0);
    const features = page.locator("#lp-features");
    await expect(features).toContainText("حين تنقطع الكهرباء");
    await expect(features).toContainText("التحويل عبر بنكك");
    // 0005 §١٦٠ — الانتهاء من مصدر واحد: البيع الآجل يستمر ولا يُعلن محجوباً
    const expiry = page.locator(".lp__expiry");
    await expect(expiry).toContainText("بعد انتهاء الاشتراك يستمر");
    await expect(expiry).toContainText("البيع كاملاً — نقدي وآجل ومختلط");
    await expect(expiry).toContainText("ويتوقف بعد مهلة");
    await expect(expiry).not.toContainText("البيع الآجل");
    await expect(page.locator('[data-screen="PUB-01"]')).toContainText(
      "لا قائمة عتاد «مدعوم» قبل تجربة فعلية على جهازك.",
    );
    await expect(page.locator('[data-screen="PUB-01"]')).not.toContainText("G-10");
    await expect(page.getByText("45,000", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("85,000", { exact: true }).first()).toBeVisible();
    await expect(page.locator(".lp__price").first()).toContainText("ج.س");
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expectFrame(page, info, {
      screenId: "PUB-01",
      state: "offline",
      texts: fromFrame("PUB-01", "offline", ["لا اتصال — لكن تطبيقك يعمل"]),
    });
    // 0005 §١٢٧ — يخاطب الزائر لا الفريق
    await expect(page.locator('[data-screen="PUB-01"]')).toContainText(
      "أنت بلا اتصال الآن، وهذه الصفحة تحتاج الشبكة.",
    );
    await context.setOffline(false);
  });
});

test.describe("FIX-12 · الدخول من الصفحة العامة", () => {
  test("«تسجيل الدخول» في الترويسة يفتح /login مباشرة بلا /welcome", async ({ page }) => {
    await page.route("**/api/public/plans", (route) => route.fulfill(json(200, PLANS)));
    await page.goto("/");
    await page.locator(".lp__header").getByRole("button", { name: "تسجيل الدخول" }).click();
    await expect(page).toHaveURL(/\/login$/);
  });
});

test.describe("PUB-02", () => {
  test("loading → ready → phase_locked: الفهرس قبل النصّ، البنود بحالتها، وشروط السوق مقفلة", async ({
    page,
  }, info) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let released = false;
    await page.route("**/api/public/legal", async (route) => {
      if (!released) await held;
      return route.fulfill(json(200, LEGAL));
    });
    await page.goto("/legal");
    await expectFrame(page, info, {
      screenId: "PUB-02",
      state: "loading",
      texts: fromFrame("PUB-02", "loading", [
        "جلب الوثيقة",
        "الفهرس قبل النصّ",
        "ملكية البيانات والتصدير",
        "حدود مسؤولية المنصة في السوق",
      ]),
    });
    released = true;
    release();
    await expectFrame(page, info, {
      screenId: "PUB-02",
      state: "ready",
      texts: fromFrame("PUB-02", "ready", [
        "الشروط وسياسة الخصوصية",
        "ما هو محسوم تصميمياً ولا ينتظر المراجعة: التصدير متاح دائماً، والبيانات ملك المنشأة، والانتهاء لا يحجب الدفتر. هذه وعود المنتج لا صياغات قانونية.",
        "ملكية البيانات والتصدير",
        "محسوم منتجياً",
        "حدود مسؤولية المنصة في السوق",
        "بانتظار النص",
        "وصول الدعم إلى بيانات المستأجر",
        "الاحتفاظ بالبيانات بعد الإلغاء",
        "قناة التنبيهات وموافقة الزبون",
      ]),
    });
    // البند ذو المسودة يعرض نصّه وشارته (نصّ بأمر المالك — خارج الإطار المرسوم، 0005 §٩٨)
    // عنوان الكتلة يصير عنوان المسودة حين يحمل أي بند نصّاً (بدل «الهيكل المصمَّم — بانتظار النص»)
    await expect(page.getByText("البنود — مسودة بانتظار المراجعة القانونية")).toBeVisible();
    const support = page.locator("#support");
    await expect(support).toContainText("مسودة — بانتظار المراجعة القانونية");
    await expect(support).toContainText("موظفو الدعم لا يرون بيانات منشأتك تلقائياً.");
    await page.getByRole("button", { name: "شروط السوق" }).click();
    await expectFrame(page, info, {
      screenId: "PUB-02",
      state: "phase_locked",
      texts: fromFrame("PUB-02", "phase_locked", [
        "حدود مسؤولية المنصة في السوق",
        "التخطيط والبنية جاهزان: مسؤوليات المنصة، مسؤوليات التاجر، معنى شارة التحقُّق، وما لا نضمنه. النص النهائي يبقى موقوفاً على",
        "لأنه يحدّ مسؤولية قانونية أمام المشتري.",
        "لا ضمان جودة موردي السوق: الشارة تحقق هوية لا تزكية بضاعة.",
      ]),
    });
  });
});

test.describe("PUB-03", () => {
  test("ready → stale: كل الخدمات تعمل بوقت الفحص، ثم الفحص متعثّر حين لا يردّ الخادم", async ({
    page,
  }, info) => {
    let down = false;
    await page.route("**/api/public/status", (route) =>
      down ? route.abort("failed") : route.fulfill(json(200, STATUS_OK)),
    );
    await page.goto("/status");
    await expectFrame(page, info, {
      screenId: "PUB-03",
      state: "ready",
      texts: fromFrame("PUB-03", "ready", [
        "حالة خدمة فيزانو",
        "— استضافة مستقلة عن الخادم",
        "كل الخدمات تعمل",
        "قائمة الخدمات بحالة كلٍّ، وتاريخ الأحداث الأخيرة. على بنية مستقلة تماماً عن المنتج.",
        "البيع على الأجهزة",
        "المزامنة",
        "السوق والطلبات",
        "سجل التحديثات",
        "لا أخضر دائم",
        "نعرض تاريخ الأعطال السابقة ولو كانت قصيرة.",
      ]),
    });
    // 0005 §١٣٦: نطاق الحالة باسم المنتج لا «status.sting»؛ والبطاقات الأربع في صفّ على ≥ 1100 وشارة
    // كل بطاقة في سطر اسمها
    const root = page.locator('[data-screen="PUB-03"]');
    await expect(root).toContainText("status.vezano.app");
    await expect(root).not.toContainText("status.sting");
    for (const card of await root.locator(".pb-service").all()) {
      const name = await card.locator(".pb-service__name").boundingBox();
      const pill = await card.locator(".pb-service__top > :last-child").boundingBox();
      expect(pill && name && pill.y < name.y + name.height).toBe(true);
    }
    down = true;
    await page.getByRole("button", { name: "أعد الفحص" }).click();
    await expectFrame(page, info, {
      screenId: "PUB-03",
      state: "stale",
      texts: fromFrame("PUB-03", "stale", [
        "الفحص متعثّر",
        "آخر فحص آلي قبل",
        "دقيقة والمعتاد كل دقيقة. الحالة المعروضة قد لا تكون الحالية.",
      ]),
    });
  });

  test("server_error: تعطل جزئي — ما يعمل عندك الآن رغم التعطل، والسجل لا يعلن سليماً قبل التحقق", async ({
    page,
  }, info) => {
    await page.route("**/api/public/status", (route) => route.fulfill(json(200, STATUS_DOWN)));
    await page.goto("/status");
    await expectFrame(page, info, {
      screenId: "PUB-03",
      state: "server_error",
      texts: fromFrame("PUB-03", "server_error", [
        "حالة خدمة فيزانو",
        "تعطل جزئي",
        "ما يعمل عندك الآن رغم التعطل:",
        "البيع وإصدار الفواتير والورديات على الأجهزة المثبَّتة. العمليات تُحفظ محلياً وتُزامَن عند العودة. المتوقف هو السوق والطلبات والتقارير الخادمية.",
        "البيع على الأجهزة المثبَّتة",
        "محلي — لا يعتمد على الخادم",
        "يعمل",
        "المزامنة",
        "الرفع متوقف · المعلّق محفوظ عندك",
        "متوقفة",
        "السوق والطلبات",
        "التصفح والإرسال متوقفان",
        "بوابة الزبون والحملات",
        "الطابور متوقف · لا رسائل ضائعة",
        "متوقفة جزئياً",
        "سبب التعطل محدَّد ويجري الإصلاح. المعلّق على الأجهزة سيُرفع تلقائياً عند العودة بلا تدخل منك.",
        "سجل التحديثات",
        "تأكيد التعطل في المزامنة والسوق. البيع المحلي غير متأثر.",
        "تقارير عن فشل المزامنة قيد التحقق. لم نؤكد بعد ولن نعلن «كل شيء سليم» قبل التحقق.",
      ]),
    });
  });
});

test.describe("PUB-04", () => {
  test("empty: الصفحة غير موجودة بثلاثة مخارج", async ({ page }, info) => {
    await page.goto("/no-such-page-xyz");
    await expectFrame(page, info, {
      screenId: "PUB-04",
      state: "empty",
      texts: fromFrame("PUB-04", "empty", ["الصفحة غير موجودة", "رابط خاطئ أو محتوى حُذف."]),
    });
    await expect(page.getByRole("button", { name: "الصفحة الرئيسية" })).toBeVisible();
    await expect(page.getByRole("button", { name: "دخول التطبيق" })).toBeVisible();
  });

  test("expired: نصّ واحد لثلاث حالات — لا نقول إن كان موجوداً", async ({ page }, info) => {
    await page.goto("/link-expired");
    await expectFrame(page, info, {
      screenId: "PUB-04",
      state: "expired",
      texts: fromFrame("PUB-04", "expired", [
        "الرابط لم يعد صالحاً",
        "هذا الرابط منتهٍ أو غير متاح لك. لا نقول إن كان موجوداً أصلاً، ولا لمن يخص، ولا ما نوعه — وهذا مقصود: لو غيّرنا النص حسب وجود المستند لصار هذا الاختلاف نفسه تسريباً يُستعمل للتنصت على ما لدى غيرك.",
        "عودة إلى الصفحة الرئيسية",
        "طلب رابط جديد من مُرسِله",
      ]),
    });
  });

  test("permission_denied: موجودة ولا تملك فتحها — تخصّ منشأة أخرى بلا اسم ولا محتوى", async ({
    page,
  }, info) => {
    await page.goto("/forbidden");
    await expectFrame(page, info, {
      screenId: "PUB-04",
      state: "permission_denied",
      texts: fromFrame("PUB-04", "permission_denied", ["موجودة ولا تملك فتحها"]),
    });
    await expect(page.getByRole("button", { name: "ادخل بحسابك" })).toBeVisible();
  });
});

test.describe("PUB-05", () => {
  test("ready: الباقات الثلاث بأسعارها، وجدول المقارنة بالحدود والخصائص، وما يستمر وما يتوقف — ومبدّل المظهر", async ({
    page,
  }, info) => {
    await page.route("**/api/public/plans", (route) => route.fulfill(json(200, PLANS)));
    await page.goto("/plans");
    // نصوص الصفحة بأمر المالك — خارج الإطارات المرسومة (0005 §٩٩)
    await expectFrame(page, info, {
      screenId: "PUB-05",
      state: "ready",
      texts: [
        "الباقات والمقارنة",
        "فرع واحد",
        "فرعان",
        "تجريبية",
        "للمحل بفرعين",
        "مقارنة الميزات",
        "الحدود",
        "الفروع",
        "الأجهزة",
        "نقاط البيع والطباعة والجرد",
        "تعدّد الفروع",
        "تحليلات المورد المتقدّمة",
        "غير مشمولة في الباقات الحالية",
        "ما لا يُحجب أبداً",
        "ما يحجبه الانتهاء",
        "البيع كاملاً — نقدي وآجل ومختلط",
        "السوق — التصفح والنشر",
        "ابدأ تجربتك المجانية",
      ],
    });
    // تعدّد الفروع: نعم للفرعين فقط
    const row = page.locator(".pl-table tr", { hasText: "تعدّد الفروع" });
    await expect(row.locator('[aria-label="نعم"]')).toHaveCount(1);
    await expect(row.locator('[aria-label="لا"]')).toHaveCount(2);
    // مبدّل المظهر: في الشريط على الحاسوب (≥ 1200 — §٢٢٤)، وداخل لوحة القائمة على الهاتف والجهاز اللوحي —
    // الروابط السبعة لا تتّسع في شريط 834 — يقلب data-theme ويحفظه
    const width = page.viewportSize()?.width ?? 0;
    if (width < 1200) await page.getByRole("button", { name: "القائمة" }).click();
    const toggle = page.getByRole("button", { name: /المظهر/ }).first();
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", /dark|light/);
    const stored = await page.evaluate(() => localStorage.getItem("vz-theme"));
    expect(stored).toMatch(/dark|light/);
    // الانتقال من الهبوط: زرّ «قارن الباقات بالتفصيل» يقود إلى /plans
    await page.goto("/");
    await page.getByRole("button", { name: "قارن الباقات بالتفصيل" }).click();
    await expect(page).toHaveURL(/\/plans$/);
  });
});
