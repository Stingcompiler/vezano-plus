import {
  type LocalSale,
  readRemoteSales,
  readReversals,
  readSales,
  seesOtherDevices,
} from "@sting/sync-core";

import { readShiftContext } from "@/lib/pos";
import { getStorage } from "@/lib/storage";

export type RowSync = "local" | "pending" | "synced" | "reversed";
export type Range = "today" | "week" | "custom";

/** صف فاتورة: محلي (بحالة عمليته) أو خادمي — نظير `Row` في `invoices-client.tsx`. */
export interface InvoiceRow {
  readonly id: string;
  readonly number: string;
  readonly occurredAt: string;
  readonly partyName: string;
  readonly totalMinor: string;
  /** جزء التحويل (S-07؛ 0005 §٢٩٦) — فاتورة «بنكك» تُرى تحويلاً لا «نقدي» بلا أثر. */
  readonly bankMinor: string;
  readonly sync: RowSync;
  readonly dateSuspect: boolean;
  readonly source: "local" | "server";
}

export interface ServerSale {
  readonly id: string;
  readonly invoice_number: string;
  readonly party_name: string;
  readonly total_minor: string;
  readonly bank_minor?: string;
  readonly occurred_at: string;
  readonly date_suspect: boolean;
  readonly sync_state: "synced" | "reversed";
}

const dayOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** جودة التاريخ محلياً (ACC-77): ساعة الجهاز في يوم غير يوم أعمال الوردية. */
export function localDateSuspect(s: LocalSale): boolean {
  const d = new Date(s.occurred_at);
  const bd = new Date(`${s.business_date}T00:00:00`);
  return Math.abs(dayOf(d) - dayOf(bd)) > 86_400_000;
}

const saleRow = (s: LocalSale, sync: RowSync, source: InvoiceRow["source"]): InvoiceRow => ({
  id: s.id,
  number: s.invoice_number,
  occurredAt: s.occurred_at,
  partyName: s.party_name,
  totalMinor: s.total_minor,
  bankMinor: s.bank_minor,
  sync,
  dateSuspect: localDateSuspect(s),
  source,
});

export async function localInvoiceRows(): Promise<InvoiceRow[]> {
  const storage = await getStorage();
  const sales = await readSales(storage);
  const reversals = await readReversals(storage);
  const out: InvoiceRow[] = [];
  for (const s of sales) {
    const op = await storage.read((t) => t.getOperation(s.operation_id));
    const st = op?.state ?? "local";
    const confirmed = reversals.has(s.id) ? "reversed" : "synced";
    out.push(
      saleRow(s, st === "synced" ? confirmed : st === "pending" ? "pending" : "local", "local"),
    );
  }
  return out;
}

/** ما سحبه الجهاز من فواتير الأجهزة الأخرى في فرعه، لمن يراها على الخادم (docs/device-data-sync.md). */
export async function pulledInvoiceRows(): Promise<InvoiceRow[]> {
  const storage = await getStorage();
  if (
    !seesOtherDevices((await readShiftContext(storage, { deviceId: null, userId: null }))?.roleCode)
  )
    return [];
  return (await readRemoteSales(storage)).map((r) =>
    saleRow(r.sale, r.reversal ? "reversed" : "synced", "server"),
  );
}

export const serverInvoiceRow = (s: ServerSale): InvoiceRow => ({
  id: s.id,
  number: s.invoice_number,
  occurredAt: s.occurred_at,
  partyName: s.party_name,
  totalMinor: s.total_minor,
  bankMinor: s.bank_minor ?? "0",
  sync: s.sync_state,
  dateSuspect: s.date_suspect,
  source: "server",
});

/** «اليوم» / «أمس» / تاريخ رقمي لاتيني مختصر (الكلمة عربية والرقم mono في موضع العرض). */
export function dayLabel(iso: string, now = new Date()): { word: string | null; n: string } {
  const d = new Date(iso);
  const diff = Math.round((dayOf(now) - dayOf(d)) / 86_400_000);
  if (diff === 0) return { word: "اليوم", n: "" };
  if (diff === 1) return { word: "أمس", n: "" };
  return {
    word: null,
    n: `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`,
  };
}

/** يوم محلي `YYYY-MM-DD` لوقت ISO — للمدى المخصّص على فواتير الجهاز. */
export function localDay(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** مدى مخصّص صالح: يومان بصيغة `YYYY-MM-DD` والبداية لا تتأخر عن النهاية. */
export function customRangeOk(from: string, to: string): boolean {
  return DAY.test(from) && DAY.test(to) && from <= to;
}

/** بحث الشاشة (S-15): جزء من رقم الفاتورة أو اسم العميل، بلا تمييز حالة الحروف. */
export function matchesQuery(r: { number: string; partyName: string }, q: string): boolean {
  const n = q.trim().toLowerCase();
  if (!n) return true;
  return r.number.toLowerCase().includes(n) || r.partyName.toLowerCase().includes(n);
}
