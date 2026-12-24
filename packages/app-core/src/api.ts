/**
 * عميل الخادم المكتوب الأنواع (@sting/contracts) مع الاستئناف الصامت وتسليم 401 — مشترك بين الويب
 * والجوال (خطة الجوال M0). الاختلاف بين المنصّتين محقون لا مكتوب هنا: من أين يأتي رمز الوصول، وكيف
 * يُستأنف (Cookie في الويب §١٢١، رمز تجديد في المخزن الآمن على الجوال §١٦٢)، وماذا يحدث عند انتهاء الجلسة.
 *
 * عند 401 على مسار مُصادَق: يُستأنف مرة ويُعاد الطلب نفسه بالرمز الجديد؛ فشل الاستئناف وحده يستدعي
 * `onUnauthorized` (ACC-08). مسارات الدخول والتحقق لا تعني 401 فيها انتهاء جلسة.
 */
import { type ContractsClient, createContractsClient } from "@sting/contracts";

export const PUBLIC_PATHS: readonly string[] = [
  "/api/auth/",
  "/api/tenants/sectors",
  "/api/health",
];

export interface ApiClientOptions {
  readonly baseUrl: string;
  readonly getAccessToken: () => string | null;
  /**
   * يستأنف الجلسة ويعيد رمز وصول جديداً. `null` = الخادم رفض الاستئناف، فالجلسة انتهت.
   * `"unreachable"` = لم يُعرف (الشبكة سقطت أو الخادم تعثّر): الجلسة تبقى والطلب يفشل وحده — كان
   * انقطاع لحظة أثناء التجديد يُخرج الكاشير ويطلب كلمة المرور واتصالاً (مراجعة 2026-12-24 ج٦).
   */
  readonly resume?: (() => Promise<{ access: string } | "unreachable" | null>) | undefined;
  readonly onUnauthorized?: ((path: string) => void) | undefined;
  /** للاختبار وللمنصّات التي تحقن fetch خاصاً. */
  readonly fetch?: typeof fetch | undefined;
}

/**
 * ردّ من صنف Response العام كما يشترط openapi-fetch لما يعيده الوسيط (انظر onResponse). يُبنى من النص
 * المفكوك لا من `arrayBuffer`: `Response` في RN (whatwg-fetch) يقرأ ArrayBuffer حرفاً لكل بايت بلا
 * UTF-8، فكان العربي في ردّ الإعادة بعد الاستئناف يظهر «Ø¨Ø­Ø±ÙŠ» (أسماء الفروع في تقرير المبيعات).
 */
async function asResponse(r: Response): Promise<Response> {
  // الصنف المعلن Response، لكنه في الجوال FetchResponse من expo/fetch
  if ((r as unknown) instanceof Response) return r;
  return new Response(r.status === 204 ? null : await r.text(), {
    status: r.status,
    statusText: r.statusText,
    headers: r.headers,
  });
}

export function createApiClient(opts: ApiClientOptions): ContractsClient {
  const doFetch = opts.fetch ?? ((req: Request) => fetch(req));
  const client = createContractsClient({
    baseUrl: opts.baseUrl,
    getAccessToken: opts.getAccessToken,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const pending = new Map<string, Request>();
  client.use({
    onRequest({ request, id }) {
      // نسخة قبل الإرسال — الجسم يُستهلك بالإرسال، والإعادة تحتاج جسماً سليماً
      if (opts.getAccessToken() && opts.resume) pending.set(id, request.clone());
      return request;
    },
    async onResponse({ request, response, id }) {
      const original = pending.get(id);
      pending.delete(id);
      const path = new URL(request.url).pathname;
      // لا تغيير = لا نعيد شيئاً: openapi-fetch يرفض ردّاً ليس من صنف Response العام، وردّ expo/fetch
      // (Expo SDK 58 يستبدل fetch العام) من صنف آخر — إعادته كانت ترمي فتظهر الشاشات «بلا اتصال».
      if (
        response.status !== 401 ||
        !opts.getAccessToken() ||
        PUBLIC_PATHS.some((p) => path.startsWith(p))
      ) {
        return undefined;
      }
      const fresh = original && opts.resume ? await opts.resume() : null;
      if (fresh === "unreachable") return undefined;
      if (fresh && original) {
        const headers = new Headers(original.headers);
        headers.set("Authorization", `Bearer ${fresh.access}`);
        const retried = await doFetch(new Request(original, { headers }));
        if (retried.status !== 401) return asResponse(retried);
      }
      opts.onUnauthorized?.(path);
      return undefined;
    },
  });
  return client;
}
