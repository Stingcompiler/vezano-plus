import { OrderDetailClient } from "@/features/purchasing/order-detail-client";

/** PUR-06 — تفاصيل أمر الشراء (I-16، 0005 §٣٠٢): الكميات لأمين المخزن، والإرسال والإلغاء لمن يلتزم. */
export default async function PurchaseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <OrderDetailClient orderId={id} />;
}
