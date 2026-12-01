import { describe, expect, it } from "vitest";

import { orderQty, purchaseOrderShareText, whatsappShareUrl } from "./purchase-order";

describe("أمر الشراء للمورد (0005 §٣٠٢)", () => {
  const order = {
    number: "122",
    supplier_name: "مطاحن سيقا",
    note: "التوريد صباحاً",
    lines: [
      { item_name: "دقيق", unit_name: "كيس", qty_milli: "40000" },
      { item_name: "سمسم", unit_name: "كغ", qty_milli: "2500" },
    ],
  };

  it("نصّ المشاركة بالأصناف والكميات بلا أسعار", () => {
    expect(purchaseOrderShareText(order, "سوبرماركت الواحة")).toBe(
      [
        "أمر شراء 122 — سوبرماركت الواحة",
        "المورد: مطاحن سيقا",
        "- دقيق: 40 كيس",
        "- سمسم: 2.500 كغ",
        "ملاحظة: التوريد صباحاً",
      ].join("\n"),
    );
    expect(purchaseOrderShareText({ ...order, note: "" }, "")).not.toContain("ملاحظة");
  });

  it("الكمية الصحيحة بلا كسور، ورابط واتساب مرمَّز", () => {
    expect(orderQty("10000")).toBe("10");
    expect(whatsappShareUrl("أ b")).toBe("https://wa.me/?text=%D8%A3%20b");
  });
});
