import { useLocalSearchParams } from "expo-router";

import { OrderDetailScreen } from "@/features/purchasing/order-detail";

export default function PurchaseOrder() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <OrderDetailScreen orderId={id} />;
}
