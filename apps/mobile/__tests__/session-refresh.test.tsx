import { MemoryStorage } from "@sting/platform/memory";
import { act, render, screen } from "@testing-library/react-native";
import { Text } from "react-native";

import "@/lib/crypto";
import { setSecretsForTests } from "@/lib/secrets";
import { ANONYMOUS, SessionProvider, type SessionState, useSession } from "@/lib/session";
import { setStorageForTests } from "@/lib/storage";

/**
 * مراجعة 2026-12-24 (ج٦، ج٧): تجديد جلسة الجهاز لا يطرد الكاشير — طلب تدوير واحد مهما تعدّد
 * الطالبون، وانقطاع الشبكة أثناءه ليس خروجاً، وجلسة فُتحت بلا شبكة تستعيد رمزها عند عودة الاتصال.
 */
jest.mock("expo-router", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSegments: () => [],
  Redirect: () => null,
}));
jest.mock("expo-crypto", () => ({
  randomUUID: () => "00000000-0000-4000-8000-000000000001",
  getRandomValues: (a: Uint8Array) => a,
}));

const ACTIVE: SessionState = {
  ...ANONYMOUS,
  status: "active",
  tenantId: "t1",
  userId: "u1",
  setupDone: true,
  deviceId: "d1",
  tokens: { access: "old", refresh: "", sessionId: "s" },
};
const LOCKED: SessionState = { ...ANONYMOUS, status: "locked", setupDone: true, deviceId: "d1" };

let session: ReturnType<typeof useSession>;
function Probe() {
  session = useSession();
  const { state } = session;
  return (
    <Text>{`status:${state.status} token:${state.tokens?.access ?? "-"} expired:${String(state.expired)}`}</Text>
  );
}

const urlOf = (input: RequestInfo | URL) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
const authOf = (input: RequestInfo | URL, init?: RequestInit) =>
  (typeof input === "object" && "headers" in input
    ? input.headers.get("Authorization")
    : new Headers(init?.headers).get("Authorization")) ?? "";
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const REFRESHED = {
  access: "new",
  refresh_token: "tok-2",
  session_id: "s",
  user_id: "u1",
  tenant_id: "t1",
  device_id: "d1",
};

/** خادم: رمز الوصول «old» منتهٍ (401)، و«new» مقبول؛ التدوير بحسب `refresh`. */
function server(refresh: () => Promise<Response>) {
  const rotations: string[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.includes("/api/auth/device-refresh")) {
      rotations.push(url);
      return refresh();
    }
    return authOf(input, init) === "Bearer new" ? json(200, { ok: true }) : json(401, {});
  }) as typeof fetch;
  return { impl, rotations };
}

let mem: Map<string, string>;
beforeEach(() => {
  setStorageForTests(new MemoryStorage());
  mem = new Map([
    ["device.refresh_token", "tok-1"],
    ["device.id", "d1"],
    ["device.user_id", "u1"],
  ]);
  setSecretsForTests({
    get: (k) => Promise.resolve(mem.get(k) ?? null),
    set: (k, v) => Promise.resolve(void mem.set(k, v)),
    delete: (k) => Promise.resolve(void mem.delete(k)),
  });
});
afterAll(() => {
  setStorageForTests(null);
  setSecretsForTests(null);
});

const wrap = (initial: SessionState, fetchImpl: typeof fetch) =>
  render(
    <SessionProvider fetchImpl={fetchImpl} initial={initial}>
      <Probe />
    </SessionProvider>,
  );

describe("تجديد جلسة الجهاز (ج٦)", () => {
  it("طلبان يتلقيان 401 معاً يدوّران الرمز مرة واحدة وينجحان كلاهما", async () => {
    let release: (r: Response) => void = () => {};
    const { impl, rotations } = server(() => new Promise<Response>((r) => (release = r)));
    await wrap(ACTIVE, impl);
    let results: number[] = [];
    await act(async () => {
      const both = Promise.all([
        session.api.GET("/api/sync/status", {}),
        session.api.GET("/api/home", {}),
      ]);
      // الطلبان وصلا إلى التدوير قبل أن يردّ الخادم عليه
      await new Promise((r) => setTimeout(r, 20));
      release(json(200, REFRESHED));
      results = (await both).map((r) => r.response.status);
    });
    expect(rotations).toHaveLength(1);
    expect(results).toEqual([200, 200]);
    expect(mem.get("device.refresh_token")).toBe("tok-2");
    expect(await screen.findByText("status:active token:new expired:false")).toBeTruthy();
  });

  it("الشبكة تسقط أثناء التجديد: الطلب يفشل وحده والجلسة باقية برمزها المحفوظ", async () => {
    const { impl } = server(() => Promise.reject(new TypeError("Network request failed")));
    await wrap(ACTIVE, impl);
    let status = 0;
    await act(async () => {
      status = (await session.api.GET("/api/sync/status", {})).response.status;
    });
    expect(status).toBe(401);
    expect(mem.get("device.refresh_token")).toBe("tok-1");
    expect(await screen.findByText("status:active token:old expired:false")).toBeTruthy();
  });

  it("خادم متعثّر (500) أثناء التجديد ليس رفضاً: الجلسة باقية", async () => {
    const { impl } = server(() => Promise.resolve(json(500, {})));
    await wrap(ACTIVE, impl);
    await act(async () => {
      await session.api.GET("/api/sync/status", {});
    });
    expect(mem.get("device.refresh_token")).toBe("tok-1");
    expect(await screen.findByText("status:active token:old expired:false")).toBeTruthy();
  });

  it("رفض صريح (401) ينهي الجلسة ويمحو الرمز المرفوض", async () => {
    const { impl } = server(() => Promise.resolve(json(401, { detail: "token_invalid" })));
    await wrap(ACTIVE, impl);
    await act(async () => {
      await session.api.GET("/api/sync/status", {});
    });
    expect(mem.has("device.refresh_token")).toBe(false);
    expect(await screen.findByText("status:anonymous token:- expired:true")).toBeTruthy();
  });
});

describe("جلسة فُتحت بالرمز بلا شبكة (ج٧)", () => {
  it("تعمل محلياً بلا رمز وصول، ثم تستعيده عند عودة الاتصال دون إعادة تشغيل", async () => {
    let down = true;
    const { impl, rotations } = server(() =>
      down
        ? Promise.reject(new TypeError("Network request failed"))
        : Promise.resolve(json(200, REFRESHED)),
    );
    await wrap(LOCKED, impl);
    let unlocked = "";
    await act(async () => {
      unlocked = await session.unlock("u1");
    });
    expect(unlocked).toBe("offline");
    expect(await screen.findByText("status:active token:- expired:false")).toBeTruthy();
    // ما زال بلا شبكة: لا شيء يتغيّر
    let ok = true;
    await act(async () => {
      ok = await session.reconnect();
    });
    expect(ok).toBe(false);
    expect(screen.getByText("status:active token:- expired:false")).toBeTruthy();
    down = false;
    await act(async () => {
      ok = await session.reconnect();
    });
    expect(ok).toBe(true);
    expect(await screen.findByText("status:active token:new expired:false")).toBeTruthy();
    expect(mem.get("device.refresh_token")).toBe("tok-2");
    // بجلسة لها رمز: لا تدوير إضافي
    const before = rotations.length;
    await act(async () => {
      await session.reconnect();
    });
    expect(rotations).toHaveLength(before);
  });

  it("جهاز سُحب وهو بلا اتصال: عودة الاتصال تنهي الجلسة المحلية", async () => {
    let down = true;
    const { impl } = server(() =>
      down
        ? Promise.reject(new TypeError("Network request failed"))
        : Promise.resolve(json(401, { detail: "token_invalid" })),
    );
    await wrap(LOCKED, impl);
    await act(async () => {
      await session.unlock("u1");
    });
    down = false;
    await act(async () => {
      await session.reconnect();
    });
    expect(await screen.findByText("status:anonymous token:- expired:true")).toBeTruthy();
  });
});
