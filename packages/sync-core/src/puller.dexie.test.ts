import "fake-indexeddb/auto";
import type { StoragePort, StoredOperation } from "@sting/platform";
import { DexieStorage } from "@sting/platform/dexie";
import { MemoryStorage } from "@sting/platform/memory";
import { describe, expect, it } from "vitest";

import { refreshLocalBalances } from "./balances-refresh";
import { saveOperation } from "./local-save";
import {
  readPartyPendingCredit,
  refreshLocalParties,
  type ServerParty,
  storeParties,
} from "./parties-list";
import { readLocalParties } from "./parties-local";
import { readLocalBalances, storeBalances } from "./pos-local";
import type { PullEntity, PullPage } from "./pull-apply";
import { type PullEnvelope, pullRemote, type PullTransportOutcome } from "./puller";
import {
  applyRemotePage,
  parsePullState,
  PARTIES_DIRTY_META,
  PULL_STATE_META,
  REMOTE_PART_PREFIX,
  REMOTE_PREFIX,
  REMOTE_RETURN_PREFIX,
  REMOTE_REVERSAL_PREFIX,
  REMOTE_SALE_PREFIX,
  STOCK_DIRTY_META,
} from "./remote-docs";
import { readRemoteSales, readReversal, seesOtherDevices } from "./remote-read";
import { readReturnHistory } from "./return-local";
import { readSales, saveSaleLocally, type SaleInput } from "./sale-local";
import { openShiftLocally } from "./shift-local";
import { EPOCH_CHANGE_META } from "./sync-log";

const E1 = "epoch-1";
const T0 = "2026-12-23T08:00:00Z";
const T1 = "2026-12-23T10:00:00Z";
const T2 = "2026-12-23T12:00:00Z";
const at = (iso: string) => () => new Date(iso);

type Raw = readonly [entity: string, id: string, payload: Record<string, unknown>];

function op(operationId: string, kind: string, members: readonly Raw[], seq = 1) {
  return {
    projection: {
      operation_id: operationId,
      kind,
      op_version: 1,
      members: members.map(([entity, id]) => ({ entity, id })),
      authorized_complete: true,
      members_hash: "",
    },
    entities: members.map(([entity, id, payload], i): PullEntity => ({
      entity,
      id,
      schema_version: 1,
      payload,
      server_seq: String(seq + i),
      operation_id: operationId,
    })),
  };
}

function page(ops: readonly ReturnType<typeof op>[], over: Partial<PullPage> = {}): PullPage {
  return {
    protocol_version: 1,
    sync_epoch: E1,
    request_id: "r",
    entities: ops.flatMap((o) => o.entities),
    operation_projections: ops.map((o) => o.projection),
    tombstones: [],
    access_manifest_version: "1",
    cursors: [{ scope: "branch", scope_id: "b1", entity_group: "sales", server_seq: "50" }],
    has_more: false,
    snapshot_candidates: [],
    ...over,
  };
}

/** بيع آجل 300 من جهاز آخر لصنف i1. */
const otherSale = (id = "sale-x") =>
  op(`op-${id}`, "sale", [
    [
      "sales.Sale",
      id,
      {
        sale_id: id,
        invoice_number: `INV-${id}`,
        branch_id: "b1",
        device_id: "d2",
        shift_id: "s2",
        user_id: "u2",
        party_id: "p1",
        subtotal_minor: "30000",
        total_minor: "30000",
        business_date: "2026-12-23",
        occurred_at: T1,
      },
    ],
    [
      "sales.SaleLine",
      `${id}-l1`,
      {
        line_id: `${id}-l1`,
        sale_id: id,
        item_id: "i1",
        item_name: "سكر",
        unit_code: "كغ",
        factor_milli: "1000",
        qty_milli: "3000",
        unit_price_minor: "10000",
        line_total_minor: "30000",
        manual_price: false,
        sort_order: 0,
      },
    ],
    ["sales.Payment", `${id}-p1`, { method: "credit", amount_minor: "30000" }],
    ["inventory.StockMovement", `${id}-m1`, { item_id: "i1", qty_milli: "-3000" }],
  ]);

const party = (balance: string, asOf: string): ServerParty => ({
  id: "p1",
  name: "عميل",
  name_normalized: "عميل",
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

/** بيع آجل 100 من هذا الجهاز عبر مسار الحفظ الحقيقي. */
async function ownSale(s: StoragePort, occurredAt: string): Promise<StoredOperation> {
  const { shift } = await openShiftLocally(s, {
    shiftId: "s1",
    operationId: "op-open",
    branchId: "b1",
    branchName: "الفرع",
    deviceId: "d1",
    deviceName: "كاشير",
    userId: "u1",
    userName: "س",
    openingFloatMinor: "0",
    businessDate: "2026-12-23",
    occurredAt: T0,
  });
  const input: SaleInput = {
    operationId: "op-own",
    saleId: "sale-own",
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
          qty_milli: "1000",
          unit_price_minor: "10000",
        },
      ],
      customer: { id: "p1", name: "عميل" },
    } as unknown as SaleInput["draft"],
    payments: [{ paymentId: "pay-1", method: "credit", amountMinor: "10000" }],
    shift,
    branchCode: "KRT",
    devicePrefix: "A2",
    deviceId: "d1",
    userId: "u1",
    userName: "س",
    businessDate: "2026-12-23",
    occurredAt,
    memberIds: { lines: ["ln-1"], movements: ["mv-1"] },
  };
  await saveSaleLocally(s, input);
  return (await s.read((tx) => tx.getOperation("op-own")))!;
}
/** العملية المحلية كما يعيدها الخادم — بترتيب حقول مختلف كما يفعل JSONB. */
const echo = (o: StoredOperation, change: Record<string, unknown> = {}) =>
  op(
    o.operationId,
    o.kind,
    o.members.map((m, i): Raw => [
      m.entity,
      m.id,
      {
        ...Object.fromEntries(Object.entries(m.payload).reverse()),
        ...(i === 0 ? change : {}),
      },
    ]),
    90,
  );

const meta = (s: StoragePort, k: string) => s.read((tx) => tx.getMeta(k));
const keys = async (s: StoragePort, prefix: string) =>
  (await s.read((tx) => tx.listProjections(prefix))).map((r) => r.key);
const setMeta = (s: StoragePort, k: string, v: string) => s.transaction((tx) => tx.putMeta(k, v));
/** ما تعرضه الشاشة: رصيد الخادم المحفوظ + ما لم يشمله من بيع هذا الجهاز. */
async function shownDebt(s: StoragePort): Promise<bigint> {
  const p = (await readLocalParties(s)).find((x) => x.id === "p1");
  return BigInt(p?.balance_minor ?? "0") + (await readPartyPendingCredit(s, "p1")).pendingMinor;
}

describe.each([
  ["memory", (): StoragePort => new MemoryStorage()],
  ["dexie", (): StoragePort => new DexieStorage({ databaseName: `pull-${Math.random()}` })],
])("سحب ما كتبته الأجهزة الأخرى — %s", (_name, make) => {
  const ready = async () => {
    const s = make();
    await setMeta(s, "sync_epoch", E1);
    return s;
  };

  it("بيع جهاز آخر يُحفظ مستنداً، ولا يغيّر رصيداً ولا مخزوناً ولا مبيعات هذا الجهاز", async () => {
    const s = await ready();
    await storeBalances(s, T0, [{ item_id: "i1", qty_milli: "10000" }]);
    await storeParties(s, [party("5000", T0)], T0);
    await applyRemotePage(s, page([otherSale()]), at(T2));
    const doc = await s.read((tx) => tx.getProjection(`${REMOTE_SALE_PREFIX}sale-x`));
    expect(doc?.value).toMatchObject({
      invoice_number: "INV-sale-x",
      credit_minor: "30000",
      cash_minor: "0",
      lines: [{ id: "sale-x-l1", qty_milli: "3000" }],
    });
    expect(await readSales(s)).toEqual([]);
    expect(await shownDebt(s)).toBe(5000n);
    expect((await readLocalBalances(s)).get("i1")?.qty_milli).toBe("10000");
    // الإشارتان تطلبان رقم الخادم
    expect(await meta(s, PARTIES_DIRTY_META)).toBeTruthy();
    expect(await meta(s, STOCK_DIRTY_META)).toBeTruthy();
  });

  it("سحب ثم جلب الرصيد، بأي ترتيب: بيع الجهاز الآخر مرة واحدة", async () => {
    for (const order of ["pull-first", "refresh-first"]) {
      const s = await ready();
      await storeParties(s, [party("0", T0)], T0);
      const pull = () => applyRemotePage(s, page([otherSale()]), at(T2));
      const refresh = () => storeParties(s, [party("30000", T2)], T2);
      if (order === "pull-first") await pull();
      await refresh();
      if (order === "refresh-first") await pull();
      expect(await shownDebt(s)).toBe(30000n);
    }
  });

  it("الصفحة نفسها مرتين: حالة واحدة", async () => {
    const s = await ready();
    const dump = async () => [
      await s.read((tx) => tx.listProjections("")),
      await meta(s, PULL_STATE_META),
      await meta(s, PARTIES_DIRTY_META),
    ];
    await applyRemotePage(s, page([otherSale()]), at(T2));
    const first = await dump();
    await applyRemotePage(s, page([otherSale()]), at(T2));
    expect(await dump()).toEqual(first);
  });

  it("بيع هذا الجهاز يعود من الخادم: لا نسخة ثانية ولا إشارة، والمعلّق يثبت بأرقامه", async () => {
    const s = await ready();
    const own = await ownSale(s, T1);
    const out = await applyRemotePage(s, page([echo(own)]), at(T2));
    expect(out).toMatchObject({ kind: "applied", confirmed: 1, documents: 0 });
    expect(await keys(s, REMOTE_PREFIX)).toEqual([]);
    expect(await meta(s, PARTIES_DIRTY_META)).toBeNull();
    const after = await s.read((tx) => tx.getOperation("op-own"));
    expect(after?.state).toBe("synced");
    expect(after?.members.every((m) => m.serverSeq !== null)).toBe(true);
    // رصيد الخادم قبل البيع: يُضاف مرة؛ ورصيده بعد البيع: لا يُضاف
    await storeParties(s, [party("0", T0)], T0);
    expect(await shownDebt(s)).toBe(10000n);
    await storeParties(s, [party("10000", T2)], T2);
    expect(await shownDebt(s)).toBe(10000n);
  });

  it("هوية العملية نفسها بمحتوى آخر: لا تُؤكَّد ولا تُمسّ", async () => {
    const s = await ready();
    const own = await ownSale(s, T1);
    await applyRemotePage(s, page([echo(own, { total_minor: "999" })]), at(T2));
    expect(await s.read((tx) => tx.getOperation("op-own"))).toEqual(own);
    expect(await keys(s, REMOTE_PREFIX)).toEqual([]);
  });

  it("عملية انقسمت بين صفحتين لا تظهر حتى تكتمل", async () => {
    const s = await ready();
    const sale = otherSale();
    await applyRemotePage(
      s,
      page([sale], { entities: sale.entities.slice(0, 1), has_more: true }),
      at(T2),
    );
    expect(await keys(s, REMOTE_SALE_PREFIX)).toEqual([]);
    expect(await keys(s, REMOTE_PART_PREFIX)).toHaveLength(1);
    await applyRemotePage(s, page([sale], { entities: sale.entities.slice(1) }), at(T2));
    expect(await keys(s, REMOTE_SALE_PREFIX)).toEqual([`${REMOTE_SALE_PREFIX}sale-x`]);
    expect(await keys(s, REMOTE_PART_PREFIX)).toEqual([]);
  });

  it("المرتجع والمستند العكسي يُحفظان بمفاتيحهما", async () => {
    const s = await ready();
    const ret = op("op-r", "sale_return", [
      ["sales.SaleReturn", "r1", { sale_id: "sale-own", cash_minor: "500", occurred_at: T1 }],
      ["sales.SaleReturnLine", "rl1", { sale_line_id: "ln-1", qty_milli: "250" }],
    ]);
    const reversal: PullEntity = {
      entity: "sales.SaleReversal",
      id: "rev-1",
      schema_version: 1,
      payload: { id: "rev-1", sale_id: "sale-own", occurred_at: T1 },
      server_seq: "9",
      operation_id: "",
    };
    const p = page([ret]);
    await applyRemotePage(s, { ...p, entities: [...p.entities, reversal] }, at(T2));
    expect(
      (await s.read((tx) => tx.getProjection(`${REMOTE_RETURN_PREFIX}r1`)))?.value,
    ).toMatchObject({ sale_id: "sale-own", lines: [{ sale_line_id: "ln-1", qty_milli: "250" }] });
    expect(await keys(s, REMOTE_REVERSAL_PREFIX)).toEqual([`${REMOTE_REVERSAL_PREFIX}sale-own`]);
  });

  it("صفحة من جيل غير المعتمد تُهمل كلها", async () => {
    const s = await ready();
    expect(await applyRemotePage(s, page([otherSale()], { sync_epoch: "old" }))).toEqual({
      kind: "stale_epoch",
    });
    expect(await keys(s, REMOTE_PREFIX)).toEqual([]);
    expect(await meta(s, PULL_STATE_META)).toBeNull();
  });

  const puller = (s: StoragePort, replies: PullTransportOutcome[], now = at(T2)) => {
    const sent: PullEnvelope[] = [];
    const run = () =>
      pullRemote(s, {
        now,
        requestId: () => "r",
        transport: {
          pull: (e) => {
            sent.push(e);
            return Promise.resolve(
              replies.shift() ?? { ok: false, kind: "transient", reason: "network" },
            );
          },
        },
      });
    return { run, sent };
  };

  it("النافذة في الطلب الأول وحده، والمؤشر يتقدّم صفحةً صفحة ثم يسكت دقيقة", async () => {
    const s = await ready();
    const { run, sent } = puller(s, [
      { ok: true, response: page([otherSale("a")], { has_more: true }) },
      { ok: true, response: page([otherSale("b")]) },
    ]);
    expect(await run()).toMatchObject({ kind: "applied", documents: 2, caughtUp: true });
    expect(sent.map((e) => [e.window_days, e.cursors.length])).toEqual([
      [30, 0],
      [undefined, 1],
    ]);
    expect(sent[0]?.groups).toEqual(["sales", "inventory"]);
    expect(await run()).toEqual({ kind: "idle" });
    expect(sent).toHaveLength(2);
  });

  it("انقطاع بعد الصفحة الأولى: ما طُبّق يبقى ويُستأنف من مؤشره", async () => {
    const s = await ready();
    const { run, sent } = puller(s, [
      { ok: true, response: page([otherSale("a")], { has_more: true }) },
    ]);
    expect((await run()).kind).toBe("failed");
    expect(await keys(s, REMOTE_SALE_PREFIX)).toHaveLength(1);
    await run();
    expect(sent[2]?.cursors).toHaveLength(1);
    expect(sent[2]?.window_days).toBeUndefined();
  });

  it("تغيّر الجيل: ينتظر المصالحة، ثم يبدأ من جديد وعمليات الجهاز كما هي", async () => {
    const s = await ready();
    const own = await ownSale(s, T1);
    await applyRemotePage(s, page([otherSale()]), at(T1));
    await setMeta(s, EPOCH_CHANGE_META, "{}");
    const { run, sent } = puller(s, [
      { ok: true, response: page([otherSale("new")], { sync_epoch: "epoch-2" }) },
    ]);
    expect(await run()).toEqual({ kind: "idle" });
    expect(sent).toEqual([]);
    await setMeta(s, EPOCH_CHANGE_META, "");
    await setMeta(s, "sync_epoch", "epoch-2");
    await run();
    expect(sent[0]).toMatchObject({ window_days: 30, cursors: [], sync_epoch: "epoch-2" });
    expect(await keys(s, REMOTE_SALE_PREFIX)).toEqual([`${REMOTE_SALE_PREFIX}new`]);
    expect(await s.read((tx) => tx.getOperation("op-own"))).toEqual(own);
  });

  it("الجهاز نُقل إلى فرع آخر (cursor_forbidden): يبدأ من جديد مرة واحدة", async () => {
    const s = await ready();
    await applyRemotePage(s, page([otherSale()]), at(T1));
    const refused = {
      ok: false,
      kind: "permanent",
      status: 400,
      detail: "cursor_forbidden",
    } as const;
    const { run, sent } = puller(s, [refused, refused]);
    expect(await run()).toMatchObject({ kind: "failed" });
    expect(sent).toHaveLength(2);
    expect(await keys(s, REMOTE_PREFIX)).toEqual([]);
  });

  it("المؤشر لا يتراجع", async () => {
    const s = await ready();
    await applyRemotePage(s, page([]), at(T2));
    await applyRemotePage(
      s,
      page([], {
        cursors: [{ scope: "branch", scope_id: "b1", entity_group: "sales", server_seq: "9" }],
      }),
      at(T2),
    );
    expect(parsePullState(await meta(s, PULL_STATE_META))?.cursors[0]?.server_seq).toBe("50");
  });

  it("إشارة التغيّر تُعجّل جلب الأطراف إلى دقيقتين، وتُمسح بعده", async () => {
    const s = await ready();
    const fetch = () => Promise.resolve({ rows: [party("30000", T2)], as_of: T2 });
    const idle = () => Promise.resolve(true);
    expect(await refreshLocalParties(s, fetch, idle, at(T1))).not.toBeNull();
    const after3 = at("2026-12-23T10:03:00Z");
    expect(await refreshLocalParties(s, fetch, idle, after3)).toBeNull();
    await applyRemotePage(s, page([otherSale()]), after3);
    expect(await refreshLocalParties(s, fetch, idle, after3)).not.toBeNull();
    expect(await meta(s, PARTIES_DIRTY_META)).toBeNull();
  });

  it("مخزون: بيع حُفظ ورُفع أثناء الجلب لا يسقط، ورقم الخادم يُكتب في دورة هادئة", async () => {
    const s = await ready();
    await storeBalances(s, T0, [{ item_id: "i1", qty_milli: "10000" }]);
    const qty = async () => (await readLocalBalances(s)).get("i1")?.qty_milli;
    const stale = { as_of: T1, balances: [{ item_id: "i1", qty_milli: "7000" }] };
    const wrote = await refreshLocalBalances(
      s,
      async () => {
        const own = await ownSale(s, T1);
        await applyRemotePage(s, page([echo(own)]), at(T2));
        // حتى عملية الوردية وصلت: لا معلّق عند الكتابة، والردّ مع ذلك أقدم من البيع
        await s.transaction(async (tx) => {
          const open = await tx.getOperation("op-open");
          if (open) await tx.putOperation({ ...open, state: "synced" });
        });
        return stale;
      },
      at(T2),
    );
    expect([wrote, await qty()]).toEqual([null, "9000"]);
    const fresh = { as_of: T2, balances: [{ item_id: "i1", qty_milli: "6000" }] };
    expect(await refreshLocalBalances(s, () => Promise.resolve(fresh), at(T2))).toBe(1);
    expect(await qty()).toBe("6000");
  });

  it("مخزون: معلّق على الجهاز يؤجّل الجلب كله", async () => {
    const s = await ready();
    await saveOperation(s, {
      operationId: "op-p",
      kind: "sale",
      opVersion: 1,
      dependencies: [],
      members: [{ entity: "sales.Sale", id: "z", schemaVersion: 1, payload: {} }],
    });
    let asked = 0;
    const fetch = () => {
      asked++;
      return Promise.resolve({ as_of: T2, balances: [] });
    };
    expect(await refreshLocalBalances(s, fetch, at(T2))).toBeNull();
    expect(asked).toBe(0);
  });
});

describe("ما تعرضه الشاشات من المسحوب", () => {
  const storage = async () => {
    const s = new MemoryStorage();
    await setMeta(s, "sync_epoch", E1);
    return s;
  };
  const reversalOf = (saleId: string): PullEntity => ({
    entity: "sales.SaleReversal",
    id: `rev-${saleId}`,
    schema_version: 1,
    payload: { sale_id: saleId, reason: "مكررة", decided_by_name: "م", occurred_at: T1 },
    server_seq: "9",
    operation_id: "",
  });
  const returned = (id: string, qty: string) =>
    op(`op-${id}`, "sale_return", [
      ["sales.SaleReturn", id, { sale_id: "sale-own", cash_minor: "500", occurred_at: T1 }],
      ["sales.SaleReturnLine", `${id}-l`, { sale_line_id: "ln-1", qty_milli: qty }],
    ]);

  it("ما رُدّ على جهاز آخر يدخل السقف التراكمي بلا اتصال، ومرة واحدة حين يجيب الخادم", async () => {
    const s = await storage();
    await applyRemotePage(s, page([returned("r1", "250"), returned("r2", "300")]), at(T2));
    expect((await readReturnHistory(s, "sale-own")).qtyByLine.get("ln-1")).toBe(550n);
    const server = [
      {
        id: "r1",
        cash_minor: "500",
        bank_minor: "0",
        credit_minor: "0",
        lines: [{ sale_line_id: "ln-1", qty_milli: "250" }],
      },
    ];
    const merged = await readReturnHistory(s, "sale-own", server);
    expect(merged.qtyByLine.get("ln-1")).toBe(550n);
    expect(merged.refunded.cashMinor).toBe(1000n);
  });

  it("فاتورة الجهاز الآخر باسم عميلها وإلغائها، وما على الجهاز نفسه لا يتكرر", async () => {
    const s = await storage();
    await storeParties(s, [party("0", T0)], T0);
    await ownSale(s, T1);
    const p = page([otherSale(), otherSale("sale-own")]);
    await applyRemotePage(s, { ...p, entities: [...p.entities, reversalOf("sale-x")] }, at(T2));
    const rows = await readRemoteSales(s);
    expect(rows.map((r) => [r.sale.id, r.sale.party_name, r.reversal?.reason])).toEqual([
      ["sale-x", "عميل", "مكررة"],
    ]);
    expect(await readReversal(s, "sale-own")).toBeNull();
  });

  it("الكاشير لا يرى فواتير غيره، والمالك والمدير يريانها", () => {
    expect(["owner", "manager", "cashier", undefined].map(seesOtherDevices)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
