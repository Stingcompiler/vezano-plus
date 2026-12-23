import { formatMinorShort } from "@sting/app-core";
import { MemoryStorage } from "@sting/platform/memory";
import {
  type LocalReturn,
  openShiftLocally,
  readSales,
  saveSaleLocally,
  writeCartDraft,
} from "@sting/sync-core";
import { tx } from "@sting/texts";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ReactElement } from "react";
import { SafeAreaProvider } from "react-native-safe-area-context";

import Matching from "@/app/parties/receipts/matching";
import Invoices from "@/app/pos/invoices/index";
import PayBank from "@/app/pos/pay-bank";
import CloseShift from "@/app/shifts/close";
import { SHIFT_CONTEXT_META } from "@/lib/pos";
import { receiptLines, returnDocLines } from "@/lib/receipt-print";
import { nativeRoute } from "@/lib/routes";
import { setSecretsForTests } from "@/lib/secrets";
import { ANONYMOUS, SessionProvider, type SessionState } from "@/lib/session";
import { setStorageForTests } from "@/lib/storage";

/**
 * مراجعة البيع 2026-11-22 — المرحلة ٣ على الهاتف (0005 §٢٩٦)، نظير `apps/web/e2e/sales-phase3.spec.ts`:
 * شريحة «تحويل» (POS-14) بمرجع، وتحويلات البيع في PTY-10، والبحث في الفواتير، وتحويلات الوردية عند
 * الإقفال، والإيصال ووثيقة المرتجع.
 */
const mockPush = jest.fn();
jest.mock("expo-router", () => ({
  useRouter: () => ({ replace: jest.fn(), push: mockPush, back: jest.fn() }),
  useLocalSearchParams: () => ({}),
  useFocusEffect: (cb: () => void) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require("react") as typeof import("react")).useEffect(cb, [cb]);
  },
  Redirect: () => null,
}));
jest.mock("expo-crypto", () => {
  let n = 0;
  return {
    randomUUID: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    getRandomValues: (a: Uint8Array) => a,
  };
});
jest.mock("@/lib/web", () => ({ WEB_URL: "https://plus.test", openOnWeb: jest.fn() }));

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};
const ACTIVE: SessionState = {
  ...ANONYMOUS,
  status: "active",
  tenantId: "t1",
  userId: "u1",
  setupDone: true,
  deviceId: "d1",
  tokens: { access: "a", refresh: "r", sessionId: "s" },
};

type Handler = (url: string) => { status?: number; body: unknown };
let routes: Record<string, Handler> = {};
const calls: { url: string; body: unknown }[] = [];
const server = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const raw =
    input instanceof Request ? await input.clone().text() : (init?.body as string | undefined);
  calls.push({ url, body: raw ? (JSON.parse(raw) as unknown) : null });
  const key = Object.keys(routes).find((k) => url.includes(k));
  if (!key) throw new TypeError("Network request failed");
  const out = routes[key](url);
  return new Response(JSON.stringify(out.body), {
    status: out.status ?? 200,
    headers: { "Content-Type": "application/json" },
  });
};

const renderWith = (ui: ReactElement) =>
  render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <SessionProvider fetchImpl={server} initial={ACTIVE}>
        {ui}
      </SessionProvider>
    </SafeAreaProvider>,
  );

const LINE = {
  id: "l1",
  item_id: "i1",
  item_name: "سكر",
  unit_id: "u1",
  unit_code: "kg",
  unit_name: "كيلو",
  factor_milli: "1000",
  decimal_places: 0 as const,
  qty_milli: "2000",
  unit_price_minor: "10000",
};

let storage: MemoryStorage;
async function seed() {
  await storage.transaction((t) =>
    t.putMeta(
      SHIFT_CONTEXT_META,
      JSON.stringify({
        branchId: "b1",
        branchName: "الرئيسي",
        branchCode: "KRT",
        deviceId: "d1",
        deviceName: "هاتف 1",
        devicePrefix: "A2",
        userId: "u1",
        userName: "سميرة",
        roleName: "كاشير",
        roleCode: "cashier",
      }),
    ),
  );
  return (
    await openShiftLocally(storage, {
      shiftId: "s-1",
      operationId: "op-shift",
      branchId: "b1",
      branchName: "الرئيسي",
      deviceId: "d1",
      deviceName: "هاتف 1",
      userId: "u1",
      userName: "سميرة",
      openingFloatMinor: "50000",
      businessDate: "2026-11-28",
      occurredAt: new Date().toISOString(),
    })
  ).shift;
}

beforeEach(() => {
  mockPush.mockClear();
  routes = {};
  calls.length = 0;
  storage = new MemoryStorage();
  setStorageForTests(storage);
  const mem = new Map<string, string>();
  setSecretsForTests({
    get: (k) => Promise.resolve(mem.get(k) ?? null),
    set: (k, v) => Promise.resolve(void mem.set(k, v)),
    delete: (k) => Promise.resolve(void mem.delete(k)),
  });
});
afterEach(async () => {
  await cleanup();
});

describe("المرحلة ٣ من مراجعة البيع على الهاتف (0005 §٢٩٦)", () => {
  it("POS-14: «تحويل» يحفظ البيع بمرجع لازم، والمرجع المستعمل لا يُستهلك مرتين", async () => {
    await seed();
    await writeCartDraft(storage, { lines: [LINE] });
    await renderWith(<PayBank />);
    const save = await screen.findByRole("button", {
      name: new RegExp(tx("POS-14", "حفظ البيع —")),
    });
    // بلا مرجع: الحفظ معطّل بسببه
    expect(screen.getAllByText(tx("POS-14", "اكتب مرجع التحويل.")).length).toBeGreaterThan(0);
    await fireEvent.changeText(screen.getByLabelText(tx("POS-14", "مرجع التحويل")), " BNK1 ");
    await fireEvent.press(save);
    await waitFor(async () => expect(await readSales(storage)).toHaveLength(1));
    const [sale] = await readSales(storage);
    expect(sale?.bank_minor).toBe("20000");
    expect(sale?.cash_minor).toBe("0");
    expect(sale?.bank_reference).toBe("BNK1");
    expect(await screen.findByText(tx("POS-14", "تحويل بنكي · المرجع"))).toBeTruthy();

    // بيع ثانٍ بالمرجع نفسه يُوقَف على الجهاز
    await cleanup();
    await writeCartDraft(storage, { lines: [LINE] });
    await renderWith(<PayBank />);
    await fireEvent.changeText(await screen.findByLabelText(tx("POS-14", "مرجع التحويل")), "BNK1");
    await fireEvent.press(
      screen.getByRole("button", { name: new RegExp(tx("POS-14", "حفظ البيع —")) }),
    );
    expect(await screen.findByText(tx("POS-14", "مرجع تحويل لا يُستهلك مرتين"))).toBeTruthy();
    expect(await readSales(storage)).toHaveLength(1);
  });

  it("SHIFT-04: تحويلات الوردية بجانب النقد، والإيصال بالمرجع والمستلَم والكاشير والفرع", async () => {
    const shift = await seed();
    const base = {
      shift,
      branchCode: "KRT",
      devicePrefix: "A2",
      deviceId: "d1",
      userId: "u1",
      userName: "سميرة",
      businessDate: "2026-11-28",
      occurredAt: new Date().toISOString(),
      draft: { lines: [LINE], updated_at: "" },
    };
    const bank = await saveSaleLocally(storage, {
      ...base,
      operationId: "op-b",
      saleId: "sale-b",
      payments: [{ paymentId: "p-b", method: "bank", amountMinor: "20000", reference: "BNK9" }],
      memberIds: { lines: ["ln-b"], movements: ["mv-b"] },
    });
    const cash = await saveSaleLocally(storage, {
      ...base,
      operationId: "op-c",
      saleId: "sale-c",
      payments: [
        {
          paymentId: "p-c",
          method: "cash",
          amountMinor: "20000",
          receivedMinor: "50000",
          changeMinor: "30000",
        },
      ],
      memberIds: { lines: ["ln-c"], movements: ["mv-c"] },
    });
    await renderWith(<CloseShift />);
    expect(
      (await screen.findAllByText(tx("SHIFT-04", "تحويلات الوردية"), { exact: false })).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText(formatMinorShort("20000"), { exact: false }).length).toBeGreaterThan(
      0,
    );

    const b = receiptLines(bank.sale, { branchName: "الرئيسي" }).map((l) => l.label);
    expect(b).toEqual(
      expect.arrayContaining([
        tx("POS-08", "تحويل بنكي"),
        tx("POS-08", "· المرجع"),
        tx("POS-08", "الكاشير"),
        tx("POS-08", "الفرع"),
      ]),
    );
    expect(b.join(" ")).not.toContain("غير مطابق");
    const c = receiptLines(cash.sale);
    expect(c.find((l) => l.label === tx("POS-08", "المستلَم"))?.value).toBe(
      formatMinorShort("50000"),
    );
    expect(c.find((l) => l.label === tx("POS-08", "الباقي"))?.value).toBe(
      formatMinorShort("30000"),
    );
  });

  it("POS-10: وثيقة المرتجع بأصلها وقيمتها بعد الخصم ووجهاتها", () => {
    const ret: LocalReturn = {
      id: "r1",
      return_number: "RET-KRT-A2-26-000001",
      sale_id: "sale-1",
      invoice_number: "INV-KRT-A2-26-000007",
      shift_id: "s-1",
      branch_id: "b1",
      user_name: "سميرة",
      party_id: "p1",
      party_name: "أحمد",
      condition: "good",
      destination: "mixed",
      total_minor: "20800",
      cash_minor: "800",
      bank_minor: "0",
      credit_minor: "20000",
      lines: [
        {
          id: "x",
          sale_line_id: "l1",
          item_id: "i1",
          item_name: "سكر",
          unit_code: "kg",
          qty_milli: "1000",
          decimal_places: 0,
          line_total_minor: "20800",
        },
      ],
      business_date: "2026-11-28",
      occurred_at: "2026-11-28T10:00:00Z",
      operation_id: "op-r",
    };
    const lines = returnDocLines(ret, { branchName: "الرئيسي" });
    expect(lines[0]).toEqual({ label: tx("POS-10", "من الفاتورة"), value: ret.invoice_number });
    const byLabel = Object.fromEntries(lines.map((l) => [l.label, l.value]));
    expect(byLabel[tx("POS-10", "قيمة المرتجع بعد خصم الفاتورة")]).toBe(formatMinorShort("20800"));
    expect(byLabel[tx("POS-10", "رُدّ نقداً")]).toBe(formatMinorShort("800"));
    expect(byLabel[`${tx("POS-10", "خُصم من الذمّة —")} أحمد`]).toBe(formatMinorShort("20000"));
    expect(byLabel[tx("POS-10", "الفرع")]).toBe("الرئيسي");
  });

  it("POS-09: البحث يرسل q ويرشّح، وفاتورة التحويل تُرى «تحويل»", async () => {
    const shift = await seed();
    await saveSaleLocally(storage, {
      shift,
      branchCode: "KRT",
      devicePrefix: "A2",
      deviceId: "d1",
      userId: "u1",
      userName: "سميرة",
      businessDate: "2026-11-28",
      occurredAt: new Date().toISOString(),
      draft: { lines: [LINE], updated_at: "" },
      operationId: "op-b",
      saleId: "sale-b",
      payments: [{ paymentId: "p-b", method: "bank", amountMinor: "20000", reference: "BNK9" }],
      memberIds: { lines: ["ln-b"], movements: ["mv-b"] },
    });
    routes = {
      "/api/sales": () => ({
        body: {
          rows: [
            {
              id: "srv-1",
              invoice_number: "INV-OLD-77",
              party_name: "سلمى عثمان",
              total_minor: "5000",
              bank_minor: "0",
              occurred_at: "2026-11-10T10:00:00Z",
              date_suspect: false,
              sync_state: "synced",
            },
          ],
        },
      }),
    };
    await renderWith(<Invoices />);
    expect(await screen.findByText("INV-KRT-A2-26-000001")).toBeTruthy();
    expect(screen.getByText(tx("POS-09", "تحويل"), { exact: false })).toBeTruthy();
    await fireEvent.changeText(
      screen.getByLabelText(tx("POS-09", "بحث برقم الفاتورة أو اسم العميل")),
      "سلمى",
    );
    expect(await screen.findByText("INV-OLD-77")).toBeTruthy();
    await waitFor(() =>
      expect(calls.some((c) => decodeURIComponent(c.url).includes("q=سلمى"))).toBe(true),
    );
    expect(screen.queryByText("INV-KRT-A2-26-000001")).toBeNull();
  });

  it("POS-09: فاتورة جهاز آخر المسحوبة تُرى بلا شبكة للمدير، ولا يراها الكاشير", async () => {
    await seed();
    const at = new Date().toISOString();
    await storage.transaction(async (t) => {
      await t.putProjection({
        key: "remote:sales.Sale:r-1",
        value: {
          id: "r-1",
          invoice_number: "INV-REMOTE-1",
          party_id: "",
          total_minor: "7700",
          bank_minor: "0",
          business_date: at.slice(0, 10),
          occurred_at: at,
          lines: [],
        },
      });
    });
    const cashier = await renderWith(<Invoices />);
    expect(await screen.findByText(tx("POS-09", "لا فواتير"))).toBeTruthy();
    expect(screen.queryByText("INV-REMOTE-1")).toBeNull();
    await cashier.unmount();
    await storage.transaction(async (t) => {
      const ctx = JSON.parse((await t.getMeta(SHIFT_CONTEXT_META)) ?? "{}") as object;
      await t.putMeta(SHIFT_CONTEXT_META, JSON.stringify({ ...ctx, roleCode: "manager" }));
    });
    await renderWith(<Invoices />);
    expect(await screen.findByText("INV-REMOTE-1")).toBeTruthy();
  });

  it("PTY-10: تحويل البيع يُطابَق في البيع، و«لم يصل» يذهب بسببه، والمكرّر معلَن", async () => {
    const row = {
      id: "pay-1",
      source: "sale",
      sale_id: "sale-1",
      receipt_number: "INV-KRT-A2-26-000009",
      kind: "sale",
      party_id: "",
      party_name: "",
      amount_minor: "16400",
      reference: "BNK55",
      business_date: "2026-11-28",
      occurred_at: "2026-11-28T10:00:00Z",
      user_name: "سميرة",
      branch_name: "الرئيسي",
      reference_also_in: ["REC-KRT-A2-26-000003"],
    };
    let rows = [row];
    routes = {
      "/api/parties/receipts/unmatched": () => ({
        body: {
          rows,
          totals: { count: rows.length, receipts_minor: "0", sales_minor: "16400" },
          computed_at: "",
        },
      }),
      "/api/sales/payments/pay-1/not-arrived": () => {
        rows = [];
        return { body: { payment: {}, sale_id: "sale-1", invoice_number: "x", party: null } };
      },
    };
    await renderWith(<Matching />);
    expect(
      await screen.findByText(tx("PTY-10", "بيع بالتحويل · المرجع"), { exact: false }),
    ).toBeTruthy();
    expect(screen.getByText(tx("PTY-10", "نقدي"))).toBeTruthy();
    expect(screen.getByText(tx("PTY-10", "⚠ المرجع نفسه في"), { exact: false })).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: tx("PTY-10", "لم يصل") }));
    expect(
      screen.getByText(tx("PTY-10", "بلا عميل مسمّى: يُسجَّل المبلغ غير محصَّل.")),
    ).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: tx("PTY-10", "سجّل أنه لم يصل") }));
    expect(await screen.findByText(tx("PTY-10", "سُجّل أنه لم يصل"))).toBeTruthy();
    const call = calls.find((c) => c.url.includes("/not-arrived"));
    expect(call?.body).toEqual({ reason: tx("PTY-10", "لم يصل التحويل إلى الحساب") });
    expect(calls.some((c) => c.url.includes("/api/parties/receipts/pay-1"))).toBe(false);
  });

  it("المسارات: «/pos/pay/bank» يُفتح داخلياً", () => {
    expect(nativeRoute("/pos/pay/bank")).toBe("/pos/pay-bank");
  });
});
