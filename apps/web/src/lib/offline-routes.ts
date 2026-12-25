/**
 * الشاشات التي تُحمَّل مسبقاً لتعمل بلا اتصال (مراجعة 2026-12-24 ج١) — يقرؤها `offline-warm.tsx`
 * واختبار القبول على بناء الإنتاج (`e2e-prod/offline-nav.spec.ts`).
 *
 * القائمة هي عمل اليوم الذي يُنجز من الدفتر المحلي: البيع والإيصال والفواتير والوردية والعملاء
 * والمزامنة، ومعها القفل والدخول لأن إعادة التحميل بلا اتصال تمرّ بهما. ما يحتاج الخادم أصلاً
 * (السوق، التقارير، إدارة المنشأة) خارجها: القائمة كلها نحو 1 م.ب على الشبكة لكل بناء، والباقة
 * ليست مجانية. ما زاره المستخدم وهو متصل يُخزَّن على أي حال.
 */

/** معرّف وهمي للمسارات المتغيّرة: العامل يخزّن حمولة واحدة للنمط ويضع معرّف الطلب مكانه. */
const ID = "00000000-0000-4000-8000-000000000000";

export const OFFLINE_ROUTES: readonly string[] = [
  "/",
  "/lock",
  "/login",
  "/session-expired",
  "/search",
  "/pos",
  "/pos/pay",
  "/pos/pay/mixed",
  "/pos/pay/credit",
  "/pos/pay/bank",
  "/pos/customer",
  "/pos/discount",
  "/pos/held",
  "/pos/duplicates",
  "/pos/invoices",
  `/pos/invoices/${ID}`,
  `/pos/invoices/${ID}/return`,
  `/pos/receipt/${ID}`,
  `/pos/receipt/${ID}/problem`,
  "/shifts/current",
  "/shifts/open",
  "/shifts/close",
  "/shifts/movements",
  "/shifts/review",
  "/parties",
  "/parties/new",
  `/parties/${ID}`,
  `/parties/${ID}/statement`,
  "/catalog",
  "/inventory",
  "/sync",
  "/sync/review",
  `/sync/operations/${ID}`,
  "/print",
];
