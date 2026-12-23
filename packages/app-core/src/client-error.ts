/**
 * بلاغ عطل الواجهة إلى سجلّ الخادم (مراجعة 2026-12-23 م٢٢): كانت الشاشة تسقط عند التاجر ولا يعلم به
 * أحد. يحمل ما يكفي للتشخيص وحده — لا معرّفات ولا رموز من المسار (روابط الزبون فيها رمزه).
 */
export interface ClientErrorReport {
  readonly app: "web" | "mobile" | "desktop";
  readonly version: string;
  readonly path: string;
  readonly message: string;
  readonly stack: string;
}

/** `/portal/shop/AbC123…` ← `/portal/shop/:id`: كل جزء فيه رقم أو أطول من 24 حرفاً يُخفى. */
export function maskPath(path: string): string {
  return (path.split(/[?#]/)[0] ?? "")
    .split("/")
    .map((s) => (/\d/.test(s) || s.length > 24 ? ":id" : s))
    .join("/")
    .slice(0, 200);
}

export function clientErrorReport(
  error: unknown,
  where: { app: ClientErrorReport["app"]; version: string; path: string },
): ClientErrorReport {
  const e = error instanceof Error ? error : new Error(String(error));
  return {
    app: where.app,
    version: where.version,
    path: maskPath(where.path),
    message: `${e.name}: ${e.message}`.slice(0, 300),
    stack: (e.stack ?? "").split("\n").slice(0, 8).join("\n").slice(0, 2000),
  };
}

/** يرسل ولا ينتظر ولا يرمي: البلاغ لا يزيد عطلاً على عطل. */
export function sendClientError(baseUrl: string, report: ClientErrorReport): void {
  try {
    void fetch(`${baseUrl}/api/public/client-error`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(report),
    }).catch(() => undefined);
  } catch {
    /* بلا شبكة أو بلا fetch */
  }
}
