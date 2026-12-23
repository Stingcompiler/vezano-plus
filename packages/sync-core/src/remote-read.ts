/**
 * قراءة المسحوب للشاشات (docs/device-data-sync.md §٢.٦): فواتير الأجهزة الأخرى للعرض، والملغى منها.
 * ما على الجهاز نفسه يغلب نسخته المسحوبة، فلا تظهر فاتورة مرتين.
 */
import type { StoragePort } from "@sting/platform";

import { PARTY_PREFIX } from "./parties-local";
import { REMOTE_REVERSAL_PREFIX, REMOTE_SALE_PREFIX } from "./remote-docs";
import { type LocalSale, SALE_PREFIX } from "./sale-local";

export interface SaleReversal {
  readonly reason: string;
  readonly decided_by_name: string;
  readonly occurred_at: string;
  readonly kept_sale_id: string;
}

export interface RemoteSale {
  readonly sale: LocalSale;
  readonly reversal: SaleReversal | null;
}

/** نطاق الخادم نفسه (`sales/views._scope`): المالك ومدير الفرع يريان فواتير الأجهزة الأخرى، وغيرهما لا. */
export function seesOtherDevices(roleCode: string | undefined): boolean {
  return roleCode === "owner" || roleCode === "manager";
}

function reversalOf(value: Record<string, unknown>): SaleReversal {
  const str = (k: string) => (typeof value[k] === "string" ? value[k] : "");
  return {
    reason: str("reason"),
    decided_by_name: str("decided_by_name"),
    occurred_at: str("occurred_at"),
    kept_sale_id: str("kept_sale_id"),
  };
}

/** المستندات العكسية المعروفة على الجهاز بمعرّف الفاتورة — تشمل فواتير هذا الجهاز. */
export async function readReversals(
  storage: StoragePort,
): Promise<ReadonlyMap<string, SaleReversal>> {
  const rows = await storage.read((tx) => tx.listProjections(REMOTE_REVERSAL_PREFIX));
  return new Map(
    rows.map((r) => [r.key.slice(REMOTE_REVERSAL_PREFIX.length), reversalOf(r.value)] as const),
  );
}

export async function readReversal(
  storage: StoragePort,
  saleId: string,
): Promise<SaleReversal | null> {
  const row = await storage.read((tx) => tx.getProjection(REMOTE_REVERSAL_PREFIX + saleId));
  return row ? reversalOf(row.value) : null;
}

export async function readRemoteSales(storage: StoragePort): Promise<RemoteSale[]> {
  const [docs, own, parties] = await storage.read(async (tx) => [
    await tx.listProjections(REMOTE_SALE_PREFIX),
    await tx.listProjections(SALE_PREFIX),
    await tx.listProjections(PARTY_PREFIX),
  ]);
  const reversals = await readReversals(storage);
  const mine = new Set(own.map((r) => r.key.slice(SALE_PREFIX.length)));
  const names = new Map(
    parties.map((r) => {
      const v = (r.value["payload"] ?? r.value) as { name?: string };
      return [r.key.slice(PARTY_PREFIX.length), v.name ?? ""] as const;
    }),
  );
  return docs
    .map((r) => r.value as unknown as LocalSale)
    .filter((s) => !mine.has(s.id))
    .map((s) => ({
      sale: { ...s, party_name: names.get(s.party_id) ?? "" },
      reversal: reversals.get(s.id) ?? null,
    }));
}

export async function readRemoteSale(
  storage: StoragePort,
  saleId: string,
): Promise<RemoteSale | null> {
  return (await readRemoteSales(storage)).find((r) => r.sale.id === saleId) ?? null;
}
