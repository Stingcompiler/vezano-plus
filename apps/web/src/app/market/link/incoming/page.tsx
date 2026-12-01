import { Suspense } from "react";

import { LinkIncomingClient } from "@/features/market/link-incoming-client";

/** LINK-06 «طلبات ربط من عملائك» (M-02) — خلف علم `market_m3`. */
export default function Page() {
  return (
    <Suspense fallback={null}>
      <LinkIncomingClient />
    </Suspense>
  );
}
