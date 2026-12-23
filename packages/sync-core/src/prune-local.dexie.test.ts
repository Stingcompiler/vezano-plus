import "fake-indexeddb/auto";
import type { StoragePort } from "@sting/platform";
import { DexieStorage } from "@sting/platform/dexie";
import { MemoryStorage } from "@sting/platform/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RESTORE_HELD_META, RESTORE_PROGRESS_META } from "./backup";
import { INVOICE_SEQ_META } from "./invoice-number";
import { saveOperation } from "./local-save";
import { readPendingCreditByParty, type ServerParty, storeParties } from "./parties-list";
import { createPartyLocally, PARTY_PREFIX } from "./parties-local";
import { BALANCE_PREFIX, storeBalances } from "./pos-local";
import { pruneLocal, PRUNED_META } from "./prune-local";
import { saveReceiptLocally } from "./receipt-local";
import {
  PULL_STATE_META,
  REMOTE_PART_PREFIX,
  REMOTE_RETURN_PREFIX,
  REMOTE_REVERSAL_PREFIX,
  REMOTE_SALE_PREFIX,
} from "./remote-docs";
import { readReversal } from "./remote-read";
import { readReturnHistory, saveReturnLocally } from "./return-local";
import {
  LAST_SALE_META,
  type LocalSale,
  readSale,
  readSaleCashRows,
  readSales,
  recordCreditOverride,
  recordSalePrint,
  saveSaleLocally,
} from "./sale-local";
import {
  closeShiftLocally,
  type LocalShift,
  openShiftLocally,
  readShift,
  readShiftCash,
  saveCashMovement,
} from "./shift-local";
import { ATTEMPTS_PREFIX, EPOCH_CHANGE_META } from "./sync-log";

/** «اليوم» في الاختبار؛ الأيام تُحسب قبله. */
const NOW = Date.parse("2026-12-23T12:00:00Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW - n * DAY).toISOString();
const now = () => new Date(NOW);
const E1 = "epoch-1";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: NOW }));
afterEach(() => vi.useRealTimers());

const party = (id: string, balance: string, asOf: string): ServerParty => ({
  id,
  name: id,
  name_normalized: id,
  phone: "",
  credit_limit_minor: "0",
  is_customer: true,
  is_supplier: false,
  distinct_from_id: "",
  balance_minor: balance,
  balance_as_of: asOf,
  last_sale_at: "",
  is_active: true,
  deactivated_at: "",
  updated_at: asOf,
});

/** يعمل كل حفظ بتاريخ يومه: سجلّ العملية يختم «حُفظت» من ساعة الجهاز. */
async function on<T>(day: number, work: () => Promise<T>): Promise<T> {
  vi.setSystemTime(NOW - day * DAY);
  try {
    return await work();
  } finally {
    vi.setSystemTime(NOW);
  }
}

const who = {
  branchCode: "KRT",
  devicePrefix: "A2",
  deviceId: "d1",
  userId: "u1",
  userName: "س",
};

const openShift = (s: StoragePort, id: string, day: number) =>
  on(day, async () => {
    const { shift } = await openShiftLocally(s, {
      shiftId: id,
      operationId: `op-open-${id}`,
      branchId: "b1",
      branchName: "الفرع",
      deviceId: "d1",
      deviceName: "كاشير",
      userId: "u1",
      userName: "س",
      openingFloatMinor: "5000",
      businessDate: daysAgo(day).slice(0, 10),
      occurredAt: daysAgo(day),
    });
    return shift;
  });

/** بيع 200 (قطعتان): نصفه آجل على p1. */
const sell = (s: StoragePort, shift: LocalShift, id: string, day: number) =>
  on(day, async () => {
    const { sale } = await saveSaleLocally(s, {
      ...who,
      operationId: `op-${id}`,
      saleId: id,
      draft: {
        lines: [
          {
            id: "l1",
            item_id: "i1",
            item_name: "سكر",
            unit_id: "u",
            unit_code: "كغ",
            unit_name: "كغ",
            factor_milli: "1000",
            decimal_places: 3,
            qty_milli: "2000",
            unit_price_minor: "10000",
          },
        ],
        customer: { id: "p1", name: "عميل" },
        updated_at: "",
      },
      payments: [
        { paymentId: `${id}-c`, method: "cash", amountMinor: "10000" },
        { paymentId: `${id}-r`, method: "credit", amountMinor: "10000" },
      ],
      shift,
      businessDate: daysAgo(day).slice(0, 10),
      occurredAt: daysAgo(day),
      memberIds: { lines: [`${id}-ln`], movements: [`${id}-mv`] },
    });
    return sale;
  });

const giveBack = (
  s: StoragePort,
  shift: LocalShift,
  sale: LocalSale,
  id: string,
  day: number,
  qty = "1000",
) =>
  on(day, async () =>
    saveReturnLocally(s, {
      ...who,
      operationId: `op-${id}`,
      returnId: id,
      sale,
      saleOperationId: sale.operation_id,
      lines: [{ saleLineId: sale.lines[0]!.id, qtyMilli: qty }] as Parameters<
        typeof saveReturnLocally
      >[1]["lines"],
      condition: "good",
      history: await readReturnHistory(s, sale.id),
      shift,
      businessDate: daysAgo(day).slice(0, 10),
      occurredAt: daysAgo(day),
      memberIds: { lines: [`${id}-ln`], movements: [`${id}-mv`] },
    }),
  );

const close = (s: StoragePort, shift: LocalShift, day: number) =>
  on(day, () =>
    closeShiftLocally(s, {
      operationId: `op-close-${shift.id}`,
      countId: `cnt-${shift.id}`,
      closeId: `cls-${shift.id}`,
      shift,
      countedCashMinor: "15000",
      denominations: [],
      expectedCashAtCloseMinor: "15000",
      actorUserId: "u1",
      actorName: "س",
      occurredAt: daysAgo(day),
    }),
  );

const STATES = ["local", "pending", "synced", "conflict", "quarantined"] as const;
const allOps = (s: StoragePort) =>
  s.read(async (tx) => {
    const out = [];
    for (const st of STATES) out.push(...(await tx.listOperationsByState(st)));
    return out;
  });
const opIds = async (s: StoragePort) => (await allOps(s)).map((o) => o.operationId).sort();

async function confirmAll(s: StoragePort) {
  const ops = await allOps(s);
  await s.transaction(async (tx) => {
    for (const op of ops)
      await tx.putOperation({
        ...op,
        state: "synced",
        members: op.members.map((m, i) => ({
          ...m,
          serverSeq: String(op.createdLocalSeq * 100 + i),
        })),
      });
  });
}

const setMeta = (s: StoragePort, k: string, v: string) => s.transaction((tx) => tx.putMeta(k, v));
const meta = (s: StoragePort, k: string) => s.read((tx) => tx.getMeta(k));

/** جهاز لحق بالخادم الآن، وأرصدته مطابقة الآن. */
async function caughtUp(s: StoragePort) {
  await setMeta(s, "sync_epoch", E1);
  await setMeta(
    s,
    PULL_STATE_META,
    JSON.stringify({ epoch: E1, cursors: [], pulledAt: daysAgo(0) }),
  );
  await storeParties(s, [party("p1", "10000", daysAgo(0))], daysAgo(0));
}

/** وردية قديمة كاملة (120 يوماً)، ثم وردية أمس المقفلة. */
async function oldAndRecent(s: StoragePort) {
  await storeBalances(s, daysAgo(130), [{ item_id: "i1", qty_milli: "90000" }]);
  const old = await openShift(s, "old", 120);
  const sale = await sell(s, old, "sale-old", 120);
  await on(120, async () => {
    await saveReceiptLocally(s, {
      ...who,
      operationId: "op-rec",
      receiptId: "rec-old",
      partyId: "p1",
      partyName: "عميل",
      kind: "receipt",
      method: "cash",
      amountMinor: "4000",
      shift: old,
      businessDate: daysAgo(120).slice(0, 10),
      occurredAt: daysAgo(120),
    });
    await saveCashMovement(s, {
      operationId: "op-mov",
      movementId: "mov-old",
      shift: old,
      kind: "expense",
      amountMinor: "500",
      reason: "ثلج",
      actorUserId: "u1",
      actorName: "س",
      occurredAt: daysAgo(120),
    });
    await recordCreditOverride(s, {
      operationId: "op-over",
      overrideId: "over-old",
      saleId: "sale-old",
      saleOperationId: "op-sale-old",
      partyId: "p1",
      branchId: "b1",
      creditLimitMinor: "0",
      balanceAfterMinor: "10000",
      reason: "يعرفه",
      occurredAt: daysAgo(120),
    });
    await recordSalePrint(s, "sale-old", daysAgo(120));
  });
  await close(s, old, 119);
  const recent = await openShift(s, "recent", 1);
  const last = await sell(s, recent, "sale-recent", 1);
  await close(s, recent, 1);
  return { old, sale, recent, last };
}

const shiftCash = async (s: StoragePort, id: string) => {
  const shift = await readShift(s, id);
  return shift ? readShiftCash(s, shift, await readSaleCashRows(s, id)) : null;
};
const RECENT_OPS = ["op-close-recent", "op-open-recent", "op-sale-recent"];
const OLD_OPS = ["op-close-old", "op-mov", "op-open-old", "op-over", "op-rec", "op-sale-old"];

describe.each([
  ["memory", (): StoragePort => new MemoryStorage()],
  ["dexie", (): StoragePort => new DexieStorage({ databaseName: `prune-${Math.random()}` })],
])("تقليم قاعدة الجهاز (م١١) — %s", (_name, make) => {
  const ready = async () => {
    const s = make();
    const docs = await oldAndRecent(s);
    await confirmAll(s);
    await caughtUp(s);
    return { s, ...docs };
  };

  it("وردية قديمة مؤكدة تذهب كلها، ولا يتغيّر رصيد ولا وردية باقية ولا عدّاد", async () => {
    const { s } = await ready();
    const facts = async () => ({
      pending: [...(await readPendingCreditByParty(s))],
      recent: await shiftCash(s, "recent"),
      stock: await s.read((tx) => tx.getProjection(`${BALANCE_PREFIX}i1`)),
      party: await s.read((tx) => tx.getProjection(`${PARTY_PREFIX}p1`)),
      seq: await meta(s, INVOICE_SEQ_META),
      local: await s.read((tx) => tx.currentLocalSeq()),
    });
    const before = await facts();
    expect(await pruneLocal(s, now)).toEqual({
      units: 1,
      operations: OLD_OPS.length,
      documents: 0,
      more: false,
    });
    expect(await opIds(s)).toEqual(RECENT_OPS);
    expect(await facts()).toEqual(before);
    // لا أثر باقٍ يُقرأ «غير مؤكد»: كل إسقاط له عمليته
    const rows = await s.read((tx) => tx.listProjections("entity:"));
    const ids = new Set(await opIds(s));
    for (const r of rows)
      if (typeof r.value["operation_id"] === "string")
        expect(ids.has(r.value["operation_id"])).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("sale-old");
    expect(await meta(s, "sales.prints.sale-old")).toBeNull();
    expect(await meta(s, `${ATTEMPTS_PREFIX}op-sale-old`)).toBeNull();
    // مرة في اليوم
    expect(await meta(s, PRUNED_META)).toBe(daysAgo(0));
    expect(await pruneLocal(s, now)).toBeNull();
  });

  it.each(["local", "pending"] as const)("معلّق على الجهاز (%s): لا تقليم", async (state) => {
    const { s } = await ready();
    const before = await opIds(s);
    const op = (await s.read((tx) => tx.getOperation("op-sale-recent")))!;
    await s.transaction((tx) => tx.putOperation({ ...op, state }));
    expect(await pruneLocal(s, now)).toBeNull();
    expect(await opIds(s)).toEqual(before);
  });

  it.each(["conflict", "quarantined"] as const)(
    "عملية %s في الوردية القديمة: الوردية كلها تبقى",
    async (state) => {
      const { s } = await ready();
      const before = await opIds(s);
      const op = (await s.read((tx) => tx.getOperation("op-rec")))!;
      await s.transaction((tx) => tx.putOperation({ ...op, state }));
      expect(await pruneLocal(s, now)).toMatchObject({ units: 0, operations: 0 });
      expect(await opIds(s)).toEqual(before);
    },
  );

  it("محجورة من وردية أخرى تذكر فاتورة قديمة: الفاتورة تبقى", async () => {
    const { s, sale, recent } = await ready();
    await giveBack(s, recent, sale, "ret-q", 1);
    const op = (await s.read((tx) => tx.getOperation("op-ret-q")))!;
    await s.transaction((tx) => tx.putOperation({ ...op, state: "quarantined" }));
    expect(await pruneLocal(s, now)).toMatchObject({ units: 0 });
    expect(await readSale(s, "sale-old")).not.toBeNull();
  });

  it("بلا رقم خادمي (بعد مصالحة جيل) لا يُحذف", async () => {
    const { s } = await ready();
    const op = (await s.read((tx) => tx.getOperation("op-mov")))!;
    await s.transaction((tx) =>
      tx.putOperation({ ...op, members: op.members.map((m) => ({ ...m, serverSeq: null })) }),
    );
    expect(await pruneLocal(s, now)).toMatchObject({ units: 0 });
  });

  it("بيع قديم وصل الخادم قبل أيام: عمره من يوم وصوله", async () => {
    const { s } = await ready();
    await setMeta(
      s,
      `${ATTEMPTS_PREFIX}op-sale-old`,
      JSON.stringify([
        { at: daysAgo(120), event: "saved" },
        { at: daysAgo(10), event: "accepted" },
      ]),
    );
    expect(await pruneLocal(s, now)).toMatchObject({ units: 0 });
  });

  it("رصيد العميل المحفوظ أقدم من البيع: يبقى، وإلا نقص المعروض", async () => {
    const { s } = await ready();
    await storeParties(s, [party("p1", "0", daysAgo(125))], daysAgo(0));
    const before = [...(await readPendingCreditByParty(s))];
    expect(await pruneLocal(s, now)).toMatchObject({ units: 0 });
    expect([...(await readPendingCreditByParty(s))]).toEqual(before);
  });

  it.each([
    ["رقم الرصيد قبل البيع ووقته بعده: يبقى", "1", daysAgo(0), 0],
    ["رقم الرصيد يشمل الوردية ووقته قبلها: يُحذف", "999999", daysAgo(125), 1],
  ])("التغطية بالرقم لا بالوقت — %s", async (_case, seq, asOf, units) => {
    const { s } = await ready();
    const mark = { balance_seq: seq, balance_epoch: E1 };
    await storeParties(s, [{ ...party("p1", "0", asOf), ...mark }], daysAgo(0));
    const before = [...(await readPendingCreditByParty(s))];
    expect(await pruneLocal(s, now)).toMatchObject({ units });
    expect([...(await readPendingCreditByParty(s))]).toEqual(before);
  });

  it("مرتجع قديم لفاتورة باقية يبقى: الكمية نفسها لا تُردّ مرتين", async () => {
    const s = make();
    const a = await openShift(s, "a", 120);
    const sale = await sell(s, a, "sale-a", 120);
    await close(s, a, 120);
    const b = await openShift(s, "b", 110);
    await giveBack(s, b, sale, "ret-b", 110);
    await close(s, b, 110);
    const c = await openShift(s, "c", 1);
    await sell(s, c, "sale-c", 1);
    await close(s, c, 1);
    await confirmAll(s);
    await caughtUp(s);
    // وردية الفاتورة محجوزة، فمرتجعها يبقى معها
    await setMeta(s, RESTORE_HELD_META, JSON.stringify(["op-sale-a"]));
    expect(await pruneLocal(s, now)).toMatchObject({ units: 0 });
    expect((await readReturnHistory(s, "sale-a")).qtyByLine.get("sale-a-ln")).toBe(1000n);
    // ثم تُحذفان معاً في تمريرة واحدة حين تتحرر
    await setMeta(s, RESTORE_HELD_META, "");
    await setMeta(s, PRUNED_META, "");
    expect(await pruneLocal(s, now)).toMatchObject({ units: 2 });
    expect((await readSales(s)).map((x) => x.id)).toEqual(["sale-c"]);
  });

  it("الوردية المفتوحة، وآخر ما أُقفل، ووردية آخر فاتورة: تبقى مهما قدمت", async () => {
    for (const keep of ["open", "last-closed", "last-sale"]) {
      const s = make();
      const a = await openShift(s, "a", 200);
      await sell(s, a, "sale-a", 200);
      if (keep !== "open") await close(s, a, 200);
      if (keep === "last-sale") {
        const b = await openShift(s, "b", 1);
        await close(s, b, 1);
        expect(await meta(s, LAST_SALE_META)).toBe("sale-a");
      }
      await confirmAll(s);
      await caughtUp(s);
      expect(await pruneLocal(s, now), keep).toMatchObject({ units: 0 });
    }
  });

  it("القائمة بيضاء: إنشاء طرف وتحويل ونوع مجهول تبقى، واستلام وجرد قديمان يذهبان", async () => {
    const { s } = await ready();
    await on(200, async () => {
      await createPartyLocally(s, {
        operationId: "op-party",
        partyId: "p9",
        name: "ج",
        phone: "",
        occurredAt: daysAgo(200),
      });
      for (const kind of [
        "stock_transfer",
        "transfer_receipt",
        "new_kind",
        "stock_receipt",
        "count_session",
      ])
        await saveOperation(s, {
          operationId: `op-${kind}`,
          kind,
          opVersion: 1,
          dependencies: [],
          members: [
            {
              entity: `x.${kind}`,
              id: `m-${kind}`,
              schemaVersion: 1,
              payload: { occurred_at: daysAgo(200) },
            },
          ],
        });
    });
    // أُنشئت بعد وردية أمس على ساعة رجعت: وقتها لا يسبق ما قبلها فلا تُعدّ قديمة
    await confirmAll(s);
    await pruneLocal(s, now);
    const kept = await opIds(s);
    expect(kept).toEqual(expect.arrayContaining(["op-stock_receipt", "op-count_session"]));
    // وبترتيب إنشاء صحيح يذهب المذكور وحده
    const ops = await allOps(s);
    await s.transaction(async (tx) => {
      for (const o of ops)
        if (!RECENT_OPS.includes(o.operationId))
          await tx.putOperation({ ...o, createdLocalSeq: 0 });
    });
    await setMeta(s, PRUNED_META, "");
    await pruneLocal(s, now);
    expect(await opIds(s)).toEqual(
      [...RECENT_OPS, "op-party", "op-stock_transfer", "op-transfer_receipt", "op-new_kind"].sort(),
    );
  });

  it("ساعة قُدّمت سنة لا تحذف شيئاً، وبلا وقت خادمي لا تقليم", async () => {
    const s = make();
    const a = await openShift(s, "a", 30);
    await sell(s, a, "sale-a", 30);
    await close(s, a, 30);
    const b = await openShift(s, "b", 1);
    await sell(s, b, "sale-b", 1);
    await close(s, b, 1);
    await confirmAll(s);
    await caughtUp(s);
    const nextYear = NOW + 365 * DAY;
    await setMeta(
      s,
      PULL_STATE_META,
      JSON.stringify({ epoch: E1, cursors: [], pulledAt: new Date(nextYear).toISOString() }),
    );
    expect(await pruneLocal(s, () => new Date(nextYear))).toMatchObject({ units: 0 });
    await s.transaction((tx) => tx.deleteMeta("parties.matched_at"));
    await setMeta(s, PRUNED_META, "");
    expect(await pruneLocal(s, () => new Date(nextYear))).toBeNull();
  });

  it("تبدّل جيل، أو استعادة قائمة، أو سحب لم يلحق: لا تقليم", async () => {
    const { s } = await ready();
    const before = await opIds(s);
    for (const [key, value] of [
      [EPOCH_CHANGE_META, "{}"],
      [RESTORE_PROGRESS_META, "{}"],
      ["sync_epoch", "epoch-2"],
      [PULL_STATE_META, JSON.stringify({ epoch: E1, cursors: [], pulledAt: "" })],
      [PULL_STATE_META, JSON.stringify({ epoch: E1, cursors: [], pulledAt: daysAgo(2) })],
    ] as const) {
      const old = await meta(s, key);
      await setMeta(s, key, value);
      expect(await pruneLocal(s, now), `${key}=${value}`).toBeNull();
      await setMeta(s, key, old ?? "");
    }
    expect(await opIds(s)).toEqual(before);
  });

  it.each([false, true])("حفظ بين التخطيط والحذف (وصل الخادم: %s): لا يُحذف شيء", async (sent) => {
    const { s, sale, recent } = await ready();
    const before = await opIds(s);
    let armed = true;
    const racing: StoragePort = new Proxy(s, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (prop !== "transaction")
          return typeof value === "function" ? (value.bind(target) as unknown) : value;
        return async (work: Parameters<StoragePort["transaction"]>[0]) => {
          if (armed) {
            armed = false;
            await giveBack(s, recent, sale, "ret-now", 0);
            if (sent) await confirmAll(s);
          }
          return target.transaction(work);
        };
      },
    });
    expect(await pruneLocal(racing, now)).toBeNull();
    expect(await opIds(s)).toEqual([...before, "op-ret-now"].sort());
    expect((await readReturnHistory(s, "sale-old")).qtyByLine.get("sale-old-ln")).toBe(1000n);
  });

  it("جهاز قديم: على دفعات، ولا يُختم اليوم حتى تنتهي", async () => {
    const s = make();
    for (const [i, id] of ["a", "b", "c"].entries()) {
      const shift = await openShift(s, id, 200 - i);
      await sell(s, shift, `sale-${id}`, 200 - i);
      await close(s, shift, 200 - i);
    }
    const r = await openShift(s, "r", 1);
    await sell(s, r, "sale-r", 1);
    await close(s, r, 1);
    await confirmAll(s);
    await caughtUp(s);
    expect(await pruneLocal(s, now, 2)).toMatchObject({ units: 2, more: true });
    expect(await meta(s, PRUNED_META)).toBeNull();
    expect(await pruneLocal(s, now, 2)).toMatchObject({ units: 1, more: false });
    expect((await readSales(s)).map((x) => x.id)).toEqual(["sale-r"]);
  });

  it("المسحوب بعد 30 يوماً يذهب، إلا مرتجعاً أو إلغاءً لفاتورة ما زالت على الجهاز", async () => {
    const s = make();
    const a = await openShift(s, "a", 60);
    await sell(s, a, "sale-a", 60);
    await close(s, a, 60);
    await confirmAll(s);
    await caughtUp(s);
    const ret = (sale_id: string) => ({
      sale_id,
      occurred_at: daysAgo(50),
      cash_minor: "0",
      credit_minor: "0",
      lines: [{ sale_line_id: `${sale_id}-ln`, qty_milli: "1500" }],
    });
    await s.transaction(async (tx) => {
      for (const [key, value] of [
        [`${REMOTE_SALE_PREFIX}x-old`, { occurred_at: daysAgo(50) }],
        [`${REMOTE_SALE_PREFIX}x-new`, { occurred_at: daysAgo(5) }],
        [`${REMOTE_RETURN_PREFIX}mine`, { id: "mine", ...ret("sale-a") }],
        [`${REMOTE_RETURN_PREFIX}other`, { id: "other", ...ret("x-old") }],
        [`${REMOTE_REVERSAL_PREFIX}sale-a`, { sale_id: "sale-a", occurred_at: daysAgo(50) }],
        [`${REMOTE_REVERSAL_PREFIX}x-old`, { sale_id: "x-old", occurred_at: daysAgo(50) }],
        [`${REMOTE_PART_PREFIX}op-lost`, { parts: [], received_at: daysAgo(50) }],
      ] as const)
        await tx.putProjection({ key, value });
    });
    expect(await pruneLocal(s, now)).toMatchObject({ units: 0, documents: 4 });
    expect((await readReturnHistory(s, "sale-a")).qtyByLine.get("sale-a-ln")).toBe(1500n);
    expect(await readReversal(s, "sale-a")).not.toBeNull();
    const left = await s.read((tx) => tx.listProjections("remote"));
    expect(left).toHaveLength(3);
  });
});
