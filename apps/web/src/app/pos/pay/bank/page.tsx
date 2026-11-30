import { BankClient } from "@/features/pos/bank-client";

/** POS-14 — الدفع بتحويل (S-07؛ 0005 §٢٩٦؛ غير مرسومة): الشريحة الرابعة بمرجع يُفحص في الخادم. */
export default function BankPayPage() {
  return <BankClient />;
}
