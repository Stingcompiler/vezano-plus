import { MemoryStorage } from "@sting/platform/memory";
import { tx } from "@sting/texts";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ReactElement } from "react";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { DirectNewScreen } from "@/features/purchasing/direct-new";
import { DocumentScreen } from "@/features/purchasing/document";
import { setSecretsForTests } from "@/lib/secrets";
import { ANONYMOUS, SessionProvider, type SessionState } from "@/lib/session";
import { setStorageForTests } from "@/lib/storage";

const mockRouter = { replace: jest.fn(), push: jest.fn(), back: jest.fn() };
jest.mock("expo-router", () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({}),
  Redirect: () => null,
}));
jest.mock("expo-crypto", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
  getRandomValues: (a: Uint8Array) => a,
}));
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

type Calls = { method: string; path: string; body: unknown }[];
type Route = [number, unknown] | (() => [number, unknown]);

function server(routes: Record<string, Route>, calls: Calls): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input as Request;
    const url = new URL(typeof input === "string" ? input : req.url);
    const method = (init?.method ?? req.method ?? "GET").toUpperCase();
    const text = method === "GET" ? "" : await req.clone().text();
    calls.push({ method, path: url.pathname, body: text ? (JSON.parse(text) as unknown) : null });
    const hit = routes[`${method} ${url.pathname}`];
    if (!hit) throw new TypeError("Network request failed");
    const [status, body] = typeof hit === "function" ? hit() : hit;
    return new Response(JSON.stringify(body), {
      status,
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

const hint = (id: string) => screen.getByTestId(id).props.accessibilityHint as string;
const btn = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  mockRouter.push.mockClear();
  setStorageForTests(new MemoryStorage());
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

const LIST = {
  orders: [],
  open_count: 0,
  closed_count: 0,
  scope: "open",
  supplier_id: "",
  suppliers: [{ id: "s1", name: "جملة السوق المركزي" }],
  can_create: true,
  value_hidden: false,
  ask_name: "",
  last_closed: null,
  as_of: "",
};

const LINE = {
  id: "l1",
  item_name: "سكر",
  unit_name: "كرتون",
  ordered_qty_milli: "0",
  received_qty_milli: "10000",
  unit_price_minor: "90000",
  est_unit_price_minor: "",
  line_total_minor: "900000",
  excess_reason: "",
  is_gift: false,
  returned_qty_milli: "0",
  diff: "",
  removable: true,
};
const DOC = {
  id: "d9",
  number: "12",
  order_id: "",
  order_number: "",
  supplier_id: "s1",
  supplier_name: "جملة السوق المركزي",
  branch_name: "الرئيسي",
  supplier_invoice_number: "",
  status: "draft",
  status_label: "مسوّدة",
  total_minor: "0",
  order_estimated_minor: "",
  diff_count: 0,
  due_days: 30,
  lines: [] as (typeof LINE)[],
  approved_by_name: "",
  approved_at: "",
  referred_to_name: "",
  effects: {},
  linked_receipts: [],
  receipt_candidates: [],
  blockers: [{ code: "lines_required" }],
  can_edit_lines: true,
  approval: { viewer_name: "منى", limit_minor: "", over_limit: false, can_approve: true },
};

describe("I-15 — مستند شراء مباشر والسطر اليدوي (0005 §٣٠٤)", () => {
  it("PUR-07: المورد ← «ابدأ المستند» ينشئ مسوّدة ويفتحها؛ أمين المخزن permission_denied", async () => {
    const calls: Calls = [];
    await renderWith(
      <DirectNewScreen />,
      server(
        {
          "GET /api/inventory/purchasing/orders": [200, LIST],
          "POST /api/inventory/purchasing/documents": [201, { document: DOC }],
        },
        calls,
      ),
    );
    await waitFor(() => expect(hint("PUR-07")).toBe("ready"));
    await fireEvent.press(btn(tx("PUR-07", "ابدأ المستند")));
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith({
        pathname: "/purchasing/documents/[id]",
        params: { id: "d9" },
      }),
    );
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ supplier_id: "s1" });
    await cleanup();
    await renderWith(
      <DirectNewScreen />,
      server({ "GET /api/inventory/purchasing/orders": [200, { ...LIST, can_create: false }] }, []),
    );
    await waitFor(() => expect(hint("PUR-07")).toBe("permission_denied"));
  });

  it("PUR-03: سطر يدوي يُضاف بكميته وسعره ثم يُزال", async () => {
    const calls: Calls = [];
    let current = DOC;
    await renderWith(
      <DocumentScreen documentId="d9" />,
      server(
        {
          "GET /api/inventory/purchasing/documents/d9": () => [200, { document: current }],
          "PATCH /api/inventory/purchasing/documents/d9": () => [200, { document: current }],
          "GET /api/catalog/items": [
            200,
            {
              items: [
                {
                  id: "i1",
                  name: "سكر",
                  base_unit_code: "kg",
                  base_unit_name: "كغ",
                  units: [{ code: "carton", name: "كرتون" }],
                },
              ],
            },
          ],
          "POST /api/inventory/purchasing/documents/d9/add_line": () => {
            current = { ...DOC, lines: [LINE], total_minor: "900000", blockers: [] };
            return [200, { document: current }];
          },
          "POST /api/inventory/purchasing/documents/d9/remove_line": () => {
            current = DOC;
            return [200, { document: current }];
          },
        },
        calls,
      ),
    );
    await screen.findByText(tx("PUR-03", "أضف الأصناف كما في فاتورة المورد."));
    await fireEvent.press(await screen.findByRole("button", { name: tx("PUR-03", "الصنف") }));
    await fireEvent.press(await screen.findByText("سكر"));
    await fireEvent.press(btn(tx("PUR-03", "وحدة الشراء")));
    await fireEvent.press(await screen.findByText("كرتون"));
    await fireEvent.changeText(screen.getByLabelText(tx("PUR-03", "الكمية")), "10");
    await fireEvent.changeText(screen.getByLabelText(tx("PUR-03", "سعر الوحدة")), "900");
    await fireEvent.press(btn(tx("PUR-03", "أضف صنفاً")));
    await waitFor(() =>
      expect(calls.find((c) => c.path.endsWith("/add_line"))?.body).toEqual({
        item_id: "i1",
        unit_code: "carton",
        qty_milli: "10000",
        unit_price_minor: "90000",
      }),
    );
    await fireEvent.press(await screen.findByRole("button", { name: tx("PUR-03", "أزل") }));
    await waitFor(() =>
      expect(calls.find((c) => c.path.endsWith("/remove_line"))?.body).toEqual({ line_id: "l1" }),
    );
    await screen.findByText(tx("PUR-03", "أضف الأصناف كما في فاتورة المورد."));
  });
});
