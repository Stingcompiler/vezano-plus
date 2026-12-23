import { describe, expect, it } from "vitest";

import { clientErrorReport, maskPath } from "./client-error";

describe("بلاغ عطل الواجهة (م٢٢)", () => {
  it("المسار بلا معرّفات ولا رموز ولا معاملات", () => {
    expect(maskPath("/portal/almadina/k9XyZ81?t=secret#a")).toBe("/portal/almadina/:id");
    expect(maskPath("/parties/01990000-0000-7000-8000-00000000000a/statement")).toBe(
      "/parties/:id/statement",
    );
  });

  it("ما يُرسل محدود الطول، وغير Error يُقبل", () => {
    const where = { app: "web", version: "v", path: "/pos" } as const;
    const r = clientErrorReport(new TypeError("x".repeat(999)), where);
    expect(r.message.length).toBe(300);
    expect(r.stack.length).toBeLessThanOrEqual(2000);
    expect(clientErrorReport("سقط", where).message).toBe("Error: سقط");
  });
});
