import type { StoragePort } from "@sting/platform";

/**
 * تسجيل الجهاز في ملف المنشأة (meta `device.registration`): البادئة ورمز الفرع اللذان يدخلان رقم
 * الفاتورة المرئي `INV-<فرع>-<جهاز>-<سنة>-<تسلسل>` (§٨.٢). السرّ ليس هنا — مكانه المخزن الآمن.
 *
 * كانت التهيئة تحفظ المعرّف والسرّ وحدهما، فلا يكتب أحد هذا المفتاح، وكل هاتف يرقّم بالبادئة
 * الاحتياطية «X»: هاتفان في منشأة، أو هاتف أُعيدت تهيئته، ينتجان الرقم نفسه، والخادم يفرض تفرّد
 * الرقم فيحجر المكرَّر (مراجعة 2026-12-24 ج٢).
 */
export const DEVICE_META = "device.registration";

export interface StoredDevice {
  readonly deviceId?: string;
  readonly branchId?: string;
  readonly prefix?: string;
  readonly branchCode?: string;
}

/** ما يعيده `/api/devices/register` و`/renew` مما يلزم الترقيم. */
export interface RegisteredDevice {
  readonly device_id: string;
  readonly prefix?: string | undefined;
  readonly branch_id?: string | undefined;
  readonly branch_code?: string | undefined;
}

export async function readStoredDevice(storage: StoragePort): Promise<StoredDevice> {
  const raw = await storage.read((t) => t.getMeta(DEVICE_META));
  return raw ? (JSON.parse(raw) as StoredDevice) : {};
}

/** يحفظ ما أكّده الخادم ويُبقي ما لم يرد في الرد — قيمة فارغة لا تمحو بادئة محفوظة. */
export async function storeDeviceRegistration(
  storage: StoragePort,
  reg: RegisteredDevice,
): Promise<void> {
  await storage.transaction(async (t) => {
    const raw = await t.getMeta(DEVICE_META);
    const prev = raw ? (JSON.parse(raw) as StoredDevice) : {};
    // جهاز آخر (تسجيل جديد بعد إلغاء القديم): بادئة القديم ليست له
    const base = prev.deviceId && prev.deviceId !== reg.device_id ? {} : prev;
    const next: StoredDevice = {
      ...base,
      deviceId: reg.device_id,
      ...(reg.prefix ? { prefix: reg.prefix } : {}),
      ...(reg.branch_id ? { branchId: reg.branch_id } : {}),
      ...(reg.branch_code ? { branchCode: reg.branch_code } : {}),
    };
    await t.putMeta(DEVICE_META, JSON.stringify(next));
  });
}

/**
 * بادئة الترقيم. بادئة الخادم حرفان فريدان في المنشأة. إن غابت (هاتف جُهّز قبل هذا الإصلاح ولم
 * يتصل بعد) فالبيع لا يتوقف: بادئة احتياطية من معرّف الجهاز نفسه، خمسة أحرف تبدأ بـ«X»، فلا
 * تطابق بادئة خادم (حرفان) ولا بادئة هاتف آخر، وتتغيّر مع إعادة التسجيل لأن المعرّف يتغيّر.
 */
export function numberingPrefix(ctx: {
  readonly devicePrefix?: string | null | undefined;
  readonly deviceId?: string | null | undefined;
}): string {
  if (ctx.devicePrefix) return ctx.devicePrefix;
  const tail = (ctx.deviceId ?? "")
    .replace(/[^0-9a-z]/gi, "")
    .slice(0, 4)
    .toUpperCase();
  return `X${tail}`;
}
