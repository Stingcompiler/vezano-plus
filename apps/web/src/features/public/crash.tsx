"use client";

import { clientErrorReport, sendClientError } from "@sting/app-core";
import { Button, Notice } from "@sting/ui-web";
import { useEffect } from "react";

import { apiBaseUrl } from "@/lib/api";

import "@/features/acc/acc.css";

/**
 * شاشة سقطت أثناء الرسم (مراجعة 2026-12-23 م٢٢): كانت صفحة بيضاء بلا مخرج. النصوص مرسومة سلفاً في
 * شاشات أخرى. الدفتر والمعلّق في تخزين الجهاز لا في الشاشة، فالإعادة لا تفقد شيئاً —
 * وهي تحميل كامل: إعادة الرسم وحدها تقرأ الردّ الفاسد نفسه من ذاكرة الاستعلامات فتسقط ثانية.
 */
export function Crash({ error, app = "web" }: { error: unknown; app?: "web" | "desktop" }) {
  useEffect(() => {
    sendClientError(
      apiBaseUrl(),
      clientErrorReport(error, {
        app,
        version: process.env.NEXT_PUBLIC_APP_VERSION ?? "dev",
        path: window.location.pathname,
      }),
    );
  }, [app, error]);
  return (
    <main className="acc-crash" data-crash="">
      <Notice kind="error" title="تعذّر التحميل. أعد المحاولة.">
        <div className="acc-actions">
          <Button pos onClick={() => window.location.reload()}>
            أعد المحاولة
          </Button>
          <Button variant="secondary" onClick={() => window.location.assign("/")}>
            الصفحة الرئيسية
          </Button>
        </div>
      </Notice>
    </main>
  );
}
