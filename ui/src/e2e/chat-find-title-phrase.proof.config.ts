import { defineConfig } from "vitest/config";
import { createUiE2eVitestConfig } from "../../../test/vitest/vitest.ui-e2e.config.ts";
const base = createUiE2eVitestConfig();
const project = base.test!.projects![3] as { test: Record<string, unknown> };
export default defineConfig({
  ...project,
  test: { ...project.test, include: ["ui/src/e2e/chat-find-title-phrase.proof.e2e.test.ts"],
    name: "chat-title-phrase-proof", reporters: ["default"] },
});
