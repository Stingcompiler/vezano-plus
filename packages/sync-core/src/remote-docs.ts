/**
 * مستندات الأجهزة الأخرى على هذا الجهاز (docs/device-data-sync.md §٢.٢–٢.٤؛ مراجعة 2026-12-23 م٧).
 *
 * **مستند لا رقم.** تعيش تحت `remote:` وحدها، ولا تقرؤها أي دالة رصيد أو وردية أو تقرير: رصيد الخادم
 * يشملها، وجمعها عليه يعدّ البيع مرتين. أثرها على الأرصدة علامة «تغيّر» تُعجّل جلب رقم الخادم.
 *
 * تنبيه Dexie: كل `await` داخل المعاملة على `tx` مباشرةً.
 */
import type { StoragePort, StoredOperation } from "@sting/platform";

import { EPOCH_KEY } from "./epoch";
import { acceptedOperation, appended } from "./pusher";
import type { PullEntity, PullPage } from "./pull-apply";
import type { LocalSale } from "./sale-local";
import { attemptsKey } from "./sync-log";

export const REMOTE_PREFIX = "remote:";
export const REMOTE_SALE_PREFIX = "remote:sales.Sale:";
export const REMOTE_RETURN_PREFIX = "remote:sales.SaleReturn:";
export const REMOTE_RECEIPT_PREFIX = "remote:parties.PaymentReceipt:";
/** المفتاح معرّف الفاتورة الملغاة لا معرّف المستند العكسي. */
export const REMOTE_REVERSAL_PREFIX = "remote:sales.SaleReversal:";
/** أعضاء عملية انقسمت بين صفحتين — لا تُعرض حتى تكتمل (ACC-43). */
export const REMOTE_PART_PREFIX = "remote.part:";

export const PULL_STATE_META = "pull.state";
/** رصيد الخادم للأطراف أو للمخزون تغيّر من جهاز آخر ولم يُجلب بعد. القيمة تميّز كل تغيّر. */
export const PARTIES_DIRTY_META = "parties.dirty";
export const STOCK_DIRTY_META = "inventory.dirty";

export type PullCursor = PullPage["cursors"][number];

export interface PullState {
  readonly epoch: string;
  readonly cursors: readonly PullCursor[];
  /** آخر مرة لحق فيها الجهاز بالخادم (بلا صفحات باقية) — فارغ حتى أول مرة. */
  readonly pulledAt: string;
}

/** مرتجع كما يعيده الخادم في `GET /api/sales/{id}` (`returns`). */
export interface ServerReturnRow {
  readonly id: string;
  readonly cash_minor: string;
  readonly bank_minor?: string | undefined;
  readonly credit_minor: string;
  readonly lines: readonly { readonly sale_line_id: string; readonly qty_milli: string }[];
}

export interface RemoteReturn extends ServerReturnRow {
  readonly return_number: string;
  readonly sale_id: string;
  readonly occurred_at: string;
}

export interface RemoteReceipt {
  readonly id: string;
  readonly receipt_number: string;
  readonly party_id: string;
  readonly kind: string;
  readonly method: string;
  readonly amount_minor: string;
  readonly occurred_at: string;
}

type Payload = Record<string, unknown>;
type Part = Pick<PullEntity, "entity" | "id" | "payload" | "server_seq">;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const amount = (v: unknown): bigint => (/^-?\d+$/.test(str(v)) ? BigInt(str(v)) : 0n);
const memberKey = (m: { readonly entity: string; readonly id: string }) => `${m.entity}|${m.id}`;

export function parsePullState(raw: string | null): PullState | null {
  return raw ? (JSON.parse(raw) as PullState) : null;
}

/** نصّ واحد للمحتوى الواحد مهما اختلف ترتيب الحقول (JSONB على الخادم لا يحفظه). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** هل ما عند الخادم هو هذه العملية عضواً عضواً؟ هوية واحدة بمحتويين (جهاز مستنسَخ) ليست قبولاً. */
function sameContent(op: StoredOperation, parts: ReadonlyMap<string, Part>): boolean {
  return (
    parts.size === op.members.length &&
    op.members.every((m) => {
      const p = parts.get(memberKey(m));
      return p !== undefined && canonical(p.payload) === canonical(m.payload);
    })
  );
}

function saleDoc(operationId: string, head: Part, parts: readonly Part[]): LocalSale {
  const h = head.payload;
  const of = (entity: string) => parts.filter((p) => p.entity === entity).map((p) => p.payload);
  const payments = of("sales.Payment");
  const sum = (method: string) =>
    payments
      .filter((p) => p["method"] === method)
      .reduce((a, p) => a + amount(p["amount_minor"]), 0n)
      .toString();
  const cash = payments.find((p) => p["method"] === "cash");
  const reference = str(payments.find((p) => p["method"] === "bank")?.["reference"]);
  return {
    id: head.id,
    invoice_number: str(h["invoice_number"]),
    shift_id: str(h["shift_id"]),
    branch_id: str(h["branch_id"]),
    device_id: str(h["device_id"]),
    user_id: str(h["user_id"]),
    // الحدث يحمل المعرّفات؛ اسم العميل يُقرأ من نسخة الأطراف عند العرض
    user_name: "",
    party_id: str(h["party_id"]),
    party_name: "",
    subtotal_minor: str(h["subtotal_minor"]) || "0",
    discount_minor: str(h["discount_minor"]) || "0",
    total_minor: str(h["total_minor"]) || "0",
    cash_minor: sum("cash"),
    bank_minor: sum("bank"),
    credit_minor: sum("credit"),
    received_minor: str(cash?.["received_minor"]),
    change_minor: str(cash?.["change_minor"]),
    ...(reference ? { bank_reference: reference } : {}),
    lines: of("sales.SaleLine")
      .sort((a, b) => Number(a["sort_order"] ?? 0) - Number(b["sort_order"] ?? 0))
      .map((l) => ({
        id: str(l["line_id"]),
        item_id: str(l["item_id"]),
        item_name: str(l["item_name"]),
        unit_code: str(l["unit_code"]),
        factor_milli: str(l["factor_milli"]) || "1000",
        qty_milli: str(l["qty_milli"]) || "0",
        decimal_places: 3,
        unit_price_minor: str(l["unit_price_minor"]) || "0",
        line_total_minor: str(l["line_total_minor"]) || "0",
        manual_price: Boolean(l["manual_price"]),
      })),
    business_date: str(h["business_date"]),
    occurred_at: str(h["occurred_at"]),
    operation_id: operationId,
  };
}

function returnDoc(head: Part, parts: readonly Part[]): RemoteReturn {
  const h = head.payload;
  return {
    id: head.id,
    return_number: str(h["return_number"]),
    sale_id: str(h["sale_id"]),
    cash_minor: str(h["cash_minor"]) || "0",
    bank_minor: str(h["bank_minor"]) || "0",
    credit_minor: str(h["credit_minor"]) || "0",
    lines: parts
      .filter((p) => p.entity === "sales.SaleReturnLine")
      .map((p) => ({
        sale_line_id: str(p.payload["sale_line_id"]),
        qty_milli: str(p.payload["qty_milli"]) || "0",
      })),
    occurred_at: str(h["occurred_at"]),
  };
}

function receiptDoc(head: Part): RemoteReceipt {
  const h = head.payload;
  return {
    id: head.id,
    receipt_number: str(h["receipt_number"]),
    party_id: str(h["party_id"]),
    kind: str(h["kind"]),
    method: str(h["method"]),
    amount_minor: str(h["amount_minor"]) || "0",
    occurred_at: str(h["occurred_at"]),
  };
}

const DOC_KINDS: ReadonlySet<string> = new Set(["sale", "sale_return", "payment_receipt"]);

/** المستند الذي تصفه عملية مكتملة من هذه الأنواع. */
function docOf(
  operationId: string,
  parts: readonly Part[],
): { key: string; value: Payload } | null {
  for (const p of parts) {
    if (p.entity === "sales.Sale")
      return { key: REMOTE_SALE_PREFIX + p.id, value: { ...saleDoc(operationId, p, parts) } };
    if (p.entity === "sales.SaleReturn")
      return { key: REMOTE_RETURN_PREFIX + p.id, value: { ...returnDoc(p, parts) } };
    if (p.entity === "parties.PaymentReceipt")
      return { key: REMOTE_RECEIPT_PREFIX + p.id, value: { ...receiptDoc(p) } };
  }
  return null;
}

/** هل يغيّر هذا الكيان ذمّة طرف؟ البيع النقدي لا يستدعي جلب قائمة الأطراف. */
function touchesParties(e: PullEntity): boolean {
  switch (e.entity) {
    case "sales.Payment":
      return e.payload["method"] === "credit";
    case "sales.SaleReturn":
      return amount(e.payload["credit_minor"]) > 0n;
    case "inventory.GoodsReceipt":
      return Boolean(e.payload["party_id"]);
    case "sales.SaleReversal":
    case "parties.PaymentReceipt":
      return true;
    default:
      return false;
  }
}

function mergeCursors(
  current: readonly PullCursor[],
  incoming: readonly PullCursor[],
): PullCursor[] {
  const key = (c: PullCursor) => `${c.scope}|${c.scope_id ?? ""}|${c.entity_group}`;
  const out = new Map(current.map((c) => [key(c), c]));
  for (const c of incoming) {
    const cur = out.get(key(c));
    if (!cur || BigInt(c.server_seq) > BigInt(cur.server_seq)) out.set(key(c), c);
  }
  return [...out.values()];
}

export type ApplyRemoteOutcome =
  | { readonly kind: "stale_epoch" }
  | {
      readonly kind: "applied";
      /** عمليات هذا الجهاز التي أثبت السحب قبولها. */
      readonly confirmed: number;
      readonly documents: number;
      readonly waiting: number;
    };

/**
 * يطبّق صفحة سحب مع مؤشرها وعلامتي الأرصدة في معاملة واحدة. إعادة الصفحة نفسها لا تغيّر شيئاً، وصفحة
 * من غير الجيل المعتمد لحظة الكتابة تُهمل.
 */
export async function applyRemotePage(
  storage: StoragePort,
  page: PullPage,
  now: () => Date = () => new Date(),
): Promise<ApplyRemoteOutcome> {
  return storage.transaction(async (tx) => {
    if ((await tx.getMeta(EPOCH_KEY)) !== page.sync_epoch) return { kind: "stale_epoch" };
    const saved = parsePullState(await tx.getMeta(PULL_STATE_META));
    const state = saved?.epoch === page.sync_epoch ? saved : null;
    let confirmed = 0;
    let documents = 0;
    let waiting = 0;
    let parties = false;
    let stock = false;

    const arrived = new Map<string, PullEntity[]>();
    for (const e of page.entities) {
      const list = arrived.get(e.operation_id);
      if (list) list.push(e);
      else arrived.set(e.operation_id, [e]);
    }
    const foreign = (list: readonly PullEntity[]) => {
      parties ||= list.some(touchesParties);
      stock ||= list.some(
        (e) => e.entity.startsWith("inventory.") || e.entity === "sales.SaleReversal",
      );
    };

    for (const e of arrived.get("") ?? []) {
      if (e.entity !== "sales.SaleReversal") continue;
      await tx.putProjection({
        key: REMOTE_REVERSAL_PREFIX + str(e.payload["sale_id"]),
        value: { ...e.payload },
      });
      documents++;
    }
    foreign(arrived.get("") ?? []);

    for (const p of page.operation_projections) {
      const local = await tx.getOperation(p.operation_id);
      if (!local) foreign(arrived.get(p.operation_id) ?? []);
      // صدى عملية مؤكدة بأرقامها، أو نوع بلا مستند (تحويل عُدّل رأسه وحده لا تكتمل أعضاؤه أبداً)
      const wanted = local
        ? local.state !== "synced" || local.members.some((m) => m.serverSeq === null)
        : DOC_KINDS.has(p.kind);
      if (!wanted) continue;
      const partKey = REMOTE_PART_PREFIX + p.operation_id;
      const held = await tx.getProjection(partKey);
      const parts = new Map<string, Part>();
      for (const m of (held?.value["parts"] as readonly Part[] | undefined) ?? [])
        parts.set(memberKey(m), m);
      for (const { entity, id, payload, server_seq } of arrived.get(p.operation_id) ?? [])
        parts.set(memberKey({ entity, id }), { entity, id, payload, server_seq });

      if (!p.authorized_complete || !p.members.every((m) => parts.has(memberKey(m)))) {
        await tx.putProjection({
          key: partKey,
          value: { parts: [...parts.values()], received_at: now().toISOString() },
        });
        waiting++;
        continue;
      }
      if (held) await tx.deleteProjection(partKey);

      if (!local) {
        const doc = docOf(p.operation_id, [...parts.values()]);
        if (!doc) continue;
        await tx.putProjection(doc);
        documents++;
        continue;
      }
      // عملية هذا الجهاز لا تُنسخ: يثبت قبولها، أو تُملأ أرقامها بعد مصالحة الجيل
      if (!sameContent(local, parts)) continue;
      await tx.putOperation(acceptedOperation(local, [...parts.values()]));
      if (local.state === "synced") continue;
      await tx.putMeta(
        attemptsKey(local.operationId),
        appended(await tx.getMeta(attemptsKey(local.operationId)), {
          at: now().toISOString(),
          event: "duplicate",
        }),
      );
      confirmed++;
    }

    const cursors = mergeCursors(state?.cursors ?? [], page.cursors);
    const high = cursors.reduce(
      (a, c) => (BigInt(c.server_seq) > a ? BigInt(c.server_seq) : a),
      0n,
    );
    const mark = `${page.sync_epoch}:${high}`;
    if (parties) await tx.putMeta(PARTIES_DIRTY_META, mark);
    if (stock) await tx.putMeta(STOCK_DIRTY_META, mark);
    const next: PullState = {
      epoch: page.sync_epoch,
      cursors,
      pulledAt: page.has_more ? (state?.pulledAt ?? "") : now().toISOString(),
    };
    await tx.putMeta(PULL_STATE_META, JSON.stringify(next));
    return { kind: "applied", confirmed, documents, waiting };
  });
}

/** بداية جديدة (جيل آخر، أو فرع آخر): المستندات المسحوبة ومؤشرها. عمليات الجهاز لا تُمسّ. */
export async function resetRemote(storage: StoragePort): Promise<void> {
  await storage.transaction(async (tx) => {
    for (const r of await tx.listProjections(REMOTE_PREFIX)) await tx.deleteProjection(r.key);
    for (const r of await tx.listProjections(REMOTE_PART_PREFIX)) await tx.deleteProjection(r.key);
    await tx.deleteMeta(PULL_STATE_META);
  });
}
