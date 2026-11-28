import { MemoryStorage } from "@sting/platform/memory";
import { tx } from "@sting/texts";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ReactElement } from "react";
import { SafeAreaProvider } from "react-native-safe-area-context";

import OrgFlags from "@/app/org/flags";
import { nativeRoute } from "@/lib/routes";
import { setSecretsForTests } from "@/lib/secrets";
import { ANONYMOUS, SessionProvider, type SessionState } from "@/lib/session";
import { setStorageForTests } from "@/lib/storage";

/**
 * مراجعة المنشأة 2026-11-22 — المرحلة ٢ على الهاتف (O-03؛ 0005 §٢٩٧)، نظير
 * `apps/web/e2e/access-phase2.spec.ts`: ORG-12 «عمليات فوق الصلاحية» بمن وماذا ودوره والحدّ والمبلغ،
 * و«اطّلعت» بملاحظة، ومنفّذ العملية لا يطّلع على وسمه، وحالة المنع.
 */
const mockPush = jest.fn();
jest.mock("expo-router", () => ({
  useRouter: () => ({ replace: jest.fn(), push: mockPush, back: jest.fn() }),
  useLocalSearchParams: () => ({}),
  useFocusEffect: (cb: () => void) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require("react") as typeof import("react")).useEffect(cb, []);
  },
  Redirect: () => null,
}));
jest.mock("@/lib/web", () => ({ WEB_URL: "https://plus.test", openOnWeb: jest.fn() }));

const T = "ORG-12";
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

type Handler = (url: string) => unknown;
let routes: Record<string, Handler> = {};
const calls: { url: string; body: unknown }[] = [];
const server = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const raw =
    input instanceof Request ? await input.clone().text() : (init?.body as string | undefined);
  calls.push({ url, body: raw ? (JSON.parse(raw) as unknown) : null });
  const key = Object.keys(routes).find((k) => url.includes(k));
  if (!key) throw new TypeError("Network request failed");
  return new Response(JSON.stringify(routes[key](url)), {
    status: 200,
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

function flag(over: Record<string, unknown>) {
  return {
    id: "f1",
    operation_id: "op1",
    kind: "sale",
    members: [
      {
        entity: "sales.Sale",
        id: "s1",
        payload: { sale_id: "s1", invoice_number: "INV-KRT-A2-26-000042", total_minor: "25000" },
      },
    ],
    permission: "sell",
    permission_label: "البيع وإصدار الفاتورة",
    reason: "role_forbidden",
    cell_value: "no",
    limit_minor: null,
    amount_minor: "25000",
    executor_name: "حسن",
    role_code: "storekeeper",
    role_name: "أمين مخزن",
    branch_name: "الرئيسي",
    device_name: "جهاز المخزن",
    occurred_at: "2026-11-28T09:00:00Z",
    received_at: "2026-11-28T10:00:00Z",
    acknowledged_at: "",
    acknowledged_by_name: "",
    acknowledge_note: "",
    can_acknowledge: true,
    ...over,
  };
}

beforeEach(() => {
  mockPush.mockClear();
  routes = {};
  calls.length = 0;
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

describe("المرحلة ٢ من مراجعة المنشأة على الهاتف (0005 §٢٩٧)", () => {
  it("ORG-12: من وماذا ودوره والحدّ والمبلغ، و«اطّلعت» يرسل الملاحظة", async () => {
    routes = {
      "/acknowledge": () => ({ item: flag({ can_acknowledge: false }) }),
      "/api/sync/flags": () => ({
        can_review: true,
        as_of: "2026-11-28T10:00:00Z",
        items: [
          flag({}),
          flag({
            id: "f2",
            kind: "sale_return",
            members: [],
            permission: "refund",
            permission_label: "مرتجع",
            reason: "over_limit",
            cell_value: "limit",
            limit_minor: "50000",
            amount_minor: "60000",
            executor_name: "عمر",
            role_code: "manager",
            role_name: "مدير فرع",
            can_acknowledge: false,
          }),
        ],
      }),
    };
    await renderWith(<OrgFlags />);
    expect(await screen.findByText(/عملية فوق صلاحية حسن/)).toBeTruthy();
    expect(screen.getByText(/ليست من صلاحية دوره\./)).toBeTruthy();
    expect(screen.getByText(/فوق حدّ دوره\./)).toBeTruthy();
    expect(screen.getByText(tx(T, "عمليتك — يطّلع عليها غيرك."))).toBeTruthy();
    expect(screen.getAllByRole("button", { name: tx(T, "اطّلعت") })).toHaveLength(1);
    await fireEvent.changeText(
      screen.getByLabelText(tx(T, "ملاحظة (اختياري)")),
      "جرّبها في التدريب",
    );
    await fireEvent.press(screen.getByRole("button", { name: tx(T, "اطّلعت") }));
    await waitFor(() =>
      expect(calls.some((c) => c.url.includes("/api/sync/flags/f1/acknowledge"))).toBe(true),
    );
    expect(calls.find((c) => c.url.includes("/acknowledge"))?.body).toEqual({
      note: "جرّبها في التدريب",
    });
  });

  it("ORG-12: permission_denied لغير من يحسم", async () => {
    routes = { "/api/sync/flags": () => ({ can_review: false, items: [], as_of: "" }) };
    await renderWith(<OrgFlags />);
    expect(await screen.findByText(tx(T, "العمليات فوق الصلاحية للمالك"))).toBeTruthy();
  });

  it("المسار: «عمليات فوق الصلاحية» تُفتح داخلياً", () => {
    expect(nativeRoute("/org/flags")).toBe("/org/flags");
  });
});
