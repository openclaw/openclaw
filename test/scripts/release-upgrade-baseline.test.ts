import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseArgs,
  queryPublishedVersions,
  resolveReleaseUpgradeBaseline,
  resolveQualificationBaselines,
  validateQualificationBaselines,
} from "../../scripts/lib/release-upgrade-baseline.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

describe("published upgrade baseline lookup", () => {
  const npm = vi.mocked(execFileSync);
  const timeoutEnv = "OPENCLAW_RELEASE_BASELINE_NPM_TIMEOUT_MS";
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const hung = () => {
    throw Object.assign(new Error("spawnSync npm ETIMEDOUT"), { code: "ETIMEDOUT" });
  };

  it("retries a hung lookup with a fresh cache and a hard deadline", () => {
    vi.stubEnv(timeoutEnv, undefined);
    npm.mockReset().mockImplementationOnce(hung).mockReturnValueOnce('["2026.12.24"]');
    expect(queryPublishedVersions()).toEqual(["2026.12.24"]);
    expect(npm).toHaveBeenCalledTimes(2);
    const caches = npm.mock.calls.map(([command, args, options]) => {
      expect(command).toBe("npm");
      expect(args).toEqual([
        "view",
        "openclaw",
        "versions",
        "--json",
        "--silent",
        "--prefer-online",
        "--fetch-retries=0",
        expect.stringMatching(/^--cache=.+/u),
      ]);
      expect(options).toMatchObject({ timeout: 30_000, killSignal: "SIGKILL" });
      const cache = String(args?.at(-1)).slice("--cache=".length);
      expect(existsSync(cache)).toBe(false);
      return cache;
    });
    expect(new Set(caches).size).toBe(2);
  });

  it.each([1000, 45000])("applies a %i ms deadline to all attempts", (timeout) => {
    vi.stubEnv(timeoutEnv, String(timeout));
    npm.mockReset().mockImplementation(hung);
    expect(() => queryPublishedVersions()).toThrow(
      `failed after 3 attempts: timed out after ${timeout} ms`,
    );
    expect(npm).toHaveBeenCalledTimes(3);
    for (const call of npm.mock.calls) {
      expect(call[2]).toMatchObject({ timeout, killSignal: "SIGKILL" });
    }
  });

  it.each(["0", "1.5", "invalid", "2147483648"])(
    "rejects invalid deadline %s before npm",
    (value) => {
      vi.stubEnv(timeoutEnv, value);
      npm.mockReset();
      expect(() => queryPublishedVersions()).toThrow(timeoutEnv);
      expect(npm).not.toHaveBeenCalled();
    },
  );

  it("reports launch failure without copying the subprocess message", () => {
    npm.mockReset().mockImplementation(() => {
      throw Object.assign(new Error("private subprocess output"), { code: "ENOENT" });
    });
    expect(() => queryPublishedVersions()).toThrow(
      /^npm view openclaw versions failed after 3 attempts: cannot launch npm \(ENOENT\)$/u,
    );
  });

  it.each(["not json", "{}", "[]", '["2026.12.24", null]'])(
    "rejects invalid response %s without retry",
    (raw) => {
      npm.mockReset().mockReturnValue(raw);
      expect(() => queryPublishedVersions()).toThrow();
      expect(npm).toHaveBeenCalledTimes(1);
    },
  );
});

const baselines = (primary: string, survivors: readonly string[] = [primary]) => ({
  upgradeBaseline: `openclaw@${primary}`,
  upgradeSurvivorBaselines: survivors.map((version) => `openclaw@${version}`),
});
const frozenContext = {
  candidateVersion: "2026.9.33",
  targetContextRef: "extended-stable/2026.9.33",
};
const regularContext = { candidateVersion: "2026.8.4" };
const juneContext = { targetContextRef: "extended-stable/2026.6.33" };
const juneVersions = ["2026.6.34", "2026.6.33"];
const versions = (list: string) => list.split(" ");
const septemberLine = {
  ...frozenContext,
  oldestSupportedVersion: "2026.6.34",
  publishedVersions: versions(
    "2026.6.34 2026.7.35 2026.8.9 2026.8.33 2026.8.34 2026.8.35 2026.9.8 2026.9.9 2026.10.1 2026.10.5-beta.3",
  ),
};

describe("release upgrade baseline resolver", () => {
  it("retains the beta.2 pre-11.7 tuple while fresh resolution advances", () => {
    const context = {
      candidateVersion: "2026.11.10-beta.2",
      targetContextRef: "release/2026.11.10",
    };
    const original = baselines("2026.11.6", ["2026.10.33", "2026.11.5", "2026.11.6"]);
    expect(validateQualificationBaselines(original, context)).toEqual(original);
    expect(
      resolveQualificationBaselines({
        ...context,
        oldestSupportedVersion: "2026.10.33",
        publishedVersions: ["2026.10.33", "2026.11.5", "2026.11.6", "2026.11.7"],
      }).upgradeBaseline,
    ).toBe("openclaw@2026.11.7");
  });
  it.each([
    [
      "captures supported predecessors, never future registry tags",
      {
        ...regularContext,
        targetContextRef: "release/2026.8.4",
        publishedVersions: versions("2026.6.34 2026.7.34 2026.8.2 2026.8.3 2026.8.4 2026.9.1"),
      },
      baselines("2026.8.3", ["2026.6.34", "2026.7.34", "2026.8.2", "2026.8.3"]),
    ],
    [
      "keeps qualification within the frozen release month",
      {
        candidateVersion: "2026.8.35",
        targetContextRef: "extended-stable/2026.8.33",
        publishedVersions: ["2026.6.34", "2026.8.33", "2026.8.34", "2026.9.1"],
      },
      baselines("2026.8.34"),
    ],
    [
      "prefers the frozen predecessor outside its branch context",
      { targetContextRef: "v2026.9.33" },
      baselines("2026.8.35", ["2026.6.34", "2026.8.35", "2026.9.8", "2026.9.9"]),
    ],
    [
      "keeps later frozen candidates on their newest frozen predecessor",
      {
        candidateVersion: "2026.9.34",
        publishedVersions: [...septemberLine.publishedVersions, "2026.9.33"],
      },
      baselines("2026.9.33"),
    ],
  ] as const)("%s", (_name, overrides, expected) => {
    expect(resolveQualificationBaselines({ ...septemberLine, ...overrides })).toEqual(expected);
  });

  it("upgrades a first frozen .33 from the previous frozen line, including explicit selection", () => {
    expect(resolveQualificationBaselines(septemberLine)).toEqual(
      baselines("2026.8.35", ["2026.8.35", "2026.9.9"]),
    );
    expect(
      resolveReleaseUpgradeBaseline("2026.9.33", septemberLine.publishedVersions, {
        ...frozenContext,
        previousVersion: "2026.8.35",
      }),
    ).toBe("openclaw@2026.8.35");
  });

  it.each([
    ["same-month frozen primary", "2026.9.9", ["2026.8.35", "2026.9.9"], frozenContext],
    ["older regular primary", "2026.8.2", ["2026.8.2", "2026.8.3"], regularContext],
  ] as const)("rejects %s", (_name, primary, survivors, context) => {
    expect(() => validateQualificationBaselines(baselines(primary, survivors), context)).toThrow(
      "newest selected predecessor",
    );
  });

  it.each(["2026.8.3-beta.1", "2026.9.1"])(
    "rejects mutable or incompatible captured baseline %s",
    (baseline) => {
      expect(() => validateQualificationBaselines(baselines(baseline), regularContext)).toThrow();
    },
  );

  it("rejects short flag values before resolving baselines", () => {
    expect(() => parseArgs(["--candidate-version", "-h"])).toThrow(
      "missing value for --candidate-version",
    );
  });

  it("selects the stable predecessor of a beta candidate", () => {
    expect(
      resolveReleaseUpgradeBaseline(
        "2026.8.1-beta.2",
        versions(
          "2026.8.1-beta.1 2026.8.1-alpha.1 2026.7.1-1 2026.7.1-2 2026.7.1 2026.8.1 2026.7.1-beta.2",
        ),
      ),
    ).toBe("openclaw@2026.7.1-2");
  });

  it("selects the selector-servable extended-stable predecessor over a historical correction", () => {
    expect(
      resolveReleaseUpgradeBaseline(
        "2026.6.35",
        ["2026.6.34", "2026.6.33", "2026.6.35", "2026.7.1", "2026.6.34-1"],
        juneContext,
      ),
    ).toBe("openclaw@2026.6.34");
  });

  it.each([
    {
      published: ["2026.6.34", "2026.7.1", "2026.7.1-1", "2026.7.1-2", "2026.8.1"],
      baseline: "openclaw@2026.6.34",
    },
    {
      published: ["2026.6.9", "2026.7.1", "2026.7.1-1", "2026.7.1-2", "2026.8.1"],
      baseline: "openclaw@2026.7.1-2",
    },
  ])("selects $baseline for the first frozen .33 candidate", ({ published, baseline }) => {
    expect(
      resolveReleaseUpgradeBaseline("2026.7.33", published, {
        targetContextRef: "extended-stable/2026.7.33",
      }),
    ).toBe(baseline);
  });

  it.each([
    ["2026.7.1", ["2026.8.1", "invalid"], {}, "no published stable OpenClaw baseline"],
    [
      "2026.8.1-beta.2",
      ["2026.7.1", "2026.8.1-beta.1"],
      { candidatePublished: true },
      "published candidate 2026.8.1-beta.2 is absent from npm versions",
    ],
    [
      "2026.6.35",
      ["2026.6.33", "2026.6.34", "2026.6.35"],
      { ...juneContext, previousVersion: "2026.6.35" },
      "previous_version",
    ],
    ["2026.6.35-beta.1", juneVersions, juneContext, undefined],
    ["2026.6.33", juneVersions, juneContext, undefined],
    ["2026.6.35", juneVersions, { targetContextRef: "extended-stable/2026.6.34" }, undefined],
  ] as const)(
    "rejects an unavailable or incompatible baseline for %s (%j)",
    (candidate, published, context, error) => {
      expect(() => resolveReleaseUpgradeBaseline(candidate, published, context)).toThrow(error);
    },
  );
});
