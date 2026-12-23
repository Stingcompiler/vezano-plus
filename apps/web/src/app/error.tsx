"use client";

import { Crash } from "@/features/public/crash";

/** سقوط شاشة: الإطار الجذري (الجلسة والرفع الخلفي) يبقى يعمل. */
export default function ErrorPage({ error }: { error: Error }) {
  return <Crash error={error} />;
}
