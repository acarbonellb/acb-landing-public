import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./vitest.setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "repo",
          include: ["src/**/*.test.{ts,tsx}", "repo-hygiene/**/*.test.ts", "scripts/**/*.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: "skills",
          include: [".claude/skills/**/*.test.ts"],
          // These tests run git and node as child processes, slow on a loaded
          // CI runner. This limit can't stop a hook that hangs, as the tests
          // wait for it with spawnSync: the time limit they give it does.
          testTimeout: 180_000,
        },
      },
    ],
  },
});
