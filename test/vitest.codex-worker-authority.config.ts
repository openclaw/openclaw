import { createScopedVitestConfig } from "./vitest/vitest.scoped-config.ts";

export default createScopedVitestConfig(["test/codex-worker-authority.proof.ts"], {
  name: "codex-worker-authority-proof",
  pool: "forks",
  isolate: true,
});
