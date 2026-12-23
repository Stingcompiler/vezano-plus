import { expect, test } from "@playwright/test";

/** م٢٢: ردّ فاسد يُسقط رسم الشاشة ← شاشة عطل بمخرجين وبلاغ واحد، لا صفحة بيضاء. */
test("شاشة سقطت: إعادة ومخرج وبلاغ بلا معاملات المسار", async ({ page }) => {
  const reports: Record<string, string>[] = [];
  let broken = true;
  await page.route("**/api/**", (r) => {
    if (r.request().url().includes("/client-error")) {
      reports.push(r.request().postDataJSON() as Record<string, string>);
      return r.fulfill({ status: 204 });
    }
    return broken ? r.fulfill({ json: { components: 5 } }) : r.fulfill({ status: 404, json: {} });
  });
  await page.goto("/status?t=secret");
  const crash = page.locator("[data-crash]");
  await expect(crash).toContainText("تعذّر التحميل. أعد المحاولة.");
  await expect(crash.getByRole("button", { name: "الصفحة الرئيسية" })).toBeVisible();
  await expect.poll(() => reports.length).toBeGreaterThan(0);
  expect(reports[0]).toMatchObject({ path: "/status" });
  expect(["web", "desktop"]).toContain(reports[0]?.app); // المواصفة نفسها تعمل على بناء الحاسوب
  broken = false;
  await crash.getByRole("button", { name: "أعد المحاولة" }).click();
  await expect(page.locator("[data-crash]")).toHaveCount(0);
});
