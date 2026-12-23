/**
 * تقليم قاعدة الجهاز (docs/device-data-sync.md §٣؛ مراجعة 2026-12-23 م١١): كانت تكبر بلا حدّ.
 *
 * يُحذف ما أكّده الخادم وخرج من نافذة العرض ولا يحتاجه رقم ولا مرتجع ولا معلّق. الوحدة **الوردية كلها**
 * بعملياتها وإسقاطاتها في معاملة واحدة: إسقاط بيع بلا عمليته يُقرأ «غير مؤكد» فيُعدّ فوق رصيد الخادم.
 * القائمة بيضاء: نوع عملية غير مذكور هنا يبقى.
 *
 * تنبيه Dexie: كل `await` داخل المعاملة على `tx` مباشرةً.
 */
import type { ProjectionRow, StoragePort, StoredOperation } from "@sting/platform";

import { RESTORE_HELD_META, RESTORE_PROGRESS_META } from "./backup";
import { COUNT_SESSION_PREFIX } from "./count-local";
import { coveredBySeq, partyCoverage } from "./coverage";
import { EPOCH_KEY } from "./epoch";
import { GOODS_RECEIPT_PREFIX } from "./goods-receipt-local";
import { PARTIES_MATCH_META } from "./parties-list";
import { PARTY_PREFIX } from "./parties-local";
import { BALANCE_MATCH_META } from "./pos-local";
import { REMOTE_WINDOW_DAYS } from "./puller";
import { RECEIPT_PREFIX } from "./receipt-local";
import {
  parsePullState,
  PULL_STATE_META,
  REMOTE_PART_PREFIX,
  REMOTE_PREFIX,
  REMOTE_RETURN_PREFIX,
  REMOTE_REVERSAL_PREFIX,
} from "./remote-docs";
import { RETURN_PREFIX } from "./return-local";
import { LAST_SALE_META, SALE_PREFIX, SALE_PRINTS_META } from "./sale-local";
import {
  MOVEMENT_PREFIX,
  SHIFT_CLOSED_LOCAL_META,
  SHIFT_OPEN_META,
  SHIFT_PREFIX,
} from "./shift-local";
import { attemptsKey, EPOCH_CHANGE_META, type AttemptEntry } from "./sync-log";

export const PRUNED_META = "prune.done_at";
/** النافذة المعلنة (§٨.١١، §١٤.١): «90 يوماً محلياً؛ الأقدم يحتاج اتصالاً». */
export const LOCAL_WINDOW_DAYS = 90;
const DAY_MS = 86_400_000;
const PULL_FRESH_MS = 3_600_000;
/** وحدات الدورة الواحدة: أول تقليم على جهاز قديم يتوزّع فلا يحبس البيع خلف معاملة طويلة. */
const MAX_UNITS = 10;

const SHIFT_KINDS: ReadonlySet<string> = new Set([
  "shift_open",
  "sale",
  "sale_return",
  "payment_receipt",
  "cash_movement",
  "credit_override",
  "shift_close",
]);
const SINGLE_KINDS: ReadonlySet<string> = new Set([
  "stock_receipt",
  "count_session",
  "discount_override",
]);
const SHIFT_ROWS = [SALE_PREFIX, RETURN_PREFIX, RECEIPT_PREFIX, MOVEMENT_PREFIX] as const;
const SINGLE_ROWS = [GOODS_RECEIPT_PREFIX, COUNT_SESSION_PREFIX] as const;

export interface PruneOutcome {
  readonly units: number;
  readonly operations: number;
  readonly documents: number;
  /** بقي ما يُقلَّم — الدورة التالية تكمل. */
  readonly more: boolean;
}

interface Unit {
  readonly ops: readonly StoredOperation[];
  readonly keys: readonly string[];
  readonly meta: readonly string[];
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const head = (op: StoredOperation, field: string): string => {
  for (const m of op.members) if (text(m.payload[field])) return text(m.payload[field]);
  return "";
};

const shiftIdOf = (raw: string | null): string =>
  raw ? text((JSON.parse(raw) as Record<string, unknown>)["shift_id"]) : "";

/** كل نص في حمولات العمليات غير المستقرة واعتماداتها — ما تذكره يبقى. */
function mentioned(ops: readonly StoredOperation[]): ReadonlySet<string> {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.add(v);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  for (const op of ops) {
    op.dependencies.forEach((d) => out.add(d));
    op.members.forEach((m) => walk(m.payload));
  }
  return out;
}

const settled = (op: StoredOperation): boolean =>
  op.state === "synced" && op.members.every((m) => m.serverSeq !== null);

const touches = (ops: readonly StoredOperation[], ids: ReadonlySet<string>): boolean =>
  ops.some((op) => ids.has(op.operationId) || op.members.some((m) => ids.has(m.id)));

/** وقت كل عملية، ولا يسبق ما أُنشئ قبلها: ساعة رجعت سنة لا تجعل بيع اليوم قديماً. */
function operationTimes(ops: readonly StoredOperation[], clock: number): Map<string, number> {
  const out = new Map<string, number>();
  let floor = 0;
  for (const op of [...ops].sort((a, b) => a.createdLocalSeq - b.createdLocalSeq)) {
    const own = Math.max(
      ...op.members.map((m) => Date.parse(text(m.payload["occurred_at"]))).filter((t) => t > 0),
    );
    // بلا وقت مقروء (‎-Infinity): لا يُعرف عمره فلا يُحذف
    const time = Number.isFinite(own) ? Math.max(own, floor) : Infinity;
    if (time <= clock) floor = time;
    out.set(op.operationId, time);
  }
  return out;
}

/**
 * يقلّم ما استوفى الشروط، مرة في اليوم بعد سحب لحق بالخادم. `null`: لم يحن وقته أو أن شيئاً قائماً يمنعه
 * (معلّق رفع، تبدّل جيل، استعادة نسخة، بلا وقت خادمي).
 */
export async function pruneLocal(
  storage: StoragePort,
  now: () => Date = () => new Date(),
  maxUnits = MAX_UNITS,
): Promise<PruneOutcome | null> {
  const device = now().getTime();
  const gate = await storage.read(async (tx) => ({
    last: await tx.getMeta(PRUNED_META),
    epoch: await tx.getMeta(EPOCH_KEY),
    change: await tx.getMeta(EPOCH_CHANGE_META),
    restoring: await tx.getMeta(RESTORE_PROGRESS_META),
    pull: await tx.getMeta(PULL_STATE_META),
    parties: await tx.getMeta(PARTIES_MATCH_META),
    stock: await tx.getMeta(BALANCE_MATCH_META),
  }));
  const since = device - Date.parse(gate.last ?? "");
  if (since >= 0 && since < DAY_MS) return null;
  const pull = parsePullState(gate.pull);
  if (!gate.epoch || gate.change || gate.restoring || pull?.epoch !== gate.epoch) return null;
  if (!(Math.abs(device - Date.parse(pull.pulledAt)) < PULL_FRESH_MS)) return null;
  // «الآن» الأقدم من ساعة الجهاز ووقت الخادم: ساعة قُدّمت سنة لا تحذف شيئاً
  const server = Math.max(
    ...[gate.parties, gate.stock].map((t) => Date.parse(t ?? "")).filter((t) => t > 0),
  );
  if (!Number.isFinite(server)) return null;
  const clock = Math.min(device, server);

  const planned = await planUnits(storage, clock, maxUnits);
  if (!planned) return null;
  let operations = 0;
  for (const unit of planned.units) {
    const done = await storage.transaction(async (tx) => {
      // ما قُرئ في التخطيط ما زال صحيحاً: لا حفظ جديد، ولا جيل، ولا استعادة، ولا إعادة إلى الطابور
      if ((await tx.currentLocalSeq()) !== planned.seq) return false;
      if ((await tx.getMeta(EPOCH_KEY)) !== gate.epoch) return false;
      if (await tx.getMeta(EPOCH_CHANGE_META)) return false;
      if (await tx.getMeta(RESTORE_PROGRESS_META)) return false;
      for (const op of unit.ops) {
        const current = await tx.getOperation(op.operationId);
        if (!current || !settled(current)) return false;
      }
      const unsettled = [
        ...(await tx.listOperationsByState("local")),
        ...(await tx.listOperationsByState("pending")),
        ...(await tx.listOperationsByState("conflict")),
        ...(await tx.listOperationsByState("quarantined")),
      ];
      if (touches(unit.ops, mentioned(unsettled))) return false;
      for (const key of unit.keys) await tx.deleteProjection(key);
      for (const key of unit.meta) await tx.deleteMeta(key);
      for (const op of unit.ops) await tx.deleteOperation(op.operationId);
      return true;
    });
    // تغيّر شيء أثناء العمل: ما حُذف حُذف كاملاً، والباقي لدورة تالية بتخطيط جديد
    if (!done) return null;
    operations += unit.ops.length;
  }
  const documents = await pruneRemote(storage, clock);
  if (!planned.more)
    await storage.transaction((tx) => tx.putMeta(PRUNED_META, new Date(device).toISOString()));
  return { units: planned.units.length, operations, documents, more: planned.more };
}

async function planUnits(
  storage: StoragePort,
  clock: number,
  maxUnits: number,
): Promise<{ units: Unit[]; more: boolean; seq: number } | null> {
  return storage.read(async (tx) => {
    const seq = await tx.currentLocalSeq();
    const waiting = [
      ...(await tx.listOperationsByState("local")),
      ...(await tx.listOperationsByState("pending")),
    ];
    if (waiting.length > 0) return null;
    const stuck = [
      ...(await tx.listOperationsByState("conflict")),
      ...(await tx.listOperationsByState("quarantined")),
    ];
    const ops = [...stuck, ...(await tx.listOperationsByState("synced"))];
    const cutoff = clock - LOCAL_WINDOW_DAYS * DAY_MS;
    const times = operationTimes(ops, clock);
    const kept = mentioned(stuck);
    const held = (await tx.getMeta(RESTORE_HELD_META)) ?? "";
    const lastSale = (await tx.getMeta(LAST_SALE_META)) ?? "";
    const shiftsKept = [
      shiftIdOf(await tx.getMeta(SHIFT_OPEN_META)),
      shiftIdOf(await tx.getMeta(SHIFT_CLOSED_LOCAL_META)),
    ];
    const rows: ProjectionRow[] = [];
    for (const prefix of [...SHIFT_ROWS, ...SINGLE_ROWS])
      rows.push(...(await tx.listProjections(prefix)));
    const shifts = new Map(
      (await tx.listProjections(SHIFT_PREFIX)).map((r) => [
        r.key.slice(SHIFT_PREFIX.length),
        r.value,
      ]),
    );
    const epoch = await tx.getMeta(EPOCH_KEY);
    const coverage = new Map(
      (await tx.listProjections(PARTY_PREFIX)).map((r) => [
        r.key.slice(PARTY_PREFIX.length),
        partyCoverage(r, epoch),
      ]),
    );

    // العملية ← ورديتها: من حمولتها، أو من عملية تعتمد عليها (تجاوز الائتمان يعتمد على بيعه)
    const byId = new Map(ops.map((o) => [o.operationId, o]));
    const shiftOf = (op: StoredOperation): string => {
      const own = head(op, "shift_id");
      if (own || op.kind !== "credit_override") return own;
      const sale = byId.get(op.dependencies[0] ?? "");
      return sale ? head(sale, "shift_id") : "";
    };
    const groups = new Map<string, StoredOperation[]>();
    for (const op of ops) {
      const shift = shiftOf(op);
      const key = shift ? `shift:${shift}` : `op:${op.operationId}`;
      const list = groups.get(key);
      if (list) list.push(op);
      else groups.set(key, [op]);
    }
    const saleIds = new Set(
      rows.filter((r) => r.key.startsWith(SALE_PREFIX)).map((r) => r.key.slice(SALE_PREFIX.length)),
    );
    const rowsByOp = new Map<string, ProjectionRow[]>();
    const rowsByShift = new Map<string, ProjectionRow[]>();
    const push = (map: Map<string, ProjectionRow[]>, key: string, row: ProjectionRow) => {
      const list = map.get(key);
      if (list) list.push(row);
      else map.set(key, [row]);
    };
    for (const r of rows) {
      push(rowsByOp, text(r.value["operation_id"]), r);
      if (text(r.value["shift_id"])) push(rowsByShift, text(r.value["shift_id"]), r);
    }

    const newest = (list: readonly StoredOperation[]) =>
      Math.max(...list.map((o) => times.get(o.operationId) ?? Infinity));
    // من الأقدم: وردية الفاتورة قبل وردية مرتجعها، فيُفتح حذفه بحذفها في التمريرة نفسها
    const ordered = [...groups]
      .map(([key, list]) => ({ key, list, time: newest(list) }))
      .filter((g) => g.time < cutoff)
      .sort((a, b) => a.time - b.time);

    const units: Unit[] = [];
    for (const { key, list, time } of ordered) {
      const shiftId = key.startsWith("shift:") ? key.slice("shift:".length) : "";
      const kinds = shiftId ? SHIFT_KINDS : SINGLE_KINDS;
      if (!list.every((o) => settled(o) && kinds.has(o.kind))) continue;
      if (touches(list, kept) || list.some((o) => held.includes(o.operationId))) continue;
      const opIds = new Set(list.map((o) => o.operationId));
      if (shiftId) {
        if (shifts.get(shiftId)?.["state"] !== "closed" || shiftsKept.includes(shiftId)) continue;
        if (!list.some((o) => o.kind === "shift_open")) continue;
        if (!list.some((o) => o.kind === "shift_close")) continue;
        // صف في الوردية بلا عمليته على الجهاز: حذف ما حوله يغيّر ما يُعرض منها
        if (rowsByShift.get(shiftId)?.some((r) => !opIds.has(text(r.value["operation_id"]))))
          continue;
      }
      const sales = list.flatMap((o) =>
        o.members.filter((m) => m.entity === "sales.Sale").map((m) => m.id),
      );
      if (lastSale && sales.includes(lastSale)) continue;
      // مرتجع لفاتورة باقية: حذفه يفتح ردّ الكمية نفسها ثانية بلا اتصال
      if (
        list.some(
          (o) =>
            o.kind === "sale_return" &&
            saleIds.has(head(o, "sale_id")) &&
            !sales.includes(head(o, "sale_id")),
        )
      )
        continue;
      // وقت قبول الخادم من سجلّ العملية — يُقرأ للمرشّح وحده
      let latest = time;
      for (const o of list) {
        const raw = await tx.getMeta(attemptsKey(o.operationId));
        for (const a of raw ? (JSON.parse(raw) as AttemptEntry[]) : [])
          latest = Math.max(latest, Date.parse(a.at) || 0);
      }
      if (latest >= cutoff) continue;
      // رصيد الخادم المحفوظ يشمل كل أثر في الوحدة، فالمعروض قبل الحذف وبعده رقم واحد
      const covered = list.every((o) => {
        const cover = coverage.get(head(o, "party_id"));
        if (!cover?.asOf) return true;
        return coveredBySeq(o, cover) ?? Date.parse(cover.asOf) >= latest;
      });
      if (!covered) continue;

      if (units.length === maxUnits) return { units, more: true, seq };
      sales.forEach((id) => saleIds.delete(id));
      units.push({
        ops: list,
        keys: [
          ...(shiftId ? [SHIFT_PREFIX + shiftId] : []),
          ...list.flatMap((o) => (rowsByOp.get(o.operationId) ?? []).map((r) => r.key)),
        ],
        meta: [
          ...list.map((o) => attemptsKey(o.operationId)),
          ...sales.map((id) => SALE_PRINTS_META + id),
        ],
      });
    }
    return { units, more: false, seq };
  });
}

/**
 * المسحوب الأقدم من نافذته: الخادم أصله. مرتجع أو إلغاء لفاتورة ما زالت من فواتير هذا الجهاز يبقى معها —
 * هو ما يمنع ردّها مرتين بلا اتصال.
 */
async function pruneRemote(storage: StoragePort, clock: number): Promise<number> {
  const cutoff = clock - REMOTE_WINDOW_DAYS * DAY_MS;
  return storage.transaction(async (tx) => {
    const own = new Set(
      (await tx.listProjections(SALE_PREFIX)).map((r) => r.key.slice(SALE_PREFIX.length)),
    );
    let count = 0;
    for (const r of await tx.listProjections(REMOTE_PREFIX)) {
      if (!(Date.parse(text(r.value["occurred_at"])) < cutoff)) continue;
      const guards =
        r.key.startsWith(REMOTE_RETURN_PREFIX) || r.key.startsWith(REMOTE_REVERSAL_PREFIX);
      if (guards && own.has(text(r.value["sale_id"]))) continue;
      await tx.deleteProjection(r.key);
      count++;
    }
    for (const r of await tx.listProjections(REMOTE_PART_PREFIX)) {
      if (!(Date.parse(text(r.value["received_at"])) < cutoff)) continue;
      await tx.deleteProjection(r.key);
      count++;
    }
    return count;
  });
}
