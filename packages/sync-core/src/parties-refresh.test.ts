import { MemoryStorage } from "@sting/platform/memory";
import { describe, expect, it } from "vitest";

import {
  type PartyKind,
  readPartiesMatchedAt,
  refreshLocalParties,
  type ServerParty,
  storeParties,
} from "./parties-list";
import { readLocalParties } from "./parties-local";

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
const T1 = "2026-12-23T10:00:00Z";
const T2 = "2026-12-23T12:00:00Z";
const at = (iso: string) => () => new Date(iso);
const yes = () => Promise.resolve(true);
const balances = async (s: MemoryStorage) =>
  Object.fromEntries((await readLocalParties(s)).map((p) => [p.id, p.balance_minor]));

async function seeded(): Promise<MemoryStorage> {
  const s = new MemoryStorage();
  await storeParties(s, [party("a", "100", T1)], T1);
  return s;
}
const lists = (rows: ServerParty[]) => (kind: PartyKind) =>
  Promise.resolve({ rows: kind === "customers" ? rows : [], as_of: T2 });

describe("تحديث الأطراف في الخلفية (م٧)", () => {
  it("يكتب الرصيد الجديد والعميل الجديد، ثم يسكت عشر دقائق", async () => {
    const s = await seeded();
    const fetch = lists([party("a", "250", T2), party("b", "70", T2)]);
    expect(await refreshLocalParties(s, fetch, yes, at(T2))).toBe(2);
    expect(await balances(s)).toEqual({ a: "250", b: "70" });
    expect(await readPartiesMatchedAt(s)).toBe(T2);
    expect(await refreshLocalParties(s, fetch, yes, at("2026-12-23T12:09:00Z"))).toBeNull();
    expect(await refreshLocalParties(s, fetch, yes, at("2026-12-23T12:11:00Z"))).toBe(2);
  });

  it("بيع حُفظ أثناء الجلب: لا يُكتب شيء، والدورة التالية تعيد", async () => {
    const s = await seeded();
    const answers = [true, false];
    const idle = () => Promise.resolve(answers.shift() ?? true);
    const fetch = lists([party("a", "250", T2)]);
    expect(await refreshLocalParties(s, fetch, idle, at(T2))).toBeNull();
    expect(await balances(s)).toEqual({ a: "100" });
    expect(await refreshLocalParties(s, fetch, idle, at(T2))).toBe(1);
  });

  it("من لا يرى المال: الأسماء تُحدَّث والرصيد المحفوظ يبقى", async () => {
    const s = await seeded();
    const fetch = (kind: PartyKind) =>
      Promise.resolve(
        kind === "customers"
          ? ("denied" as const)
          : { rows: [{ ...party("a", "", ""), name: "اسم جديد" }], as_of: T2 },
      );
    expect(await refreshLocalParties(s, fetch, yes, at(T2))).toBe(1);
    const [a] = await readLocalParties(s);
    expect([a?.name, a?.balance_minor, a?.balance_as_of]).toEqual(["اسم جديد", "100", T1]);
  });

  it("بلا شبكة: لا كتابة ولا ختم وقت", async () => {
    const s = await seeded();
    expect(await refreshLocalParties(s, () => Promise.resolve(null), yes, at(T2))).toBeNull();
    expect(await refreshLocalParties(s, lists([party("a", "1", T2)]), yes, at(T2))).toBe(1);
  });
});
