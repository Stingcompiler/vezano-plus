/**
 * أرصدة مخزون الفرع إلى نسخة الجهاز في الخلفية (docs/device-data-sync.md §٢.٤): كانت لا تُطابَق إلا بفتح
 * شاشة البيع، فلا يرى الجهاز ما باعه غيره وهو مفتوح عليها.
 */
import type { StoragePort } from "@sting/platform";

import { DIRTY_REFRESH_EVERY_MS, PARTIES_REFRESH_EVERY_MS } from "./parties-list";
import { BALANCE_MATCH_META, BALANCE_PREFIX } from "./pos-local";
import { STOCK_DIRTY_META } from "./remote-docs";

export const BALANCES_REFRESHED_META = "inventory.refreshed_at";

export interface ServerBalances {
  readonly as_of: string;
  readonly balances: readonly { readonly item_id: string; readonly qty_milli: string }[];
}

/**
 * الرصيد المحلي رقم جارٍ يحرّكه كل بيع محلي، فلا يُستبدل برقم الخادم إلا إن لم يُحفظ شيء منذ ما قبل
 * الطلب — ويُفحص ذلك داخل معاملة الكتابة. بيع حُفظ ورُفع أثناء الطلب لا يشمله الردّ وكان سيسقط من الرصيد.
 * يعيد عدد الأصناف المكتوبة أو `null` إن لم يُكتب شيء.
 */
export async function refreshLocalBalances(
  storage: StoragePort,
  fetchBalances: () => Promise<ServerBalances | null>,
  now: () => Date = () => new Date(),
): Promise<number | null> {
  const before = await storage.read(async (tx) => ({
    last: await tx.getMeta(BALANCES_REFRESHED_META),
    dirty: await tx.getMeta(STOCK_DIRTY_META),
    waiting:
      (await tx.listOperationsByState("local")).length +
      (await tx.listOperationsByState("pending")).length,
    seq: await tx.currentLocalSeq(),
  }));
  const every = before.dirty ? DIRTY_REFRESH_EVERY_MS : PARTIES_REFRESH_EVERY_MS;
  if (before.last && now().getTime() - Date.parse(before.last) < every) return null;
  if (before.waiting > 0) return null;
  const body = await fetchBalances();
  if (!body) return null;
  return storage.transaction(async (tx) => {
    // على `tx` مباشرةً — مساعد async هنا ينهي معاملة Dexie قبل أوانها
    if ((await tx.currentLocalSeq()) !== before.seq) return null;
    for (const b of body.balances) {
      await tx.putProjection({
        key: BALANCE_PREFIX + b.item_id,
        value: { item_id: b.item_id, qty_milli: b.qty_milli, as_of: body.as_of },
      });
    }
    await tx.putMeta(BALANCE_MATCH_META, body.as_of);
    await tx.putMeta(BALANCES_REFRESHED_META, now().toISOString());
    if (before.dirty && (await tx.getMeta(STOCK_DIRTY_META)) === before.dirty)
      await tx.deleteMeta(STOCK_DIRTY_META);
    return body.balances.length;
  });
}
