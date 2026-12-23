import "fake-indexeddb/auto";
import type { StoragePort } from "@sting/platform";
import { DexieStorage } from "@sting/platform/dexie";
import { MemoryStorage } from "@sting/platform/memory";
import { describe, expect, it } from "vitest";

import { activateBootstrap, beginBootstrap, type BootstrapImage } from "./bootstrap";
import { adoptEpoch, EPOCH_KEY } from "./epoch";
import {
  readPartyPendingCredit,
  readPendingCreditByParty,
  refreshLocalParties,
  type ServerParty,
  storeParties,
} from "./parties-list";
import { PARTY_PREFIX } from "./parties-local";
import { applyResults } from "./pusher";
import {
  readPendingReceiptsByParty,
  readPendingSupplierPayments,
  saveReceiptLocally,
} from "./receipt-local";
import { saveSaleLocally } from "./sale-local";
import { type LocalShift, openShiftLocally } from "./shift-local";

/**
 * تغطية رصيد الخادم لعمليات هذا الجهاز بالرقم لا بالساعة: جهاز ساعته متقدمة كان يعدّ بيعه المؤكد مرتين
 * حتى يمرّ الفارق، والمتأخرة تُسقط بيعاً لم يدخل الرصيد.
 */
const E1 = "epoch-1";
const E2 = "epoch-2";
/** وقت الخادم عند حساب الرصيد؛ ساعة الجهاز قبله أو بعده بساعة. */
const SERVER = "2026-12-23T10:00:00Z";
const AHEAD = "2026-12-23T11:00:00Z";
const BEHIND = "2026-12-23T09:00:00Z";
const who = {
  branchCode: "KRT",
  devicePrefix: "A2",
  deviceId: "d1",
  userId: "u1",
  userName: "س",
  businessDate: "2026-12-23",
};

const party = (balance: string, mark: Partial<ServerParty> = {}): ServerParty => ({
  id: "p1",
  name: "عميل",
  name_normalized: "عميل",
  phone: "",
  credit_limit_minor: "0",
  is_customer: true,
  is_supplier: true,
  distinct_from_id: "",
  balance_minor: balance,
  balance_as_of: SERVER,
  last_sale_at: "",
  is_active: true,
  deactivated_at: "",
  updated_at: SERVER,
  ...mark,
});
const at = (seq: string, epoch = E1) => ({ balance_seq: seq, balance_epoch: epoch });

const sell = (s: StoragePort, shift: LocalShift, id: string, occurredAt: string) =>
  saveSaleLocally(s, {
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
          qty_milli: "1000",
          unit_price_minor: "10000",
        },
      ],
      customer: { id: "p1", name: "عميل" },
      updated_at: "",
    },
    payments: [{ paymentId: `${id}-r`, method: "credit", amountMinor: "10000" }],
    shift,
    occurredAt,
    memberIds: { lines: [`${id}-ln`], movements: [`${id}-mv`] },
  });

const receipt = (
  s: StoragePort,
  shift: LocalShift,
  id: string,
  kind: "receipt" | "payment",
  occurredAt: string,
) =>
  saveReceiptLocally(s, {
    ...who,
    operationId: `op-${id}`,
    receiptId: id,
    partyId: "p1",
    partyName: "عميل",
    kind,
    method: "cash",
    amountMinor: "3000",
    shift,
    occurredAt,
  });

/** يقبلها الخادم: أعضاؤها أرقام متتالية من `first`. يعيد آخرها. */
async function accept(s: StoragePort, operationId: string, first: number): Promise<number> {
  const op = (await s.read((tx) => tx.getOperation(operationId)))!;
  await applyResults(s, [
    {
      operation_id: operationId,
      status: "accepted",
      member_receipts: op.members.map((m, i) => ({
        entity: m.entity,
        id: m.id,
        server_seq: String(first + i),
      })),
    },
  ]);
  return first + op.members.length - 1;
}

const pending = async (s: StoragePort) => {
  const one = (await readPartyPendingCredit(s, "p1")).pendingMinor;
  const all = (await readPendingCreditByParty(s)).get("p1")?.pendingMinor ?? 0n;
  expect(all).toBe(one);
  return one;
};

describe.each([
  ["memory", (): StoragePort => new MemoryStorage()],
  ["dexie", (): StoragePort => new DexieStorage({ databaseName: `cover-${Math.random()}` })],
])("تغطية الرصيد برقم الخادم — %s", (_name, make) => {
  async function setup() {
    const s = make();
    await adoptEpoch(s, E1);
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
      businessDate: who.businessDate,
      occurredAt: BEHIND,
    });
    return { s, shift };
  }

  it("ساعة متقدمة: بيع دخل رصيد الخادم لا يُعدّ ثانية، وما بعده يُضاف", async () => {
    const { s, shift } = await setup();
    await sell(s, shift, "a", AHEAD);
    expect(await pending(s)).toBe(10000n);
    const last = await accept(s, "op-a", 101);
    await storeParties(s, [party("10000", at(String(last)))], SERVER);
    expect(await pending(s)).toBe(0n);
    await sell(s, shift, "b", AHEAD);
    expect(await pending(s)).toBe(10000n);
    await accept(s, "op-b", last + 1);
    expect(await pending(s)).toBe(10000n);
  });

  it("ساعة متأخرة: بيع أُكِّد بعد حساب الرصيد يُضاف حتى يصل رصيد يشمله", async () => {
    const { s, shift } = await setup();
    await storeParties(s, [party("0", at("100"))], SERVER);
    await sell(s, shift, "a", BEHIND);
    const last = await accept(s, "op-a", 101);
    expect(await pending(s)).toBe(10000n);
    await storeParties(s, [party("10000", at(String(last)))], SERVER);
    expect(await pending(s)).toBe(0n);
  });

  it("السندات وسندات الصرف بالقاعدة نفسها", async () => {
    const { s, shift } = await setup();
    await receipt(s, shift, "in", "receipt", AHEAD);
    await receipt(s, shift, "out", "payment", AHEAD);
    const last = await accept(s, "op-out", await accept(s, "op-in", 101).then((n) => n + 1));
    const signed = async () => [
      await pending(s),
      (await readPendingReceiptsByParty(s)).get("p1")?.signedMinor ?? 0n,
      (await readPendingSupplierPayments(s, "p1")).signedMinor,
    ];
    await storeParties(s, [party("0", at("100"))], SERVER);
    expect(await signed()).toEqual([-3000n, -3000n, -3000n]);
    await storeParties(s, [party("0", at(String(last)))], SERVER);
    expect(await signed()).toEqual([0n, 0n, 0n]);
  });

  it("خادم قديم بلا رقم: قاعدة الوقت كما كانت، ولا يبقى رقم الرصيد السابق", async () => {
    const { s, shift } = await setup();
    await sell(s, shift, "before", BEHIND);
    await sell(s, shift, "after", AHEAD);
    await accept(s, "op-before", 101);
    await accept(s, "op-after", 201);
    await storeParties(s, [party("0")], SERVER);
    expect(await pending(s)).toBe(10000n);
    await storeParties(s, [party("0", at("50"))], SERVER);
    expect(await pending(s)).toBe(20000n);
    // عاد الخادم إلى إصدار أقدم: رقم 50 كان سيُبقي ما شمله الرصيد الجديد معلّقاً
    await storeParties(s, [party("10000")], SERVER);
    expect(await pending(s)).toBe(10000n);
  });

  it("عضو بلا رقم: قاعدة الوقت", async () => {
    const { s, shift } = await setup();
    await sell(s, shift, "a", BEHIND);
    await accept(s, "op-a", 101);
    const op = (await s.read((tx) => tx.getOperation("op-a")))!;
    const members = op.members.map((m, i) => (i === 0 ? { ...m, serverSeq: null } : m));
    await s.transaction((tx) => tx.putOperation({ ...op, members }));
    await storeParties(s, [party("10000", at("50"))], SERVER);
    expect(await pending(s)).toBe(0n);
  });

  it("تبدّل الجيل: رقم رصيد من الجيل السابق لا يشمل بيعاً من الجديد", async () => {
    const { s, shift } = await setup();
    await sell(s, shift, "a", BEHIND);
    await accept(s, "op-a", 951);
    await storeParties(s, [party("10000", at("1000"))], SERVER);
    expect(await pending(s)).toBe(0n);
    // استُعيد الخادم: عدّاده يعود إلى 900، والبيع يُرفع من جديد بهويته
    await adoptEpoch(s, E2);
    expect(await pending(s)).toBe(10000n);
    const resent = await accept(s, "op-a", 901);
    await sell(s, shift, "b", AHEAD);
    const last = await accept(s, "op-b", resent + 1);
    expect(last).toBeLessThan(1000);
    // رقم 1000 القديم كان سيشمل ب؛ قاعدة الوقت: أ داخل الرصيد وب بعده
    expect(await pending(s)).toBe(10000n);
    await storeParties(s, [party("20000", at(String(last), E2))], SERVER);
    expect(await pending(s)).toBe(0n);
  });

  it("نسخة تهيئة من جيل آخر: أرقام الجيل السابق لا تُقارن بأرصدتها", async () => {
    const { s, shift } = await setup();
    await sell(s, shift, "a", BEHIND);
    await accept(s, "op-a", 951);
    const image: BootstrapImage = {
      image_id: "img",
      sync_epoch: E2,
      snapshot_id: "snap",
      cutoff_server_seq: "900",
      schema_version: 1,
      as_of: SERVER,
      expires_at: AHEAD,
      page_size: 200,
      scopes: [],
      balances: [],
    };
    await beginBootstrap(s, image, { tenantId: "t1", branchId: "b1" });
    expect((await activateBootstrap(s)).outcome).toBe("activated");
    expect(await s.read((tx) => tx.getMeta(EPOCH_KEY))).toBe(E2);
    await storeParties(s, [party("10000", at("900", E2))], SERVER);
    expect(await pending(s)).toBe(0n);
    const op = await s.read((tx) => tx.getOperation("op-a"));
    expect([op?.state, op?.members[0]?.serverSeq]).toEqual(["synced", null]);
  });

  it("من لا يرى المال: الرصيد المحفوظ ورقمه يبقيان معاً", async () => {
    const { s } = await setup();
    await storeParties(s, [party("10000", at("100"))], SERVER);
    const hidden = party("", { balance_as_of: "", ...at("", "") });
    await refreshLocalParties(
      s,
      () => Promise.resolve({ rows: [hidden], as_of: AHEAD }),
      () => Promise.resolve(true),
    );
    const row = await s.read((tx) => tx.getProjection(`${PARTY_PREFIX}p1`));
    expect(row?.value).toMatchObject({ balance_minor: "10000", ...at("100") });
  });
});
