"use client";

import "@sting/design/fonts.css";
import "@sting/ui-web/styles.css";

import { Crash } from "@/features/public/crash";

/** سقوط الجذر نفسه: يحلّ محلّ `layout.tsx` فيرسم html وbody بنفسه. */
export default function GlobalError({ error }: { error: Error }) {
  return (
    <html lang="ar" dir="rtl">
      <body>
        <Crash error={error} />
      </body>
    </html>
  );
}
