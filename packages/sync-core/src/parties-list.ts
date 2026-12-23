/**
 * قوائم الأطراف (PTY-01/02؛ §٧.٦، ACC-02): الأسماء من الإسقاط المحلي فوراً، والأرصدة من آخر مطابقة
 * خادمية مركَّبةً مع ما لم يُغطَّ من هذا الجهاز («خادمي X + معلّق على جهازك Y = Z»). الخادمي يُخزَّن
 * إسقاطاً بوقت تغطيته ليبقى صادقاً بلا اتصال.
 */
import type { StoragePort } from "@sting/platform";

import { type LocalParty, PARTY_PREFIX } from "./parties-local";
import { type LocalReceipt, RECEIPT_PREFIX } from "./receipt-local";
import { PARTIES_DIRTY_META } from "./remote-docs";
import { type LocalReturn, RETURN_PREFIX } from "./return-local";
import { type LocalSale, SALE_PREFIX } from "./sale-local";

export const PARTIES_MATCH_META = "parties.matched_at";

/** صف كما يعيده `GET /api/parties/list` — يُكتب إسقاطاً كما هو. */
export type ServerParty = Omit<LocalParty, "operation_id"> & {
  readonly aliases?: readonly string[] | undefined;
  readonly balance_as_of?: string | undefined;
  readonly last_movement_at?: string | undefined;
  readonly supplier_owed_minor?: string | undefined;
  readonly market_linked?: boolean | undefined;
};

/** يخزّن صفوف الخادم إسقاطات (بوقت تغطيتها) ووقت المطابقة — الأسماء والأرصدة معاً. */
export async function storeParties(
  storage: StoragePort,
  rows: readonly ServerParty[],
  asOf: string,
): Promise<void> {
  await storage.transaction(async (tx) => {
    for (const r of rows) {
      const { id, ...rest } = r;
      const existing = await tx.getProjection(PARTY_PREFIX + id);
      const prev = existing?.value ?? {};
      await tx.putProjection({ key: PARTY_PREFIX + id, value: { ...prev, ...rest, id } });
    }
    await tx.putMeta(PARTIES_MATCH_META, asOf);
  });
}

export async function readPartiesMatchedAt(storage: StoragePort): Promise<string | null> {
  return (await storage.read((tx) => tx.getMeta(PARTIES_MATCH_META))) ?? null;
}

/** المعلّق على هذا الجهاز لكل طرف: آجل البيع بعد وقت تغطية رصيده الخادمي أو غير المؤكَّد (ACC-02). */
export async function readPendingCreditByParty(
  storage: StoragePort,
): Promise<Map<string, { readonly pendingMinor: bigint; readonly count: number }>> {
  return storage.read(async (tx) => {
    const out = new Map<string, { pendingMinor: bigint; count: number }>();
    const sales = (await tx.listProjections(SALE_PREFIX))
      .map((r) => r.value as unknown as LocalSale)
      .filter((s) => s.party_id && BigInt(s.credit_minor) > 0n);
    const asOfByParty = new Map<string, string>();
    for (const s of sales) {
      if (asOfByParty.has(s.party_id)) continue;
      const row = await tx.getProjection(PARTY_PREFIX + s.party_id);
      asOfByParty.set(
        s.party_id,
        (row?.value as { balance_as_of?: string } | undefined)?.balance_as_of ?? "",
      );
    }
    for (const s of sales) {
      const op = await tx.getOperation(s.operation_id);
      const asOf = asOfByParty.get(s.party_id) ?? "";
      const covered = op?.state === "synced" && (!asOf || s.occurred_at <= asOf);
      if (covered) continue;
      const cur = out.get(s.party_id) ?? { pendingMinor: 0n, count: 0 };
      out.set(s.party_id, {
        pendingMinor: cur.pendingMinor + BigInt(s.credit_minor),
        count: cur.count + 1,
      });
    }
    // السندات النقدية المحلية غير المغطّاة تخفّض (سداد) أو ترفع (ردّ) المعلّق — ACC-03
    const receipts = (await tx.listProjections(RECEIPT_PREFIX))
      .map((r) => r.value as unknown as LocalReceipt)
      // سند الصرف لمورد لا يمسّ ذمّة العميل (0005 §٢٨٤)
      .filter((r) => r.method === "cash" && r.kind !== "payment");
    for (const r of receipts) {
      let asOf = asOfByParty.get(r.party_id);
      if (asOf === undefined) {
        const row = await tx.getProjection(PARTY_PREFIX + r.party_id);
        asOf = (row?.value as { balance_as_of?: string } | undefined)?.balance_as_of ?? "";
        asOfByParty.set(r.party_id, asOf);
      }
      const op = await tx.getOperation(r.operation_id);
      const covered = op?.state === "synced" && (!asOf || r.occurred_at <= asOf);
      if (covered) continue;
      const cur = out.get(r.party_id) ?? { pendingMinor: 0n, count: 0 };
      const effect = r.kind === "receipt" ? -BigInt(r.amount_minor) : BigInt(r.amount_minor);
      out.set(r.party_id, { pendingMinor: cur.pendingMinor + effect, count: cur.count + 1 });
    }
    // المرتجع خصماً من الذمّة غير المغطّى يخفّض المعلّق (الآجل يُردّ أولاً — 0005 §٢٩٠)
    const returns = (await tx.listProjections(RETURN_PREFIX))
      .map((r) => r.value as unknown as LocalReturn)
      .filter((r) => r.party_id && BigInt(r.credit_minor || "0") > 0n);
    for (const r of returns) {
      let asOf = asOfByParty.get(r.party_id);
      if (asOf === undefined) {
        const row = await tx.getProjection(PARTY_PREFIX + r.party_id);
        asOf = (row?.value as { balance_as_of?: string } | undefined)?.balance_as_of ?? "";
        asOfByParty.set(r.party_id, asOf);
      }
      const op = await tx.getOperation(r.operation_id);
      const covered = op?.state === "synced" && (!asOf || r.occurred_at <= asOf);
      if (covered) continue;
      const cur = out.get(r.party_id) ?? { pendingMinor: 0n, count: 0 };
      out.set(r.party_id, {
        pendingMinor: cur.pendingMinor - BigInt(r.credit_minor),
        count: cur.count + 1,
      });
    }
    return out;
  });
}

export const PARTIES_REFRESHED_META = "parties.refreshed_at";
/** تحديث الأطراف في الخلفية مرة كل عشر دقائق على الأكثر، كالكتالوج. */
export const PARTIES_REFRESH_EVERY_MS = 10 * 60 * 1000;
/** وبعد أن يقول السحب إن رقم الخادم تغيّر (`*.dirty`): دقيقتان. */
export const DIRTY_REFRESH_EVERY_MS = 2 * 60 * 1000;

export type PartyKind = "customers" | "suppliers";
export interface ServerPartyList {
  readonly rows: readonly ServerParty[];
  readonly as_of: string;
}

/**
 * الأطراف وأرصدتها إلى نسخة الجهاز في الخلفية (مراجعة 2026-12-23 م٧): كانت لا تُحدَّث إلا بفتح قائمة
 * العملاء نفسها، فجهاز يبيع بالآجل يرى رصيداً من يوم تجهيزه. القائمة نفسها والكتابة نفسها — «خادمي بوقت
 * تغطيته + معلّق هذا الجهاز» — فلا يُجمع بيع مرتين.
 *
 * `idle`: لا معلّق على الجهاز، ويُسأل قبل الجلب وبعده. بيع حُفظ أثناء الجلب وقته قبل `as_of` ولا يشمله
 * رصيد الخادم، فتُترك هذه الدورة لما بعدها. يعيد عدد الأطراف المكتوبة أو `null` إن لم يُكتب شيء.
 */
export async function refreshLocalParties(
  storage: StoragePort,
  fetchList: (kind: PartyKind) => Promise<ServerPartyList | "denied" | null>,
  idle: () => Promise<boolean>,
  now: () => Date = () => new Date(),
): Promise<number | null> {
  const [last, dirty] = await storage.read(async (tx) => [
    await tx.getMeta(PARTIES_REFRESHED_META),
    await tx.getMeta(PARTIES_DIRTY_META),
  ]);
  const every = dirty ? DIRTY_REFRESH_EVERY_MS : PARTIES_REFRESH_EVERY_MS;
  if (last && now().getTime() - Date.parse(last) < every) return null;
  if (!(await idle())) return null;
  const customers = await fetchList("customers");
  const suppliers = customers && (await fetchList("suppliers"));
  if (!customers || !suppliers || !(await idle())) return null;
  let written = 0;
  // العميل المورد في القائمتين بالرصيد نفسه؛ العملاء آخراً ليبقى وقت المطابقة وقتهم
  for (const list of [suppliers, customers]) {
    if (list === "denied") continue;
    // من لا يرى المال تصله الأسماء بأرصدة فارغة: لا تمحو ما نزل مع تجهيز الجهاز
    const rows = list.rows.map((r) => {
      if (r.balance_minor !== "") return r;
      const { balance_minor, balance_as_of, supplier_owed_minor, ...names } = r;
      void [balance_minor, balance_as_of, supplier_owed_minor];
      return names as ServerParty;
    });
    await storeParties(storage, rows, list.as_of);
    written += rows.length;
  }
  await storage.transaction(async (tx) => {
    await tx.putMeta(PARTIES_REFRESHED_META, now().toISOString());
    // تغيّر سُحب أثناء الجلب له علامته، ويبقى لدورة تالية
    if (dirty && (await tx.getMeta(PARTIES_DIRTY_META)) === dirty)
      await tx.deleteMeta(PARTIES_DIRTY_META);
  });
  return written;
}
