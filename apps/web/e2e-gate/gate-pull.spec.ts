import { expect, type Page, test } from "@playwright/test";

import {
  addSugar,
  cutNetwork,
  type Device,
  newDevice,
  openInvoice,
  openShift,
  pickCustomer,
  resetScenario,
  saveCredit,
  syncNow,
} from "./fixtures";

/**
 * م٧ (docs/device-data-sync.md): ما يبيعه جهاز يصل الآخر من خادم حقيقي — مستنداً يُقرأ بلا اتصال، ورصيداً
 * ومخزوناً من الخادم بلا عدّ مرتين.
 */

/** صفوف القاعدة المحلية بالبادئة، وقيم مفاتيح الـmeta. */
async function local(page: Page, prefix: string, metaKeys: readonly string[] = []) {
  return page.evaluate(
    async ({ prefix, metaKeys }) => {
      const req = indexedDB.open("sting-bootstrap");
      const db = await new Promise<IDBDatabase>((res, rej) => {
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(new Error(String(req.error)));
      });
      const all = <T>(store: string) =>
        new Promise<T[]>((res) => {
          const r = db.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => res(r.result as T[]);
        });
      const rows = await all<{ key: string; value: Record<string, unknown> }>("projections");
      const meta = await all<{ key: string; value: string }>("meta");
      db.close();
      return {
        rows: rows.filter((r) => r.key.startsWith(prefix)),
        meta: Object.fromEntries(
          meta.filter((m) => metaKeys.includes(m.key)).map((m) => [m.key, m.value]),
        ),
      };
    },
    { prefix, metaKeys },
  );
}

/** دورة خلفية الآن: تُمسح مواعيد السحب والجلب السابقة فقط (دقيقة ودقيقتان)، ثم حدث عودة الاتصال. */
async function backgroundTick(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const req = indexedDB.open("sting-bootstrap");
    const db = await new Promise<IDBDatabase>((res) => {
      req.onsuccess = () => res(req.result);
    });
    await new Promise<void>((res) => {
      const tx = db.transaction("meta", "readwrite");
      const meta = tx.objectStore("meta");
      meta.delete("parties.refreshed_at");
      meta.delete("inventory.refreshed_at");
      const state = meta.get("pull.state");
      state.onsuccess = () => {
        const row = state.result as { key: string; value: string } | undefined;
        if (row)
          meta.put({
            ...row,
            value: JSON.stringify({ ...(JSON.parse(row.value) as object), pulledAt: "" }),
          });
      };
      tx.oncomplete = () => res();
    });
    db.close();
    window.dispatchEvent(new Event("online"));
  });
}

const balances = async (page: Page, customerId: string) => {
  const parties = await local(page, `entity:parties.Party:${customerId}`);
  const stock = await local(page, "entity:inventory.Balance:");
  return {
    debt: parties.rows[0]?.value["balance_minor"],
    stock: stock.rows.map((r) => r.value["qty_milli"]).filter((q) => q !== "0"),
  };
};

const remoteSales = async (d: Device) =>
  (await local(d.page, "remote:sales.Sale:")).rows.map((r) => r.value);

test("م٧ — بيع آجل من كل جهاز: يصل الآخر مستنداً مرة واحدة، والرصيد 160 والمخزون 8.4 على الجهازين", async ({
  browser,
  request,
}) => {
  const s = await resetScenario(request);
  const customer = s.initial_state.customer.id;
  const a = await newDevice(browser, "A");
  const b = await newDevice(browser, "B");
  for (const d of [a, b]) await openShift(d.page);

  await addSugar(a.page, "1");
  await pickCustomer(a.page);
  await saveCredit(a.page);
  await syncNow(a.page);

  await expect(async () => {
    await backgroundTick(b.page);
    expect(await remoteSales(b)).toHaveLength(1);
    expect(await balances(b.page, customer)).toEqual({ debt: "10000", stock: ["9000"] });
  }).toPass({ timeout: 60_000, intervals: [2000] });
  const [sale] = await remoteSales(b);
  expect(sale).toMatchObject({
    party_id: customer,
    total_minor: "10000",
    credit_minor: "10000",
    lines: [{ item_name: "سكر", qty_milli: "1000", line_total_minor: "10000" }],
  });

  await addSugar(b.page, "0.6");
  await pickCustomer(b.page);
  await saveCredit(b.page);
  await syncNow(b.page);

  // كل جهاز سحب بيع الآخر، ولم يسحب بيعه هو؛ والرقمان واحد عليهما
  for (const d of [a, b])
    await expect(async () => {
      await backgroundTick(d.page);
      expect(await remoteSales(d)).toHaveLength(1);
      expect(await balances(d.page, customer)).toEqual({ debt: "16000", stock: ["8400"] });
    }, d.name).toPass({ timeout: 60_000, intervals: [2000] });

  // فاتورة الجهاز الآخر تُفتح على جهاز المالك بلا اتصال
  await cutNetwork(b);
  await openInvoice(b.page, String(sale!["invoice_number"]));
  await expect(b.page.locator('[data-screen="POS-09"]')).toContainText("100.00");

  await a.context.close();
  await b.context.close();
});
