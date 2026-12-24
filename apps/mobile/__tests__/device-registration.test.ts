import { MemoryStorage } from "@sting/platform/memory";
import { formatInvoiceNumber } from "@sting/sync-core";

import {
  numberingPrefix,
  readStoredDevice,
  storeDeviceRegistration,
} from "@/lib/device-registration";

/** مراجعة 2026-12-24 ج٢: كل هاتف كان يرقّم بالبادئة «X» لأن التهيئة لا تحفظ بادئة الخادم. */
describe("تسجيل الجهاز وبادئة الترقيم", () => {
  it("يحفظ بادئة الخادم ورمز الفرع، ورد بلا بادئة لا يمحو المحفوظة", async () => {
    const storage = new MemoryStorage();
    await storeDeviceRegistration(storage, {
      device_id: "d1",
      prefix: "A2",
      branch_id: "b1",
      branch_code: "KRT",
    });
    await storeDeviceRegistration(storage, { device_id: "d1" });
    expect(await readStoredDevice(storage)).toEqual({
      deviceId: "d1",
      prefix: "A2",
      branchId: "b1",
      branchCode: "KRT",
    });
  });

  it("تسجيل جهاز جديد لا يرث بادئة الجهاز السابق", async () => {
    const storage = new MemoryStorage();
    await storeDeviceRegistration(storage, { device_id: "d1", prefix: "A2", branch_code: "KRT" });
    await storeDeviceRegistration(storage, { device_id: "d2" });
    expect(await readStoredDevice(storage)).toEqual({ deviceId: "d2" });
  });

  it("بلا بادئة خادم: هاتفان لا يتطابقان، والبادئة صالحة لرقم الفاتورة ولا تشبه بادئة خادم", () => {
    const a = numberingPrefix({ deviceId: "3f9c2a10-0000-4000-8000-000000000001" });
    const b = numberingPrefix({ deviceId: "b71e44d2-0000-4000-8000-000000000002" });
    expect([a, b]).toEqual(["X3F9C", "XB71E"]);
    // بادئة الخادم حرفان — الاحتياطية خمسة فلا تصادم بينهما
    expect(numberingPrefix({ devicePrefix: "A2", deviceId: "3f9c2a10" })).toBe("A2");
    for (const p of [a, b, numberingPrefix({})]) {
      expect(() =>
        formatInvoiceNumber({ branchCode: "KRT", devicePrefix: p, yearTwoDigits: "26" }, 1),
      ).not.toThrow();
    }
  });
});
