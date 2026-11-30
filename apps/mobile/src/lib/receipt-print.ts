import { formatMinorShort, formatQty } from "@sting/app-core";
import { type LocalReturn, type LocalSale, unitDisplay } from "@sting/sync-core";
import { tx } from "@sting/texts";
import * as Print from "expo-print";
import * as Sharing from "expo-sharing";

export interface ReceiptLine {
  readonly label: string;
  readonly value: string;
  readonly strong?: boolean;
}

/** سطور الإيصال من البيع المحفوظ — الكميات والمبالغ لاتينية؛ نظير `receiptLines` في الويب: النقد
 * بمستلَمه وباقيه، والتحويل بمرجعه بلا «غير مطابق»، ثم الكاشير والفرع (S-07، S-16؛ 0005 §٢٩٦). */
export function receiptLines(sale: LocalSale, who: { branchName?: string } = {}): ReceiptLine[] {
  const lines: ReceiptLine[] = sale.lines.map((l) => ({
    label: `${l.item_name} — ${formatQty(l.qty_milli, l.decimal_places as 0 | 1 | 2 | 3)
      .replace(/(\.\d*?)0+$/, "$1")
      .replace(/\.$/, "")} ${unitDisplay(l.unit_code)}`,
    value: formatMinorShort(l.line_total_minor),
  }));
  if (BigInt(sale.discount_minor) > 0n)
    lines.push({ label: "خصم", value: `−${formatMinorShort(sale.discount_minor)}` });
  lines.push({ label: "الإجمالي", value: formatMinorShort(sale.total_minor), strong: true });
  if (BigInt(sale.cash_minor) > 0n) {
    lines.push({ label: tx("POS-08", "نقداً"), value: formatMinorShort(sale.cash_minor) });
    if (sale.received_minor) {
      lines.push({ label: tx("POS-08", "المستلَم"), value: formatMinorShort(sale.received_minor) });
      lines.push({
        label: tx("POS-08", "الباقي"),
        value: formatMinorShort(sale.change_minor || "0"),
      });
    }
  }
  if (BigInt(sale.credit_minor) > 0n)
    lines.push({ label: `آجل — ${sale.party_name}`, value: formatMinorShort(sale.credit_minor) });
  if (BigInt(sale.bank_minor) > 0n) {
    lines.push({ label: tx("POS-08", "تحويل بنكي"), value: formatMinorShort(sale.bank_minor) });
    if (sale.bank_reference)
      lines.push({ label: tx("POS-08", "· المرجع"), value: sale.bank_reference });
  }
  if (sale.user_name) lines.push({ label: tx("POS-08", "الكاشير"), value: sale.user_name });
  if (who.branchName) lines.push({ label: tx("POS-08", "الفرع"), value: who.branchName });
  return lines;
}

const esc = (s: string) =>
  s.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));

/** إيصال HTML بخط النظام واتجاه RTL، وسم «نسخة» لكل طبعة بعد الأولى و«محفوظ على الجهاز» حتى التأكيد. */
export function receiptHtml(opts: {
  shop: string;
  sale: LocalSale;
  copy: boolean;
  localOnly: boolean;
  branchName?: string;
}): string {
  const rows = receiptLines(opts.sale, { branchName: opts.branchName ?? "" })
    .map(
      (l) =>
        `<tr><td${l.strong ? ' style="font-weight:700"' : ""}>${esc(l.label)}</td><td dir="ltr" style="text-align:left;font-family:monospace${l.strong ? ";font-weight:700" : ""}">${esc(l.value)}</td></tr>`,
    )
    .join("");
  return `<html dir="rtl" lang="ar"><body style="font-family:-apple-system,Roboto,sans-serif;padding:16px;max-width:380px">
<h2 style="text-align:center;margin:0">${esc(opts.shop || "—")}</h2>
<p style="text-align:center;margin:4px 0">${tx("POS-08", "فاتورة")} <span dir="ltr" style="font-family:monospace">${esc(opts.sale.invoice_number)}</span>${opts.copy ? ` — ${tx("POS-08", "نسخة")}` : ""}</p>
<table style="width:100%;border-collapse:collapse">${rows}</table>
${opts.localOnly ? `<p style="text-align:center;font-size:12px">${tx("POS-08", "محفوظ على الجهاز")}</p>` : ""}
</body></html>`;
}

/** سطور وثيقة المرتجع (S-16؛ 0005 §٢٩٦) — نظير `returnDocLines` في الويب. */
export function returnDocLines(ret: LocalReturn, who: { branchName?: string } = {}): ReceiptLine[] {
  const R = "POS-10";
  const lines: ReceiptLine[] = [
    { label: tx(R, "من الفاتورة"), value: ret.invoice_number },
    ...ret.lines.map((l) => ({
      label: `${l.item_name} — ${formatQty(l.qty_milli, l.decimal_places as 0 | 1 | 2 | 3)
        .replace(/(\.\d*?)0+$/, "$1")
        .replace(/\.$/, "")} ${unitDisplay(l.unit_code)}`,
      value: formatMinorShort(l.line_total_minor),
    })),
    {
      label: tx(R, "قيمة المرتجع بعد خصم الفاتورة"),
      value: formatMinorShort(ret.total_minor),
      strong: true,
    },
  ];
  if (BigInt(ret.cash_minor) > 0n)
    lines.push({ label: tx(R, "رُدّ نقداً"), value: formatMinorShort(ret.cash_minor) });
  if (BigInt(ret.credit_minor) > 0n)
    lines.push({
      // بلا عميل لا ذمّة: الجزء الآجل تحويل «لم يصل» يُخصم مما لم يُحصَّل (0005 §٢٩٩)
      label: !ret.party_id
        ? tx(R, "خُصم مما لم يُحصَّل")
        : ret.party_name
          ? `${tx(R, "خُصم من الذمّة —")} ${ret.party_name}`
          : tx(R, "خُصم من الذمّة"),
      value: formatMinorShort(ret.credit_minor),
    });
  if (BigInt(ret.bank_minor ?? "0") > 0n)
    lines.push({
      label: tx(R, "رُدّ تحويلاً بنكياً"),
      value: formatMinorShort(ret.bank_minor ?? "0"),
    });
  if (ret.user_name) lines.push({ label: tx(R, "الكاشير"), value: ret.user_name });
  if (who.branchName) lines.push({ label: tx(R, "الفرع"), value: who.branchName });
  return lines;
}

/** وثيقة المرتجع HTML بهيئة الإيصال نفسها: «مرتجع» برقمه، و«نسخة» لكل طبعة بعد الأولى. */
export function returnDocHtml(opts: {
  shop: string;
  ret: LocalReturn;
  branchName: string;
  copy: boolean;
  localOnly: boolean;
}): string {
  const rows = returnDocLines(opts.ret, { branchName: opts.branchName })
    .map(
      (l) =>
        `<tr><td${l.strong ? ' style="font-weight:700"' : ""}>${esc(l.label)}</td><td dir="ltr" style="text-align:left;font-family:monospace${l.strong ? ";font-weight:700" : ""}">${esc(l.value)}</td></tr>`,
    )
    .join("");
  return `<html dir="rtl" lang="ar"><body style="font-family:-apple-system,Roboto,sans-serif;padding:16px;max-width:380px">
<h2 style="text-align:center;margin:0">${esc(opts.shop || "—")}</h2>
<p style="text-align:center;margin:4px 0">${tx("POS-10", "مرتجع")} <span dir="ltr" style="font-family:monospace">${esc(opts.ret.return_number)}</span>${opts.copy ? ` — ${tx("POS-08", "نسخة")}` : ""}</p>
<table style="width:100%;border-collapse:collapse">${rows}</table>
${opts.localOnly ? `<p style="text-align:center;font-size:12px">${tx("POS-10", "محفوظ على الجهاز")}</p>` : ""}
</body></html>`;
}

/** يطبع عبر نظام الهاتف (AirPrint / خدمة الطباعة في أندرويد). يعيد false إن ألغى المستخدم أو فشل. */
export async function printReceipt(html: string): Promise<boolean> {
  try {
    await Print.printAsync({ html });
    return true;
  } catch {
    return false;
  }
}

/** مشاركة الإيصال ملف PDF (واتساب، بريد، حفظ). */
export async function shareReceipt(html: string): Promise<boolean> {
  try {
    const { uri } = await Print.printToFileAsync({ html });
    if (!(await Sharing.isAvailableAsync())) return false;
    await Sharing.shareAsync(uri, { mimeType: "application/pdf" });
    return true;
  } catch {
    return false;
  }
}
