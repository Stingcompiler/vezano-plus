import {
  putLocalItem,
  refreshLocalBalances,
  refreshLocalItems,
  refreshLocalParties,
  type ServerBalances,
  type ServerItemsPage,
} from "@sting/sync-core";

import { api } from "@/lib/api";
import { getStorage } from "@/lib/storage";
import { countPending } from "@/lib/sync";

/**
 * نسخة الكتالوج على الجهاز من الخادم (0005 §٢٨٠): الملصقات ونقطة البيع تقرآن المحلي وحده، وPULL غير
 * موصول، فهذا يكتب الأصناف كما هي على الخادم (معها المعطَّلة). بلا شبكة أو مع رفض يعيد `null` ويبقى
 * المحلي. بلا `force` لا يجلب أكثر من مرة كل عشر دقائق.
 */
export function refreshCatalog(force = false): Promise<number | null> {
  return refreshLocalItems(
    getStorage(),
    async (offset) => {
      try {
        const { data, response } = await api().GET("/api/catalog/items", {
          params: { query: { include_inactive: true, offset } },
        });
        if (!response.ok || !data) return null;
        const d = data as unknown as Partial<ServerItemsPage>;
        return { items: d.items ?? [], total: d.total ?? 0 };
      } catch {
        return null;
      }
    },
    { force },
  );
}

/**
 * الصنف الذي حُفظ للتو إلى نسخة الجهاز من ردّ الحفظ (مراجعة 2026-11-19) — بلا جلب الكتالوج كله.
 * فشل الكتابة المحلية لا يُفشل الحفظ: التحديث الدوري يلحق به.
 */
export async function keepLocalItem(card: { readonly id: string }): Promise<void> {
  try {
    await putLocalItem(getStorage(), card);
  } catch {
    /* يلحق به التحديث الدوري */
  }
}

/**
 * الأطراف وأرصدتها إلى نسخة الجهاز (مراجعة 2026-12-23 م٧) — مرة كل عشر دقائق على الأكثر وبلا معلّق.
 */
export function refreshParties(): Promise<number | null> {
  const storage = getStorage();
  return refreshLocalParties(
    storage,
    async (kind) => {
      try {
        const { data, response } = await api().GET("/api/parties/list", {
          params: { query: { kind } },
        });
        if (response.status === 403) return "denied";
        return response.ok && data ? data : null;
      } catch {
        return null;
      }
    },
    async () => (await countPending()) === 0,
  );
}

/**
 * أرصدة مخزون فرع الجهاز (docs/device-data-sync.md §٢.٤) — حين لا يُحفظ شيء أثناء الجلب.
 *
 * `branchId` فرع جلسة الجهاز القائمة، ويُرسل صراحةً: قبل تجديدها (أو إن فشل) الجلسة جلسة حساب، والخادم
 * حينها يعيد أول فروع المستخدم — فكان رصيد فرع آخر يُكتب على هذا الجهاز. بلا جلسة جهاز لا جلب.
 */
export function refreshBalances(branchId: string | null | undefined): Promise<number | null> {
  if (!branchId) return Promise.resolve(null);
  return refreshLocalBalances(getStorage(), async () => {
    try {
      const { data, response } = await api().GET("/api/catalog/balances", {
        params: { query: { branch_id: branchId } },
      });
      const body = data as unknown as Partial<ServerBalances> | undefined;
      return response.ok && body?.as_of && body.balances
        ? { as_of: body.as_of, balances: body.balances }
        : null;
    } catch {
      return null;
    }
  });
}
