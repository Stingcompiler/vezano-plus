import type { ContractsClient } from "@sting/contracts";
import { MemoryStorage } from "@sting/platform/memory";
import {
  HALTED_META,
  type OperationDraft,
  type PushEnvelope,
  pushOnce,
  saveOperation,
} from "@sting/sync-core";
import { describe, expect, it, vi } from "vitest";

import {
  classifyFailure,
  countPending,
  pullPending,
  pushPending,
  readLastPush,
  SYNC_REQUEST_TIMEOUT_MS,
  UI_PUSH_WAIT_MS,
} from "./sync";

const draft: OperationDraft = {
  operationId: "00000000-0000-7000-8000-000000000001",
  kind: "sale",
  opVersion: 1,
  dependencies: [],
  members: [
    {
      entity: "sales.Sale",
      id: "00000000-0000-7000-8000-0000000000a1",
      schemaVersion: 1,
      payload: { invoice_number: "INV-1", total_minor: "10000" },
    },
  ],
};

/** عميل API يردّ على `/api/sync/push` بما يُملى عليه، ويعدّ النداءات. */
function fakeApi(reply: (env: PushEnvelope) => { status: number; body: unknown }) {
  const calls: PushEnvelope[] = [];
  const api = {
    POST: (_path: string, init: { body: PushEnvelope }) => {
      calls.push(init.body);
      const { status, body } = reply(init.body);
      const ok = status >= 200 && status < 300;
      return Promise.resolve({
        data: ok ? body : undefined,
        error: ok ? undefined : body,
        response: { ok, status },
      });
    },
  } as unknown as ContractsClient;
  return { api, calls };
}

const accept = (env: PushEnvelope) => ({
  status: 200,
  body: {
    protocol_version: 1,
    sync_epoch: env.sync_epoch,
    request_id: env.request_id,
    results: env.operations.map((op) => ({
      operation_id: op.operation_id,
      status: "accepted",
      member_receipts: [],
    })),
    server_seq_high: "1",
  },
});

let n = 0;
const requestId = () => `r${++n}`;

describe("تصنيف ردّ الخادم (مراجعة 2026-11-10 ع-٣، ع-١٠)", () => {
  it("5xx و408 و429 عابرة؛ وبقية 4xx دائمة برمزها", () => {
    expect(classifyFailure(500, undefined)).toMatchObject({
      kind: "transient",
      reason: "server_error",
    });
    expect(classifyFailure(503, "network_cut")).toMatchObject({ kind: "transient", status: 503 });
    expect(classifyFailure(408, undefined)).toMatchObject({ kind: "transient", reason: "timeout" });
    expect(classifyFailure(429, undefined)).toMatchObject({
      kind: "transient",
      reason: "rate_limited",
    });
    expect(classifyFailure(400, "protocol_version_unsupported")).toEqual({
      ok: false,
      kind: "permanent",
      status: 400,
      detail: "protocol_version_unsupported",
    });
    expect(classifyFailure(413, undefined)).toMatchObject({ kind: "permanent", status: 413 });
  });
});

describe("pushPending", () => {
  it("يسترد العالق «قيد الرفع» من تشغيل سابق عند أول رفع فيصل الخادم (ع-١)", async () => {
    const storage = new MemoryStorage();
    await saveOperation(storage, draft);
    // تشغيل سابق: الطلب خرج ولم يعد
    void pushOnce(storage, {
      transport: { push: () => new Promise(() => {}) },
      syncEpoch: "",
      requestId: "old",
    });
    await expect
      .poll(() => storage.read(async (tx) => (await tx.listOperationsByState("pending")).length))
      .toBe(1);

    const { api, calls } = fakeApi(accept);
    // الجولة الأخيرة `idle`: رُفع كل شيء في التي قبلها
    expect((await pushPending({ api, storage, requestId })).kind).toBe("idle");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.operations.map((o) => o.operation_id)).toEqual([draft.operationId]);
    expect(await countPending(storage)).toBe(0);
  });

  it("لا يعيد ما هو في الطريق فعلاً: نداء ثانٍ في التشغيل نفسه لا يسترد", async () => {
    const storage = new MemoryStorage();
    await saveOperation(storage, draft);
    let release: (v: { status: number; body: unknown }) => void = () => {};
    const calls: PushEnvelope[] = [];
    const api = {
      POST: (_p: string, init: { body: PushEnvelope }) => {
        calls.push(init.body);
        return new Promise((resolve) => {
          release = ({ status, body }) =>
            resolve({ data: body, error: undefined, response: { ok: true, status } });
        });
      },
    } as unknown as ContractsClient;
    const first = pushPending({ api, storage, requestId });
    await expect.poll(() => calls.length).toBe(1);
    // رفع ثانٍ والأول في الطريق: لا شيء `local` ولا استرداد — لا طلب ثانٍ
    const second = await pushPending({ api, storage, requestId });
    expect(second.kind).toBe("idle");
    expect(calls).toHaveLength(1);
    release(accept(calls[0]!));
    expect((await first).kind).toBe("idle");
    expect(calls).toHaveLength(1);
    expect(await countPending(storage)).toBe(0);
  });

  it("رفض دائم (400 إصدار البروتوكول): وقوف معلَن برمزه من أول مرة بلا إعادة تلقائية (ع-١٠)", async () => {
    const storage = new MemoryStorage();
    await saveOperation(storage, draft);
    const { api, calls } = fakeApi(() => ({
      status: 400,
      body: { detail: "protocol_version_unsupported", sync_epoch: null },
    }));
    const halts: unknown[] = [];
    const deps = {
      api,
      storage,
      requestId,
      onHalt: (failure: unknown) => {
        halts.push(failure);
        return Promise.resolve();
      },
    };
    const out = await pushPending(deps);
    expect(out).toMatchObject({
      kind: "halt",
      failure: { kind: "permanent", status: 400, detail: "protocol_version_unsupported" },
    });
    expect(halts).toHaveLength(1);
    expect(await storage.read((tx) => tx.getMeta(HALTED_META))).toBeTruthy();
    expect(await readLastPush(storage)).toMatchObject({ kind: "halt", status: 400 });
    // العملية محفوظة في الطابور لا محجورة ولا ضائعة
    expect(await storage.read(async (tx) => (await tx.listOperationsByState("local")).length)).toBe(
      1,
    );
    // الرفع التلقائي واقف: لا طلب جديد؛ اليدوي يحاول
    await pushPending(deps);
    await pushPending(deps);
    expect(calls).toHaveLength(1);
    await pushPending(deps, 10, { manual: true });
    expect(calls).toHaveLength(2);
  });

  it("5xx عابر: يُعاد حتى ثلاث محاولات ثم يقف، والنجاح اللاحق يرفع الوقوف", async () => {
    const storage = new MemoryStorage();
    await saveOperation(storage, draft);
    let status = 500;
    const { api, calls } = fakeApi((env) => (status === 200 ? accept(env) : { status, body: {} }));
    const deps = { api, storage, requestId };
    for (let i = 0; i < 3; i++) expect((await pushPending(deps)).kind).toBe("retry");
    expect(calls).toHaveLength(3);
    expect(await storage.read((tx) => tx.getMeta(HALTED_META))).toBeTruthy();
    await pushPending(deps);
    expect(calls).toHaveLength(3);
    status = 200;
    expect((await pushPending(deps, 10, { manual: true })).kind).toBe("idle");
    expect(calls).toHaveLength(4);
    expect(await countPending(storage)).toBe(0);
    expect(await storage.read((tx) => tx.getMeta(HALTED_META))).toBe("");
  });

  it("عمليات تنتظر أباً مفقوداً لا تملأ الدفعة ولا تحبس ما بعدها (مراجعة 2026-12-23 م١٨)", async () => {
    const storage = new MemoryStorage();
    const id = (i: number) => `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`;
    for (let i = 1; i <= 51; i++)
      await saveOperation(storage, {
        ...draft,
        operationId: id(i),
        members: [{ ...draft.members[0]!, id: id(1000 + i) }],
      });
    const last = id(51);
    const { api, calls } = fakeApi((env) => ({
      status: 200,
      body: {
        ...(accept(env).body as object),
        results: env.operations.map((op) => ({
          operation_id: op.operation_id,
          status: op.operation_id === last ? "accepted" : "pending_dependency",
          member_receipts: [],
        })),
      },
    }));
    const out = await pushPending({ api, storage, requestId });
    expect(out).toMatchObject({ kind: "applied", synced: 1 });
    // نقلان: الخمسون المنتظِرة ثم الأخيرة — بلا إعادة المنتظِر في الجولة نفسها
    expect(calls.map((c) => c.operations.length)).toEqual([50, 1]);
    expect(await countPending(storage)).toBe(50);
    // والدورة التالية تجرّبها من جديد
    await pushPending({ api, storage, requestId });
    expect(calls[2]?.operations).toHaveLength(50);
  });
});

describe("الانتظار والمهلة (مراجعة 2026-12-24 ج٨)", () => {
  /** خادم لا يردّ: الطلب يبقى معلّقاً حتى يُجهَض بإشارته، كواي فاي متصل بلا إنترنت. */
  function hangingApi() {
    const signals: AbortSignal[] = [];
    const api = {
      POST: (_path: string, init: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          if (init.signal) {
            signals.push(init.signal);
            init.signal.addEventListener("abort", () => reject(new Error("aborted")));
          }
        }),
    } as unknown as ContractsClient;
    return { api, signals };
  }

  it("شاشة بعد الحفظ لا تنتظر خادماً لا يردّ: تعود بعابر «مهلة» والعملية باقية للرفع", async () => {
    vi.useFakeTimers();
    try {
      const storage = new MemoryStorage();
      await saveOperation(storage, draft);
      const { api, signals } = hangingApi();
      let settled: string | undefined;
      void pushPending({ api, storage, requestId }).then((out) => {
        settled = out.kind === "retry" ? out.failure.reason : out.kind;
      });
      await vi.advanceTimersByTimeAsync(UI_PUSH_WAIT_MS - 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe("timeout");
      // الطلب نفسه ما زال في الطريق، ويُجهَض عند مهلة الطلب فتعود العملية محلية تُعاد لاحقاً
      expect(signals[0]?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(SYNC_REQUEST_TIMEOUT_MS);
      expect(signals[0]?.aborted).toBe(true);
      await vi.waitFor(async () => expect(await countPending(storage)).toBe(1));
      expect((await readLastPush(storage))?.kind).toBe("retry");
    } finally {
      vi.useRealTimers();
    }
  });

  it("الدورة الخلفية (waitMs: 0) تنتظر حتى مهلة الطلب، والرفع اليدوي بلا حدّ انتظار", async () => {
    vi.useFakeTimers();
    try {
      const storage = new MemoryStorage();
      await saveOperation(storage, draft);
      const { api } = hangingApi();
      let settled: string | undefined;
      void pushPending({ api, storage, requestId }, 10, { waitMs: 0 }).then((out) => {
        settled = out.kind === "retry" ? out.failure.reason : out.kind;
      });
      await vi.advanceTimersByTimeAsync(UI_PUSH_WAIT_MS + 1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(SYNC_REQUEST_TIMEOUT_MS);
      await vi.waitFor(() => expect(settled).toBe("network"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("ردّ سريع لا يترك مؤقّتاً خلفه", async () => {
    vi.useFakeTimers();
    try {
      const storage = new MemoryStorage();
      await saveOperation(storage, draft);
      const { api } = fakeApi(accept);
      expect((await pushPending({ api, storage, requestId })).kind).toBe("idle");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("السحب عبر عميل العقود (docs/device-data-sync.md)", () => {
  const ready = async () => {
    const storage = new MemoryStorage();
    await storage.transaction((tx) => tx.putMeta("sync_epoch", "E1"));
    return storage;
  };
  const deps = (reply: (env: PushEnvelope) => { status: number; body: unknown }) => {
    const { api, calls } = fakeApi(reply);
    return { api, calls };
  };

  it("جيل جديد أو جهاز مسحوب يمرّ إلى onHalt، والعابر لا", async () => {
    for (const [status, body, kind] of [
      [409, { detail: "epoch_mismatch", sync_epoch: "E2" }, "epoch_mismatch"],
      [403, { detail: "device_revoked" }, "auth"],
      [503, {}, null],
    ] as const) {
      const storage = await ready();
      const halts: string[] = [];
      const { api } = deps(() => ({ status, body }));
      await pullPending({
        api,
        storage,
        requestId: () => "r",
        onHalt: (f, epoch) => {
          halts.push(`${f.kind}:${epoch}`);
          return Promise.resolve();
        },
      });
      expect(halts).toEqual(kind ? [`${kind}:E1`] : []);
    }
  });

  it("بلا جلسة جهاز: تُجدَّد مرة ثم يُعاد السحب", async () => {
    const storage = await ready();
    let renewed = 0;
    const { api, calls } = deps(() =>
      renewed
        ? {
            status: 200,
            body: {
              sync_epoch: "E1",
              entities: [],
              operation_projections: [],
              cursors: [],
              has_more: false,
            },
          }
        : { status: 403, body: { detail: "device_session_required" } },
    );
    const out = await pullPending({
      api,
      storage,
      requestId: () => "r",
      renewDevice: () => Promise.resolve(++renewed > 0),
    });
    expect(out).toMatchObject({ kind: "applied", caughtUp: true });
    expect([renewed, calls.length]).toEqual([1, 2]);
  });
});
