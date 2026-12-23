import { countPending, type createApiClient } from "@sting/app-core";
import {
  putLocalItem,
  refreshLocalBalances,
  refreshLocalItems,
  refreshLocalParties,
  type ServerBalances,
  type ServerItemsPage,
} from "@sting/sync-core";

import { getStorage } from "@/lib/storage";

/**
 * نسخة الكتالوج على الهاتف من الخادم (0005 §٢٨٠) — نظير `apps/web/src/lib/catalog-refresh.ts`:
 * الملصقات ونقطة البيع تقرآن المحلي وحده وPULL غير موصول. بلا شبكة يعيد `null` ويبقى المحلي.
 */
export async function refreshCatalog(
  api: ReturnType<typeof createApiClient>,
  force = false,
): Promise<number | null> {
  return refreshLocalItems(
    await getStorage(),
    async (offset) => {
      try {
        const { data, response } = await api.GET("/api/catalog/items", {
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
 * الصنف الذي حُفظ للتو إلى نسخة الهاتف من ردّ الحفظ (مراجعة 2026-11-19) — نظير الويب. فشل الكتابة
 * المحلية لا يُفشل الحفظ: التحديث الدوري يلحق به.
 */
export async function keepLocalItem(card: { readonly id: string }): Promise<void> {
  try {
    await putLocalItem(await getStorage(), card);
  } catch {
    /* يلحق به التحديث الدوري */
  }
}

/**
 * الأطراف وأرصدتها إلى نسخة الجهاز (مراجعة 2026-12-23 م٧) — نظير الويب — مرة كل عشر دقائق على الأكثر وبلا معلّق.
 */
export async function refreshParties(
  api: ReturnType<typeof createApiClient>,
): Promise<number | null> {
  const storage = await getStorage();
  return refreshLocalParties(
    storage,
    async (kind) => {
      try {
        const { data, response } = await api.GET("/api/parties/list", {
          params: { query: { kind } },
        });
        if (response.status === 403) return "denied";
        return response.ok && data ? data : null;
      } catch {
        return null;
      }
    },
    async () => (await countPending(storage)) === 0,
  );
}

/** أرصدة مخزون فرع الجهاز (docs/device-data-sync.md §٢.٤) — حين لا يُحفظ شيء أثناء الجلب. */
export async function refreshBalances(
  api: ReturnType<typeof createApiClient>,
): Promise<number | null> {
  return refreshLocalBalances(await getStorage(), async () => {
    try {
      // بلا `branch_id`: الخادم يأخذ فرع الجهاز المصادَق
      const { data, response } = await api.GET("/api/catalog/balances", { params: { query: {} } });
      const body = data as unknown as Partial<ServerBalances> | undefined;
      return response.ok && body?.as_of && body.balances
        ? { as_of: body.as_of, balances: body.balances }
        : null;
    } catch {
      return null;
    }
  });
}
