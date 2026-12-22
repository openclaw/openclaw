import { chmodSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../../config/config.js";
import type { ExecToolConfig } from "../../../config/types.tools.js";
import { evaluateShellAllowlistWithAuthorization } from "../../../infra/exec-approvals-allowlist.js";
import { resolveExecSafeBinRuntimePolicy } from "../../../infra/exec-safe-bin-runtime-policy.js";
import {
  collectExecSafeBinCoverageWarnings,
  collectExecSafeBinTrustedDirHintWarnings,
  maybeRepairExecSafeBinProfiles,
  scanExecSafeBinCoverage,
  scanExecSafeBinTrustedDirHints,
} from "./exec-safe-bins.js";

const originalPath = process.env.PATH ?? "";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const binConfig = (
  safeBins: string[],
  safeBinProfiles?: ExecToolConfig["safeBinProfiles"],
): OpenClawConfig => ({
  tools: { exec: { safeBins, ...(safeBinProfiles ? { safeBinProfiles } : {}) } },
});
afterEach(() => {
  process.env.PATH = originalPath;
});

it("reports scoped interpreter, custom-profile and risky-bin warnings", () => {
  const cfg: OpenClawConfig = {
    ...binConfig(["node", "myfilter"]),
    agents: { entries: { runner: { tools: { exec: { safeBins: ["jq"] } } } } },
  };
  expect(
    collectExecSafeBinCoverageWarnings({
      hits: scanExecSafeBinCoverage(cfg),
      doctorFixCommand: "openclaw doctor --fix",
    }),
  ).toEqual([
    expect.stringMatching(/tools.exec.*interpreter\/runtime 'node' without profile/),
    expect.stringMatching(/tools.exec.*'myfilter'.*missing safeBinProfiles.myfilter/),
    expect.stringMatching(/agents.entries.runner.tools.exec.*'jq'.*environment.*approval-gated/),
    expect.stringContaining('Run "openclaw doctor --fix"'),
  ]);
});

it.each([
  [["node", "jq", "myfilter"], ["jq", "node"], true],
  [["/usr/local/bin/jq", "sed.exe", "myfilter"], ["jq", "sed"], true],
  [["awk", "sed"], ["awk", "sed"], false],
] as const)("scaffolds only custom bins: %j", (bins, warned, scaffold) => {
  const result = maybeRepairExecSafeBinProfiles(binConfig([...bins]));
  expect(result.config).toEqual(
    binConfig([...bins], scaffold ? { myfilter: { maxPositional: 0 } } : undefined),
  );
  expect(result.changes).toHaveLength(scaffold ? 1 : 0);
  expect(result.warnings).toEqual(
    warned.map((bin) =>
      expect.stringMatching(new RegExp(`'${bin}'.*(?:approval-gated|explicit allowlist)`)),
    ),
  );
});

it("flags safeBins that resolve outside trusted directories", async () => {
  const tempDir = tempDirs.make("openclaw-safe-bin-");
  const bin = process.platform === "win32" ? "custom-safe-bin" : "Custom-Safe-Bin";
  const binPath = join(tempDir, bin);
  writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
  chmodSync(binPath, 0o755);
  process.env.PATH = [tempDir, originalPath].filter((entry) => entry.length > 0).join(delimiter);
  const hits = await scanExecSafeBinTrustedDirHints(binConfig([bin], { "custom-safe-bin": {} }));
  expect(hits).toStrictEqual([{ scopePath: "tools.exec", bin, resolvedPath: binPath }]);
  expect(collectExecSafeBinTrustedDirHintWarnings(hits)).toStrictEqual([
    `- tools.exec.safeBins entry '${bin}' resolves to '${binPath}' outside trusted safe-bin dirs.`,
    "- If intentional, add the binary directory to tools.exec.safeBinTrustedDirs (global or agent scope).",
  ]);
});

it.runIf(process.platform !== "win32")(
  "repairs custom bins without allowing file operands",
  async () => {
    const cfg = binConfig(["cat"]);
    const repair = maybeRepairExecSafeBinProfiles(cfg);
    for (const [config, allowsStdin] of [
      [cfg, false],
      [repair.config, true],
    ] as const) {
      const policy = await resolveExecSafeBinRuntimePolicy({ global: config.tools?.exec });
      for (const [command, expected] of [
        ["cat", allowsStdin],
        ["cat .env", false],
        ["cat a/../../outside.txt", false],
      ] as const) {
        const result = await evaluateShellAllowlistWithAuthorization({
          command,
          allowlist: [],
          ...policy,
          env: { PATH: "/usr/bin:/bin" },
        });
        expect(result, command).toMatchObject({ analysisOk: true, allowlistSatisfied: expected });
      }
    }
    expect(repair.config.tools?.exec?.safeBinProfiles).toEqual({ cat: { maxPositional: 0 } });
    expect(repair.changes).toEqual([
      expect.stringContaining("stdin-only; no positional arguments"),
    ]);
  },
);

it("keeps built-in profiles without suggesting or writing overrides", () => {
  const cfg = binConfig(["head", "tr", "grep"]);
  expect(scanExecSafeBinCoverage(cfg)).toEqual([]);
  expect(maybeRepairExecSafeBinProfiles(cfg)).toEqual({ config: cfg, changes: [], warnings: [] });
});

it("preserves explicit profiles and scaffolds custom bins in agent scope", () => {
  const cfg: OpenClawConfig = {
    ...binConfig(["cat"], { cat: { maxPositional: 1 } }),
    agents: {
      entries: {
        runner: {
          tools: {
            exec: {
              safeBins: ["cat", "tee", "head", "curl"],
              safeBinProfiles: { curl: {} },
            },
          },
        },
      },
    },
  };
  const result = maybeRepairExecSafeBinProfiles(cfg);
  expect(result.config.tools?.exec).toEqual(cfg.tools?.exec);
  expect(result.config.agents?.entries?.runner?.tools?.exec?.safeBinProfiles).toEqual({
    curl: {},
    tee: { maxPositional: 0 },
  });
  expect(result.changes).toHaveLength(1);
  expect(maybeRepairExecSafeBinProfiles(result.config).changes).toEqual([]);
});
