import { formatQty } from "./format";

/**
 * أمر الشراء كما يصل إلى المورد (I-16، 0005 §٣٠٢): يُطبع أو يُشارَك عبر واتساب من الجهاز، و«مُرسل»
 * يُكتب بعدها وحدها (د-٦). الأصناف والكميات بوحدة الشراء — بلا السعر التقديري، فهو تقدير داخلي من آخر
 * شراء لا عرض على المورد. مصدر واحد للويب والجوال.
 */
export interface PurchaseOrderDoc {
  readonly number: string;
  readonly supplier_name: string;
  readonly note: string;
  readonly lines: readonly {
    readonly item_name: string;
    readonly unit_name: string;
    readonly qty_milli: string;
  }[];
}

/** «10» أو «2.500» — الكمية بوحدة الشراء؛ الكسور تُعرض حين تقع. */
export function orderQty(milli: string): string {
  return formatQty(milli, BigInt(milli || "0") % 1000n === 0n ? 0 : 3);
}

/** نصّ الأمر لمحادثة واتساب: الرأس، والمورد، وسطر لكل صنف، والملاحظة إن كُتبت. */
export function purchaseOrderShareText(order: PurchaseOrderDoc, shop: string): string {
  const head = `أمر شراء ${order.number}${shop ? ` — ${shop}` : ""}`;
  return [
    head,
    `المورد: ${order.supplier_name}`,
    ...order.lines.map((l) => `- ${l.item_name}: ${orderQty(l.qty_milli)} ${l.unit_name}`),
    ...(order.note ? [`ملاحظة: ${order.note}`] : []),
  ].join("\n");
}

/** رابط مشاركة النصّ عبر واتساب — المستخدم يختار محادثة المورد بنفسه. */
export function whatsappShareUrl(text: string): string {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}
