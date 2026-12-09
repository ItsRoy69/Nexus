import { defineConfig } from "vitest/config";

// Pure view-model, client and function tests run as they are. UI tests (test/ui) render the real
// UI Kit components through @forge/react's reconciler against a fake Forge bridge (test/ui/setup.ts).
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    environment: "node",
    setupFiles: ["test/ui/setup.ts"],
  },
});
