import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      "server-only": fileURLToPath(new URL("./tests/server-only-stub.ts", import.meta.url)),
    },
  },
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
    // Several PGlite instances in parallel workers starve each other and the run never ends; one file at a time takes ~2.5 min.
    fileParallelism: false,
    testTimeout: 10_000,
    // Most hooks start a database (PGlite); on a busy machine the first one alone can take ten seconds.
    hookTimeout: 30_000,
  },
});
