import { MemoryStorage } from "@sting/platform/memory";
import { tx } from "@sting/texts";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import * as Print from "expo-print";
import type { ReactElement } from "react";
import { Linking } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { OrderDetailScreen } from "@/features/purchasing/order-detail";
import { setSecretsForTests } from "@/lib/secrets";
import { ANONYMOUS, SessionProvider, type SessionState } from "@/lib/session";
import { setStorageForTests } from "@/lib/storage";

const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() };
jest.mock("expo-router", () => ({
  // كائن ثابت كما في expo-router: الشاشة تعيد التحميل حين يتغيّر
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({}),
  Redirect: () => null,
}));
jest.mock("expo-crypto", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
  getRandomValues: (a: Uint8Array) => a,
}));
jest.mock("@/lib/web", () => ({ WEB_URL: "https://plus.test", openOnWeb: jest.fn() }));

const T = "PUR-06";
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

const LINE = {
  id: "l1",
  item_id: "i1",
  item_name: "دقيق",
  unit_code: "bag",
  unit_name: "كيس",
  factor_milli: "1000",
  qty_milli: "40000",
  base_qty_milli: "40000",
  received_base_qty_milli: "0",
  line_no: 1,
};
const ORDER = {
  id: "o1",
  number: "122",
  supplier_id: "s1",
  supplier_name: "مطاحن سيقا",
  branch_id: "b1",
  status: "open",
  status_label: "محفوظ — لم يُرسل",
  status_hint: "محفوظ ولم يُرسل بعد. لا يتحرّك مخزون قبل الاستلام.",
  items_summary: "دقيق",
  lines_count: 1,
  estimated_total_minor: "900000",
  value_hidden: false,
  note: "",
  created_by_name: "منى",
  created_at: "2026-12-01T08:00:00Z",
  sent_at: "",
  send_error: "",
  cancelled_at: "",
  cancelled_reason: "",
  lines: [{ ...LINE, est_unit_price_minor: "22500", est_total_minor: "900000" }],
};

type Calls = { method: string; path: string; body: unknown }[];

function server(routes: Record<string, [number, unknown]>, calls: Calls): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input as Request;
    const url = new URL(typeof input === "string" ? input : req.url);
    const method = (init?.method ?? req.method ?? "GET").toUpperCase();
    const text = method === "GET" ? "" : await req.clone().text();
    calls.push({ method, path: url.pathname, body: text ? (JSON.parse(text) as unknown) : null });
    const hit = routes[`${method} ${url.pathname}`];
    if (!hit) throw new TypeError("Network request failed");
    return new Response(JSON.stringify(hit[1]), {
      status: hit[0],
      headers: { "content-type": "application/json" },
    });
  };
}

const renderWith = (ui: ReactElement, fetchImpl: typeof fetch) =>
  render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <SessionProvider fetchImpl={fetchImpl} initial={ACTIVE}>
        {ui}
      </SessionProvider>
    </SafeAreaProvider>,
  );

const hint = () => screen.getByTestId(T).props.accessibilityHint as string;
const btn = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  setStorageForTests(new MemoryStorage());
  const mem = new Map<string, string>();
  setSecretsForTests({
    get: (k) => Promise.resolve(mem.get(k) ?? null),
    set: (k, v) => Promise.resolve(void mem.set(k, v)),
    delete: (k) => Promise.resolve(void mem.delete(k)),
  });
  (Print.printAsync as jest.Mock).mockClear();
});
afterEach(async () => {
  await cleanup();
});

describe("PUR-06 — تفاصيل أمر الشراء (0005 §٣٠٢)", () => {
  it("المالك يطبع الأمر فيُعلَّم «مُرسل» بالقناة — لا قبل الطباعة", async () => {
    const calls: Calls = [];
    const fetchImpl = server(
      {
        "GET /api/inventory/purchasing/orders/o1": [
          200,
          { order: ORDER, can_manage: true, ask_name: "منى", shop_name: "الواحة" },
        ],
        "POST /api/inventory/purchasing/orders/o1/send": [
          200,
          { order: { ...ORDER, status: "sent", status_label: "مُرسل", sent_at: ORDER.created_at } },
        ],
      },
      calls,
    );
    await renderWith(<OrderDetailScreen orderId="o1" />, fetchImpl);
    await screen.findByText(tx(T, "اطبعه أو شاركه عبر واتساب — يُعلَّم «مُرسل» بعدها."));
    expect(screen.getAllByText("9,000.00", { exact: false }).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.path.endsWith("/send"))).toBe(false);
    await fireEvent.press(btn(tx(T, "اطبع")));
    await waitFor(() => expect(hint()).toBe("success"));
    expect(Print.printAsync).toHaveBeenCalledTimes(1);
    const html = ((Print.printAsync as jest.Mock).mock.calls as [{ html: string }][])[0]?.[0].html;
    expect(html).toContain("مطاحن سيقا");
    expect(html).not.toContain("9,000.00");
    expect(calls.find((c) => c.path.endsWith("/send"))?.body).toEqual({ channel: "print" });
  });

  it("واتساب بنصّ الأمر بلا أسعار؛ وتعذّر فتحه لا يعلّم الأمر", async () => {
    const calls: Calls = [];
    const open = jest.spyOn(Linking, "openURL").mockRejectedValueOnce(new Error("no app"));
    const fetchImpl = server(
      {
        "GET /api/inventory/purchasing/orders/o1": [
          200,
          { order: ORDER, can_manage: true, ask_name: "", shop_name: "الواحة" },
        ],
      },
      calls,
    );
    await renderWith(<OrderDetailScreen orderId="o1" />, fetchImpl);
    await fireEvent.press(await screen.findByRole("button", { name: tx(T, "شارك عبر واتساب") }));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    const url = decodeURIComponent(String(open.mock.calls[0]?.[0]));
    expect(url).toContain("أمر شراء 122 — الواحة");
    expect(url).toContain("- دقيق: 40 كيس");
    expect(url).not.toContain("9,000");
    expect(calls.some((c) => c.path.endsWith("/send"))).toBe(false);
    open.mockRestore();
  });

  it("أمين المخزن يرى الكميات بلا أسعار ولا يرسل ولا يلغي", async () => {
    const calls: Calls = [];
    const fetchImpl = server(
      {
        "GET /api/inventory/purchasing/orders/o1": [
          200,
          {
            order: { ...ORDER, value_hidden: true, estimated_total_minor: "", lines: [LINE] },
            can_manage: false,
            ask_name: "منى",
            shop_name: "الواحة",
          },
        ],
      },
      calls,
    );
    await renderWith(<OrderDetailScreen orderId="o1" />, fetchImpl);
    await screen.findByText("دقيق");
    expect(hint()).toBe("ready");
    expect(screen.queryByRole("button", { name: tx(T, "اطبع") })).toBeNull();
    expect(screen.queryByRole("button", { name: tx(T, "ألغِ الأمر") })).toBeNull();
    expect(screen.queryByText("9,000.00", { exact: false })).toBeNull();
    expect(
      screen.getByText(
        tx(T, "أمين المخزن يرى الأمر ليستلم بناءً عليه. الإرسال والإلغاء للمالك والمحاسب."),
      ),
    ).toBeTruthy();
  });

  it("الإلغاء بلا سبب = validation_error ولا يُرسل؛ وبسبب يُلغى", async () => {
    const calls: Calls = [];
    const fetchImpl = server(
      {
        "GET /api/inventory/purchasing/orders/o1": [
          200,
          { order: ORDER, can_manage: true, ask_name: "", shop_name: "" },
        ],
        "POST /api/inventory/purchasing/orders/o1/cancel": [
          200,
          {
            order: {
              ...ORDER,
              status: "cancelled",
              status_label: "ملغى",
              cancelled_reason: "المورد أوقف الصنف",
            },
          },
        ],
      },
      calls,
    );
    await renderWith(<OrderDetailScreen orderId="o1" />, fetchImpl);
    await fireEvent.press(await screen.findByRole("button", { name: tx(T, "ألغِ الأمر") }));
    await fireEvent.press(btn(tx(T, "ألغِ الأمر")));
    await waitFor(() => expect(hint()).toBe("validation_error"));
    expect(calls.some((c) => c.path.endsWith("/cancel"))).toBe(false);
    await fireEvent.changeText(screen.getByLabelText(tx(T, "السبب — إلزامي")), "المورد أوقف الصنف");
    await fireEvent.press(btn(tx(T, "ألغِ الأمر")));
    await waitFor(() => expect(hint()).toBe("success"));
    expect(calls.find((c) => c.path.endsWith("/cancel"))?.body).toEqual({
      reason: "المورد أوقف الصنف",
    });
    expect(screen.getByText("المورد أوقف الصنف", { exact: false })).toBeTruthy();
  });
});
