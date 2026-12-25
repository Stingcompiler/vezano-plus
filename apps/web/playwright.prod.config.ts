import { defineConfig, devices } from "@playwright/test";

/**
 * اختبار القبول على **بناء الإنتاج** (مراجعة 2026-12-24 ج٥٣): `next start` وعامل الخدمة يعمل، لا
 * `next dev`. كل ما في `e2e/` يجري على خادم التطوير، وفيه لا عامل خدمة ولا حمولات ثابتة — فانهار
 * التنقل بلا اتصال في الإنتاج (ج١) وكل الاختبارات خضراء. يحتاج `pnpm --filter @sting/web build` قبله.
 */
const PORT = process.env.PLAYWRIGHT_PROD_PORT ?? "3020";

export default defineConfig({
  testDir: "./e2e-prod",
  // مجلد نتائجه: تشغيله مع اختبارات خادم التطوير لا يمسح نتائجها
  outputDir: "./test-results/prod",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "ar",
    trace: "retain-on-failure",
    serviceWorkers: "allow",
    contextOptions: { reducedMotion: "reduce" },
  },
  projects: [
    {
      name: "phone-390",
      use: { ...devices["Desktop Chrome"], viewport: { width: 390, height: 844 } },
    },
    {
      name: "tablet-834",
      use: { ...devices["Desktop Chrome"], viewport: { width: 834, height: 1194 } },
    },
    {
      name: "desktop-1440",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer: {
    command: `next start -p ${PORT}`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
