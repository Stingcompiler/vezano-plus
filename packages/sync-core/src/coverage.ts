/**
 * هل يشمل رصيد الخادم المحفوظ أثر عملية من هذا الجهاز؟ (ACC-02، §١٤.١) القاعدة الواحدة لكل ما يركّب
 * «خادمي + معلّق هذا الجهاز» وللتقليم.
 *
 * الخادم يرسل مع الرصيد `balance_seq`: عدّاد المنشأة لحظة حسابه. العملية مشمولة إن كانت أرقام أعضائها كلها
 * عنده أو قبله. كانت المقارنة بوقت البيع على الجهاز ووقت الخادم، فجهاز ساعته متقدمة ساعة يعدّ بيعه المؤكد
 * مرتين ساعةً كاملة، والمتأخرة تُسقطه.
 *
 * الرقم لا يُقارن إلا داخل جيله: خادم استُعيد يبدأ عدّاده من رقم أصغر، فرقم رصيد من الجيل السابق كان سيشمل
 * بيعاً لم يره. وبلا رقم أو بجيل آخر (صف قديم، خادم قديم، بعد المصالحة) تبقى قاعدة الوقت.
 *
 * دوال نقية بلا وعود: تُستدعى داخل معاملات Dexie، والقراءة على `tx` مباشرةً عند المنادي.
 */
import type { ProjectionRow, StoredOperation } from "@sting/platform";

export interface PartyCoverage {
  /** وقت تغطية الرصيد؛ فارغ = لا رصيد خادمياً على هذا الجهاز. */
  readonly asOf: string;
  /** عدّاد الخادم عند حساب الرصيد؛ `null` = لا يُقارن به. */
  readonly seq: bigint | null;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** `epoch`: الجيل المعتمد على الجهاز (`EPOCH_KEY`) — أرقام العمليات المحلية منه. */
export function partyCoverage(
  row: ProjectionRow | null | undefined,
  epoch: string | null,
): PartyCoverage {
  const value = (row?.value["payload"] ?? row?.value ?? {}) as Record<string, unknown>;
  const seq = text(value["balance_seq"]);
  const sameEpoch = Boolean(epoch) && value["balance_epoch"] === epoch;
  return {
    asOf: text(value["balance_as_of"]),
    seq: sameEpoch && /^\d+$/.test(seq) ? BigInt(seq) : null,
  };
}

/** حكم الرقم وحده؛ `null` حين لا رقم يُقارن فيبقى الحكم لقاعدة الوقت. */
export function coveredBySeq(op: StoredOperation, coverage: PartyCoverage): boolean | null {
  const { seq } = coverage;
  if (seq === null || op.members.length === 0) return null;
  if (op.members.some((m) => m.serverSeq === null)) return null;
  return op.members.every((m) => BigInt(m.serverSeq!) <= seq);
}

/** غير المؤكدة لا يشملها رصيد أبداً. */
export function coveredByServer(
  op: StoredOperation | null | undefined,
  occurredAt: string,
  coverage: PartyCoverage,
): boolean {
  if (op?.state !== "synced") return false;
  return coveredBySeq(op, coverage) ?? (!coverage.asOf || occurredAt <= coverage.asOf);
}
