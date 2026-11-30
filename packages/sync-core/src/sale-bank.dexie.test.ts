import "fake-indexeddb/auto";
import { DexieStorage } from "@sting/platform/dexie";
import { expect, it } from "vitest";

import type { CartDraftLine } from "./pos-local";
import { type ReceiptInput, saveReceiptLocally } from "./receipt-local";
import {
  readSaleCashRows,
  readShiftTransfers,
  saveSaleLocally,
  type SaleInput,
} from "./sale-local";
import { openShiftLocally, readShiftCash } from "./shift-local";
import { describeOperation } from "./sync-log";

const sugar: CartDraftLine = {
  id: "l1",
  item_id: "i1",
  item_name: "سكر",
  unit_id: "u-kg",
  unit_code: "كغ",
  unit_name: "كيلوغرام",
  factor_milli: "1000",
  decimal_places: 3,
  qty_milli: "1000",
  unit_price_minor: "10000",
};

/**
 * S-07 (0005 §٢٩٦): بيع بتحويل يحفظ مرجعه في الإسقاط (للإيصال)، ومجموع تحويلات الوردية يضم البيع
 * وسداد العميل بتحويل — لا الردّ ولا النقد ولا وردية أخرى — ولا يدخل الدرج.
 */
it("تحويل البيع: المرجع في الإسقاط، وتحويلات الوردية بجانب النقد", async () => {
  const s = new DexieStorage({ databaseName: `sale-bank-${Math.random()}` });
  const { shift } = await openShiftLocally(s, {
    shiftId: "s1",
    operationId: "op-open",
    branchId: "b1",
    branchName: "الفرع الرئيسي",
    deviceId: "d1",
    deviceName: "كاشير 2",
    userId: "u1",
    userName: "سميرة ع.",
    openingFloatMinor: "184000",
    businessDate: "2026-09-16",
    occurredAt: "2026-09-16T08:00:00Z",
  });
  const sale: SaleInput = {
    operationId: "op-sale-b",
    saleId: "sale-b",
    draft: { lines: [sugar], updated_at: "" },
    payments: [{ paymentId: "pay-b", method: "bank", amountMinor: "10000", reference: " BNK7 " }],
    shift,
    branchCode: "KRT",
    devicePrefix: "A2",
    deviceId: "d1",
    userId: "u1",
    userName: "سميرة ع.",
    businessDate: "2026-09-16",
    occurredAt: "2026-09-16T10:34:00Z",
    memberIds: { lines: ["ln-1"], movements: ["mv-1"] },
  };
  const saved = (await saveSaleLocally(s, sale)).sale;
  expect(saved.bank_reference).toBe("BNK7");
  expect(saved.bank_minor).toBe("10000");

  let n = 0;
  const receipt = (over: Partial<ReceiptInput>) => {
    n += 1;
    return saveReceiptLocally(s, {
      operationId: `op-r-${n}`,
      receiptId: `r-${n}`,
      partyId: "p1",
      partyName: "أحمد",
      kind: "receipt",
      method: "bank",
      amountMinor: "2500",
      reference: `R-${n}`,
      shift,
      branchCode: "KRT",
      devicePrefix: "A2",
      deviceId: "d1",
      userId: "u1",
      userName: "سميرة ع.",
      businessDate: "2026-09-16",
      occurredAt: "2026-09-16T11:00:00Z",
      ...over,
    });
  };
  await receipt({});
  await receipt({ kind: "refund", reason: "ردّ" });
  await receipt({ method: "cash", reference: "" });
  expect(await readShiftTransfers(s, shift.id)).toEqual({ count: 2, totalMinor: 12500n });
  expect(await readShiftTransfers(s, "other")).toEqual({ count: 0, totalMinor: 0n });

  // الدرج لا يرى التحويل: الافتتاحي وحده
  const cash = await readShiftCash(s, shift, await readSaleCashRows(s, shift.id));
  expect(cash.expectedCashMinor).toBe(184000n);

  // سجلّ المزامنة يسمّي البيع «بيع بالتحويل» لا «بيع نقدي»
  const ops = await s.read((tx) => tx.listOperationsByState("local"));
  const op = ops.find((o) => o.kind === "sale")!;
  expect(describeOperation(op).title).toBe("فاتورة — بيع بالتحويل");
});
