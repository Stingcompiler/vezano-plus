/**
 * محرّك الرفع والوصول المشترك بين الويب والجوال (خطة الجوال M1؛ 0005 §١٧٥) — كان في `apps/web/src/lib/sync.ts`
 * مقيّداً بمفردات الويب. هنا يأخذ عميل الـAPI والتخزين صراحةً، فيستعمله الويب (بمفرداته) والجوال
 * (بـSQLite وعميله) بالمنطق نفسه: غلاف واحد عبر `/api/sync/push`، والعابر يعود بموعد المحاولة التالية،
 * والمصادقة/الجيل يوقفان الرفع؛ ثلاث محاولات متباعدة ثم وقوف معلَن والطابور محفوظ (SYS-01).
 */
import type { ContractsClient } from "@sting/contracts";
import type { StoragePort } from "@sting/platform";
import {
  HALTED_META,
  LAST_OK_META,
  MAX_AUTO_ATTEMPTS,
  type PushEnvelope,
  type PushOnceOutcome,
  pushOnce,
  type PushResponse,
  type PullOutcome,
  type PullPage,
  type PullTransport,
  pullRemote,
  type PushTransport,
  recoverInFlight,
  type TransportFailure,
} from "@sting/sync-core";

export const LAST_PUSH_META = "sync.last_push";

export interface LastPush {
  readonly kind: PushOnceOutcome["kind"];
  readonly status?: number | undefined;
  readonly at: string;
}

export interface ReachStatus {
  readonly server_time: string;
  readonly sync_epoch: string;
  readonly server_seq_high: string;
  readonly quarantined: number;
  readonly conflicted: number;
  readonly last_accepted_at: string | null;
}

/**
 * ردّ ليس نجاحاً ولا مصادقة ولا جيلاً: 408 و429 و5xx عابرة تُعاد بتراجع؛ وبقية 4xx **دائمة** —
 * الخادم يرفض الظرف نفسه (`protocol_version_unsupported` من عميل قديم، غلاف لا يقبله)، وإعادته كما
 * هو لا تنفع. كانت كلها تُعدّ عابرة فيعيد الجهاز الظرف بلا نهاية (مراجعة 2026-11-10 ع-٣، ع-١٠).
 */
export function classifyFailure(
  status: number,
  detail: string | undefined,
): Exclude<TransportFailure, { kind: "auth" | "epoch_mismatch" }> & { ok: false } {
  if (status === 408) return { ok: false, kind: "transient", reason: "timeout", status };
  if (status === 429) return { ok: false, kind: "transient", reason: "rate_limited", status };
  if (status >= 400 && status < 500)
    return { ok: false, kind: "permanent", status, detail: detail ?? "" };
  return { ok: false, kind: "transient", reason: "server_error", status };
}

/**
 * مهلة طلب المزامنة الواحد. `fetch` بلا مهلة: على واي فاي متصل بلا إنترنت يبقى الطلب معلّقاً حتى
 * يتخلى عنه النظام (دقائق)، فتدور شاشة «تم الحفظ» وتُحبس دورة المزامنة الخلفية كلها وراءه
 * (مراجعة 2026-12-24 ج٨). الإجهاض يُرمى، والمحرّك يعدّه عابر شبكة فيعيد العملية نفسها — والخادم
 * يعرفها بمعرّفها إن كانت وصلت.
 */
export const SYNC_REQUEST_TIMEOUT_MS = 30_000;

/**
 * أقصى ما تنتظره شاشة أول رفع بعد الحفظ. ما حُفظ محلياً محفوظ؛ إن لم يردّ الخادم في هذه المدة تُعرض
 * الشاشة كما لو تعذّر الرفع الآن، والرفع نفسه ماضٍ في الخلفية (ج٨).
 */
export const UI_PUSH_WAIT_MS = 8_000;

async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await run(ctl.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** تخزينٌ أُعيد ما علق فيه «قيد الرفع» من تشغيل سابق — مرة لكل نسخة تخزين، أي لكل تشغيل. */
const recoveredStorages = new WeakSet<StoragePort>();

export function createPushTransport(
  api: ContractsClient,
  pendingAfter?: (sent: number) => Promise<number>,
): PushTransport {
  return {
    async push(envelope: PushEnvelope) {
      const left = pendingAfter ? await pendingAfter(envelope.operations.length) : undefined;
      const { data, error, response } = await withTimeout(SYNC_REQUEST_TIMEOUT_MS, (signal) =>
        api.POST("/api/sync/push", {
          body: {
            ...envelope,
            operations: envelope.operations.map((o) => ({ ...o })),
            ...(left === undefined ? {} : { pending_after: Math.max(0, left) }),
          } as never,
          signal,
        }),
      );
      const err = error as unknown as { detail?: string; sync_epoch?: string } | undefined;
      if (response.ok && data) return { ok: true, response: data as unknown as PushResponse };
      if (response.status === 401 || response.status === 403)
        return { ok: false, kind: "auth", status: response.status, detail: err?.detail ?? "" };
      if (response.status === 409)
        return { ok: false, kind: "epoch_mismatch", currentEpoch: err?.sync_epoch ?? "" };
      return classifyFailure(response.status, err?.detail);
    },
  };
}

export async function countPending(storage: StoragePort): Promise<number> {
  return storage.read(
    async (tx) =>
      (await tx.listOperationsByState("local")).length +
      (await tx.listOperationsByState("pending")).length,
  );
}

export async function readLastPush(storage: StoragePort): Promise<LastPush | null> {
  const raw = await storage.read((tx) => tx.getMeta(LAST_PUSH_META));
  return raw ? (JSON.parse(raw) as LastPush) : null;
}

export async function readLastOk(storage: StoragePort): Promise<string | null> {
  return storage.read((tx) => tx.getMeta(LAST_OK_META));
}

export async function readHalted(storage: StoragePort): Promise<string | null> {
  const v = await storage.read((tx) => tx.getMeta(HALTED_META));
  return v || null;
}

export interface PushDeps {
  readonly api: ContractsClient;
  readonly storage: StoragePort;
  /** معرّف الطلب لكل جولة (UUID) — من المنصّة */
  readonly requestId: () => string;
  /** الوقوف بإشارة (تغيّر الجيل، سحب الجهاز، المحو) — سياسته على المنصّة */
  readonly onHalt?: (
    failure: Exclude<TransportFailure, { kind: "transient" }>,
    epoch: string,
  ) => Promise<void>;
  /**
   * جلسة مستخدم مكان جلسة الجهاز (403 `device_session_required` بعد دخول أو استئناف): تجديد جلسة
   * الجهاز ثم إعادة مرة — `true` إن جُدّدت (مراجعة 2026-10-19 B2، 0005 §١٧٨).
   */
  readonly renewDevice?: () => Promise<boolean>;
}

/** 403 بسبب جلسة مستخدم مكان جلسة الجهاز — يستحق تجديداً ثم إعادة واحدة. */
export function needsDeviceSession(status: number, detail: string | undefined): boolean {
  return status === 403 && detail === "device_session_required";
}

/**
 * محاولة رفع واحدة لكل ما هو معلّق محلياً؛ تعيد نتيجة `pushOnce` الأخيرة. بعد `MAX_AUTO_ATTEMPTS`
 * أعطال متتالية يقف الرفع التلقائي (`sync.halted`) ولا يستأنفه إلا الرفع اليدوي (`manual`).
 */
export function pushPending(
  deps: PushDeps,
  maxRounds = 10,
  opts: {
    manual?: boolean;
    /**
     * أقصى انتظار للمنادي بالملّي ثانية؛ `0` = حتى النهاية. الافتراضي `UI_PUSH_WAIT_MS` لنداء شاشة بعد
     * حفظ، وبلا حدّ للرفع اليدوي (المستخدم طلبه ويراقبه). الدورة الخلفية تمرّر `0`: تنتظر لتتابع
     * السحب بعده.
     */
    waitMs?: number;
  } = {},
): Promise<PushOnceOutcome> {
  const run = runPush(deps, maxRounds, opts);
  const waitMs = opts.waitMs ?? (opts.manual ? 0 : UI_PUSH_WAIT_MS);
  if (waitMs <= 0) return run;
  return new Promise<PushOnceOutcome>((resolve, reject) => {
    const timer = setTimeout(() => {
      // الرفع ماضٍ في الخلفية ونتيجته تُكتب في التخزين كعادتها؛ خطؤه بعد الآن لا يصعد بلا مستمع
      run.catch(() => undefined);
      resolve({ kind: "retry", failure: { kind: "transient", reason: "timeout" }, delayMs: 0 });
    }, waitMs);
    run.then(
      (out) => {
        clearTimeout(timer);
        resolve(out);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

async function runPush(
  deps: PushDeps,
  maxRounds: number,
  opts: { manual?: boolean },
): Promise<PushOnceOutcome> {
  const { storage } = deps;
  if (!recoveredStorages.has(storage)) {
    // قبل أي `await`: نداء ثانٍ متزامن في التشغيل نفسه لا يعيد ما هو في الطريق فعلاً
    recoveredStorages.add(storage);
    await recoverInFlight(storage);
  }
  const epoch = (await storage.read((tx) => tx.getMeta("sync_epoch"))) ?? "";
  const halted = await storage.read((tx) => tx.getMeta(HALTED_META));
  if (halted && !opts.manual) {
    const last = await readLastPush(storage);
    return {
      kind: "retry",
      failure: { kind: "transient", reason: "server_error", status: last?.status ?? 0 },
      delayMs: 0,
    };
  }
  const transport = createPushTransport(
    deps.api,
    async (sent) => (await countPending(storage)) - sent,
  );
  let out: PushOnceOutcome = { kind: "idle" };
  let renewed = false;
  const waiting = new Set<string>();
  for (let i = 0; i < maxRounds; i++) {
    const round = await pushOnce(storage, {
      transport,
      syncEpoch: epoch,
      requestId: deps.requestId(),
      skip: waiting,
    });
    // لم يبقَ غير المنتظِر: النتيجة نتيجة آخر نقل فعلي لا «لا شيء»
    if (round.kind === "idle" && waiting.size > 0) break;
    out = round;
    if (
      !renewed &&
      deps.renewDevice &&
      out.kind === "halt" &&
      out.failure.kind === "auth" &&
      needsDeviceSession(out.failure.status, out.failure.detail)
    ) {
      renewed = true;
      if (await deps.renewDevice()) {
        i--;
        continue;
      }
    }
    if (out.kind !== "applied") break;
    for (const id of out.waitingIds) waiting.add(id);
  }
  if (out.kind === "halt") await deps.onHalt?.(out.failure, epoch);
  await storage.transaction(async (tx) => {
    // الوقوف للخادم الذي يرفض («الشبكة تعمل والخادم يردّ بخطأ» — SYS-01) لا لانقطاع الشبكة
    if (out.kind === "retry" && out.failure.reason === "server_error") {
      const attempts = Number((await tx.getMeta("push_attempts")) ?? "0");
      if (attempts >= MAX_AUTO_ATTEMPTS) await tx.putMeta(HALTED_META, new Date().toISOString());
    } else if (out.kind === "halt" && out.failure.kind === "permanent") {
      // رفض دائم للظرف: الرفع التلقائي يقف من أول مرة ويُعلَن برمزه، ولا يستأنفه إلا الرفع اليدوي
      await tx.putMeta(HALTED_META, new Date().toISOString());
    } else if (out.kind === "applied" || out.kind === "idle") {
      await tx.putMeta(HALTED_META, "");
    }
  });
  // آخر محاولة رفع — تقرؤها POS-11 لتقول «الخادم ردّ بخطأ 500» باسمه لا «حدث خطأ»
  await storage.transaction((tx) =>
    tx.putMeta(
      LAST_PUSH_META,
      JSON.stringify({
        kind: out.kind,
        status:
          out.kind === "retry"
            ? out.failure.status
            : out.kind === "halt" && out.failure.kind === "permanent"
              ? out.failure.status
              : undefined,
        at: new Date().toISOString(),
      } satisfies LastPush),
    ),
  );
  return out;
}

export function createPullTransport(api: ContractsClient): PullTransport {
  return {
    async pull(envelope) {
      const { data, error, response } = await withTimeout(SYNC_REQUEST_TIMEOUT_MS, (signal) =>
        api.POST("/api/sync/pull", {
          body: {
            ...envelope,
            groups: [...envelope.groups],
            cursors: envelope.cursors.map((c) => ({ ...c })),
          },
          signal,
        }),
      );
      const err = error as unknown as { detail?: string; sync_epoch?: string } | undefined;
      if (response.ok && data) return { ok: true, response: data as unknown as PullPage };
      if (response.status === 401 || response.status === 403)
        return { ok: false, kind: "auth", status: response.status, detail: err?.detail ?? "" };
      if (response.status === 409)
        return { ok: false, kind: "epoch_mismatch", currentEpoch: err?.sync_epoch ?? "" };
      return classifyFailure(response.status, err?.detail);
    },
  };
}

/**
 * ما كتبته الأجهزة الأخرى إلى هذا الجهاز (docs/device-data-sync.md §٢). التوقف بإشارة — جيل جديد أو جهاز
 * مسحوب أو ممحوّ — سياسته سياسة الرفع نفسها (`onHalt`)، والعابر ينتظر الدورة التالية.
 */
export async function pullPending(deps: PushDeps): Promise<PullOutcome> {
  const run = () =>
    pullRemote(deps.storage, {
      transport: createPullTransport(deps.api),
      requestId: deps.requestId,
    });
  let out = await run();
  if (
    deps.renewDevice &&
    out.kind === "failed" &&
    out.failure.kind === "auth" &&
    needsDeviceSession(out.failure.status, out.failure.detail) &&
    (await deps.renewDevice())
  )
    out = await run();
  if (
    out.kind === "failed" &&
    (out.failure.kind === "auth" || out.failure.kind === "epoch_mismatch")
  ) {
    const epoch = (await deps.storage.read((tx) => tx.getMeta("sync_epoch"))) ?? "";
    await deps.onHalt?.(out.failure, epoch);
  }
  return out;
}

/** فحص الوصول: «هناك شبكة» ≠ «نجح الوصول» — ردٌّ مصادَق من الخادم يحدّث `sync.last_ok`. */
export async function checkReach(
  api: ContractsClient,
  storage: StoragePort,
  renewDevice?: () => Promise<boolean>,
): Promise<ReachStatus | null> {
  try {
    const status = () =>
      withTimeout(SYNC_REQUEST_TIMEOUT_MS, (signal) => api.GET("/api/sync/status", { signal }));
    let { data, response, error } = await status();
    const detail = (error as { detail?: string } | undefined)?.detail;
    if (renewDevice && needsDeviceSession(response.status, detail) && (await renewDevice())) {
      ({ data, response, error } = await status());
    }
    const body = data as unknown as ReachStatus | undefined;
    if (!response.ok || !body) return null;
    await storage.transaction((tx) => tx.putMeta(LAST_OK_META, new Date().toISOString()));
    return body;
  } catch {
    return null;
  }
}

/** «طابق الآن»: رفع يدوي يستأنف بعد الوقوف ثم فحص وصول — «رُفعت 12 عملية» لا «تمت المزامنة». */
export async function reconcileNow(
  deps: PushDeps,
): Promise<{ push: PushOnceOutcome; synced: number; reach: ReachStatus | null }> {
  const before = await countPending(deps.storage);
  const push = await pushPending(deps, 10, { manual: true });
  const after = await countPending(deps.storage);
  const reach = await checkReach(deps.api, deps.storage, deps.renewDevice);
  return { push, synced: Math.max(0, before - after), reach };
}
