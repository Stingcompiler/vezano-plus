import type { ReactNode } from "react";

import { operatorRole } from "@/features/platform/operator-session";

/** نصّ الرفض المعتمد (0005 §١١٨) — واحد لكل شاشات المشغّل، ولرمز `admin_required` من الخادم. */
export const ADMIN_ONLY = "هذا لمدير المنصة — صلاحيتك «الدعم» قراءة فقط.";

export const isPlatformAdmin = (): boolean => operatorRole() === "admin";

/**
 * أفعال مدير المنصة: «الدعم» يرى السبب مرة بدل أزرار يرفضها الخادم. `quiet` لأفعال الصفوف — السبب
 * يُعلن مرة فوق القائمة بـ`<AdminOnly />` لا مع كل صفّ. الفرض على الخادم؛ هذا إعلان فقط.
 */
export function AdminOnly({
  children = null,
  quiet = false,
}: {
  children?: ReactNode;
  quiet?: boolean;
}) {
  if (isPlatformAdmin()) return <>{children}</>;
  return quiet ? null : (
    <p className="acc-choice__note" data-admin-only>
      {ADMIN_ONLY}
    </p>
  );
}
