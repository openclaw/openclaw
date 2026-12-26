import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { countProviderBranches, main } from "../../scripts/check-provider-branching-ratchet.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => vi.stubEnv("GITHUB_ACTIONS", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  ['if (provider === "zai") {', 1],
  ['endpointClass === "openrouter" || endpointClass === "together"', 2],
  ['url.hostname === "api.anthropic.com"', 1],
  ["const lean = isLocalModelLeanEnabled(config);", 1],
  ["profile.appliesTo.providers.includes(provider)", 0],
  ["profile.appliesTo?.providers?.includes(context.providerId)", 0],
  ["profile.appliesTo.allowedProviders.includes(provider)", 1],
  ['profile.appliesTo.providers.includes("openai")', 1],
  ['profile.appliesTo.providers.includes(provider) || provider === "openai"', 1],
  ['typeof params.provider === "string"', 0],
])("counts %s as %i", (source, count) => {
  expect(countProviderBranches(source)).toBe(count);
});

it("passes at the allowlisted count and fails when a file adds a branch", () => {
  const root = tempDirs.make("openclaw-provider-branching-");
  const { write } = fixtureFiles(root);
  const sourcePath = "src/agents/example.ts";
  const lean = 'export const lean = (provider: string) => provider === "ollama";\n';
  write(sourcePath, lean);
  write("src/agents/test-helpers/live-candidates.ts", lean);
  write("config/provider-branching-allowlist.txt", `${sourcePath}\t1\n`);
  for (const args of [["init"], ["add", "."], ["commit", "-m", "fixture"]]) {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  }
  vi.spyOn(console, "log").mockImplementation(() => {});
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(main(root, ["--base", "HEAD"]), JSON.stringify(errors.mock.calls)).toBe(0);

  write(
    sourcePath,
    `${lean}export const zai = (model: { provider: string }) => model.provider === "zai";\n`,
  );
  expect(main(root, ["--base", "HEAD"])).toBe(1);
  expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${sourcePath}: 2 > 1`));
});
