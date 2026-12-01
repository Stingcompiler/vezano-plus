import { Suspense } from "react";

import { LinkHubClient } from "@/features/market/link-hub-client";

/** LINK-00 «الربط بالدفتر» (M-12) — مدخل خطوات LINK-01…05. */
export default function Page() {
  return (
    <Suspense fallback={null}>
      <LinkHubClient />
    </Suspense>
  );
}
