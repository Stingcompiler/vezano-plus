"use client";

/**
 * الشاشات الأساسية تعمل بلا اتصال من أول يوم (مراجعة 2026-12-24 ج١).
 *
 * تنقّل Next الداخلي يطلب «حمولة» كل شاشة من الخادم. عامل الخدمة يخزّن ما زاره المستخدم وهو متصل،
 * لكن الكاشير الجديد قد تنقطع شبكته قبل أن يفتح شاشة الإيصال مرة. فمتى وُجدت جلسة منشأة والجهاز
 * متصل، يُطلب من العامل تحميل حمولات هذه القائمة وملفاتها — مرة لكل بناء (العامل يتخطّى ما حمّله).
 */
import { usePathname } from "next/navigation";
import { useEffect } from "react";

import { useApp } from "@/lib/app-context";
import { OFFLINE_ROUTES } from "@/lib/offline-routes";
import { registerServiceWorker } from "@/lib/pwa";

let registered: Promise<ServiceWorkerRegistration | null> | null = null;

async function warm(): Promise<void> {
  // بلا عامل (التطوير، تطبيق الحاسوب) لا شيء يُحمَّل. يُنتظر التسجيل نفسه: جلسة تُستعاد عند
  // الإقلاع تسبق تسجيل العامل في أول زيارة
  registered ??= registerServiceWorker();
  if (!(await registered)) return;
  const ready = await navigator.serviceWorker.ready;
  ready.active?.postMessage({
    type: "WARM_ROUTES",
    build: process.env.NEXT_PUBLIC_APP_VERSION ?? "",
    routes: OFFLINE_ROUTES,
  });
}

/**
 * يطلب التحميل المسبق عند وجود جلسة منشأة، ومع كل انتقال وعند عودة الاتصال: تحميل تعثّر في منتصفه
 * (شبكة متقطعة) يُكمل من حيث وقف، وما اكتمل يتخطّاه العامل بقراءة واحدة.
 */
export function OfflineWarm() {
  const app = useApp();
  const pathname = usePathname();
  const active = Boolean(app.tokens && app.session.tenantId);
  useEffect(() => {
    if (!active) return;
    const run = () => {
      if (navigator.onLine) void warm().catch(() => undefined);
    };
    run();
    window.addEventListener("online", run);
    return () => window.removeEventListener("online", run);
  }, [active, pathname]);
  return null;
}
