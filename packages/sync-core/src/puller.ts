/**
 * ساحب ما كتبته الأجهزة الأخرى (docs/device-data-sync.md §٢؛ مراجعة 2026-12-23 م٧): يطلب المبيعات والمخزون
 * لفرع الجهاز من حيث وقف، صفحةً صفحة، ويسلّم كل صفحة لـ`applyRemotePage`. لا يعتمد جيلاً ولا يحسب رصيداً.
 */
import type { StoragePort } from "@sting/platform";

import { EPOCH_KEY } from "./epoch";
import type { PullPage } from "./pull-apply";
import {
  applyRemotePage,
  parsePullState,
  PULL_STATE_META,
  type PullCursor,
  resetRemote,
} from "./remote-docs";
import { EPOCH_CHANGE_META } from "./sync-log";
import { PROTOCOL_VERSION, type TransportFailure } from "./types";

export const PULL_EVERY_MS = 60_000;
export const PULL_GROUPS = ["sales", "inventory"] as const;
/** مستندات الأجهزة الأخرى على الجهاز: أول سحب يبدأ منها، والتقليم يحذف ما قبلها. */
export const REMOTE_WINDOW_DAYS = 30;
const PAGE_LIMIT = 500;
const MAX_PAGES = 10;

export interface PullEnvelope {
  readonly protocol_version: typeof PROTOCOL_VERSION;
  readonly sync_epoch: string;
  readonly request_id: string;
  readonly groups: readonly string[];
  readonly cursors: readonly PullCursor[];
  readonly limit: number;
  readonly window_days?: number;
}

export type PullTransportOutcome =
  { readonly ok: true; readonly response: PullPage } | ({ readonly ok: false } & TransportFailure);

export interface PullTransport {
  pull(envelope: PullEnvelope): Promise<PullTransportOutcome>;
}

export type PullOutcome =
  /** لم يحن الوقت، أو الجهاز غير مهيّأ، أو جيل ينتظر المصالحة. */
  | { readonly kind: "idle" }
  | {
      readonly kind: "applied";
      readonly confirmed: number;
      readonly documents: number;
      readonly caughtUp: boolean;
    }
  | { readonly kind: "failed"; readonly failure: TransportFailure };

export async function pullRemote(
  storage: StoragePort,
  options: {
    readonly transport: PullTransport;
    readonly requestId: () => string;
    readonly now?: () => Date;
    readonly maxPages?: number;
  },
): Promise<PullOutcome> {
  const now = options.now ?? (() => new Date());
  const maxPages = options.maxPages ?? MAX_PAGES;
  let confirmed = 0;
  let documents = 0;
  let restarted = false;
  for (let page = 0; page < maxPages; page++) {
    // الجيل والمؤشر يُقرآن قبل كل صفحة: مصالحة أو تبويب آخر قد غيّرهما أثناء الطلب السابق
    const [epoch, change, raw] = await storage.read(async (tx) => [
      await tx.getMeta(EPOCH_KEY),
      await tx.getMeta(EPOCH_CHANGE_META),
      await tx.getMeta(PULL_STATE_META),
    ]);
    if (!epoch || change) return { kind: "idle" };
    let state = parsePullState(raw);
    if (state && state.epoch !== epoch) {
      await resetRemote(storage);
      state = null;
    }
    if (page === 0 && state?.pulledAt) {
      // ساعة أُرجعت لا توقف السحب حتى تلحق
      const since = now().getTime() - Date.parse(state.pulledAt);
      if (since >= 0 && since < PULL_EVERY_MS) return { kind: "idle" };
    }
    let out: PullTransportOutcome;
    try {
      out = await options.transport.pull({
        protocol_version: PROTOCOL_VERSION,
        sync_epoch: epoch,
        request_id: options.requestId(),
        groups: PULL_GROUPS,
        cursors: state?.cursors ?? [],
        limit: PAGE_LIMIT,
        ...(state ? {} : { window_days: REMOTE_WINDOW_DAYS }),
      });
    } catch {
      out = { ok: false, kind: "transient", reason: "network" };
    }
    if (!out.ok) {
      // نُقل الجهاز إلى فرع آخر: مؤشرات الفرع السابق ومستنداته لم تعد له
      if (out.kind === "permanent" && out.detail === "cursor_forbidden" && !restarted) {
        restarted = true;
        await resetRemote(storage);
        continue;
      }
      return { kind: "failed", failure: out };
    }
    const applied = await applyRemotePage(storage, out.response, now);
    if (applied.kind === "stale_epoch") return { kind: "idle" };
    confirmed += applied.confirmed;
    documents += applied.documents;
    if (!out.response.has_more) return { kind: "applied", confirmed, documents, caughtUp: true };
  }
  return { kind: "applied", confirmed, documents, caughtUp: false };
}
