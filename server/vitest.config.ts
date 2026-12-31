import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: "./test/global-setup.ts", include: ["test/**/*.test.ts"], maxWorkers: 6,
    // Tests that page through more than 50 bookings on a real database take over 5 seconds on the build machine.
    testTimeout: 20_000,
  },
});
