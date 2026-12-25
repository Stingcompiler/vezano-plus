"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { usePathname, useRouter } from "next/navigation";
import { FrameBrandContext } from "@sting/ui-web";
import { type ReactNode, useEffect, useState } from "react";

import { BrandLockup } from "@/features/public/brand-mark";
import { ChipSlider } from "@/lib/motion/chip-slider";

import { setUnauthorizedHandler } from "@/lib/api";
import { IdleLock } from "@/lib/idle-lock";
import { BackgroundSync } from "@/lib/background-sync";
import { OfflineWarm } from "@/lib/offline-warm";
import { SessionRestore } from "@/lib/session-restore";
import { registerServiceWorker, setupPwa } from "@/lib/pwa";
import { AppContextProvider, useApp } from "@/lib/app-context";

/** 401 على مسار مُصادَق → ACC-08: تُصان الجلسة المحلية والعمل المعلّق، ويُطلب التحقق. */
/** PWA (WEB-01): التقاط طلب التثبيت مبكراً وتسجيل عامل الخدمة (الإنتاج أو `?sw=1`) — التحديث بإذن. */
function PwaSetup() {
  useEffect(() => {
    setupPwa();
    void registerServiceWorker();
  }, []);
  return null;
}

/** صفحات لا تحتاج جلسة منشأة (عامة، أو تتولّى الدخول بنفسها) — لا تنتظر استعادة الجلسة. */
const NO_SESSION_PATHS = [
  "/login",
  "/welcome",
  "/register",
  "/legal",
  "/status",
  "/plans",
  "/demo",
  "/platform",
  "/portal",
  "/lock",
  "/session-expired",
  "/link-expired",
  "/forbidden",
  "/invite",
  "/print",
];
const needsSession = (p: string) =>
  p !== "/" && !NO_SESSION_PATHS.some((x) => p === x || p.startsWith(`${x}/`));

function SessionGuard({ children }: { children: ReactNode }) {
  const app = useApp();
  const router = useRouter();
  const pathname = usePathname();
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (pathname.startsWith("/session-expired")) return;
      app.markExpired();
      router.replace(`/session-expired?return=${encodeURIComponent(pathname)}`);
    });
    return () => setUnauthorizedHandler(null);
  }, [app, pathname, router]);
  // فحص 2026-10-17 F01: الرابط المباشر لشاشة محمية كان يعيد إلى الدخول لأن الشاشة تُركَّب قبل
  // انتهاء استعادة الجلسة. الشاشات العامة والرئيسية لا تنتظر (الهبوط يُرسم فوراً).
  const settled = !app.restoring || Boolean(app.tokens) || app.expired;
  if (!settled && needsSession(pathname)) {
    return <div className="restore-gate" aria-busy="true" data-restoring="" />;
  }
  return <>{children}</>;
}

/** اسم المنتج في ترويسة كل إطار عنوانه «فيزانو بلص»: الشعار والاسم بخطه (0005 §١٣٣). */
const FRAME_BRAND = { name: "فيزانو بلص", node: <BrandLockup /> };

/** TanStack Query لبيانات الخادم فقط — ليست دفتر المبيعات المحلي (§٤.٥). */
export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: 1,
            staleTime: 30_000,
            refetchOnWindowFocus: false,
            networkMode: "offlineFirst",
          },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <FrameBrandContext.Provider value={FRAME_BRAND}>
        <AppContextProvider>
          <PwaSetup />
          <ChipSlider />
          <SessionRestore />
          <BackgroundSync />
          <OfflineWarm />
          <IdleLock />
          <SessionGuard>{children}</SessionGuard>
        </AppContextProvider>
      </FrameBrandContext.Provider>
    </QueryClientProvider>
  );
}
