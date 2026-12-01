import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SAFE_BINS,
  SAFE_BIN_PROFILES,
  normalizeSafeBinProfileFixtures,
  resolveSafeBinProfiles,
  type SafeBinProfileFixtures,
  validateSafeBinArgv,
} from "./exec-safe-bin-policy.js";

function safeProfile(bin: string) {
  return expectDefined(SAFE_BIN_PROFILES[bin], `${bin} profile`);
}

function readGeneratedDocBlock(name: string): string {
  const startMarker = `[//]: # "SAFE_BIN_${name}:START"`;
  const endMarker = `[//]: # "SAFE_BIN_${name}:END"`;
  const docs = fs.readFileSync(path.resolve("docs/tools/exec-approvals-advanced.md"), "utf8");
  const start = docs.indexOf(startMarker);
  const end = docs.indexOf(endMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return docs.slice(start + startMarker.length, end).trim();
}

function buildDeniedFlagArgvVariants(flag: string): string[][] {
  if (flag.startsWith("--")) {
    return [[`${flag}=blocked`], [flag, "blocked"], [flag]];
  }
  if (flag.startsWith("-")) {
    return [[`${flag}blocked`], [flag, "blocked"], [flag]];
  }
  return [[flag]];
}

describe("exec safe bin policy", () => {
  it.each<[string, string[], boolean]>([
    ["grep", ["-e", "needle"], true],
    ["grep", ["--regexp=needle"], true],
    ["grep", ["needle"], false],
    ["grep", ["-e", "SECRET", ".env"], false],
    ["grep", ["--regexp", "KEY", "config.py"], false],
    ["grep", ["--regexp=KEY", ".env"], false],
    ["grep", ["-e", "KEY", "--", ".env"], false],
    ["sort", ["-S", "1M"], true],
    ["sort", ["--key=1,1"], true],
    ["sort", ["--ke=1,1"], true],
    ["sort", ["--key"], false],
    ["sort", ["--key", "./fields.txt"], false],
    ["sort", ["-S", "C:\\temp\\buffer"], false],
    ["sort", ["--compress-prog=sh"], false],
    ["sort", ["--files0-fro=list.txt"], false],
    ["sort", ["--totally-unknown=1"], false],
    ["sort", ["--f=1"], false],
    ["wc", ["--files0-fro=list.txt"], false],
    ["wc", ["--files0-fro", "list.txt"], false],
    ["wc", ["-l"], true],
    ["wc", ["-w"], true],
    ["wc", ["-lw"], true],
    ["uniq", ["-c"], true],
    ["tr", ["-d", "abc"], true],
    ["tr", ["-s", "abc"], true],
    ["wc", ["--lines"], true],
    ["wc", ["--max-line-length"], true],
    ["wc", ["--word"], true],
    ["wc", ["--lines=5"], false],
    ["tr", ["-S", "a", "b"], false],
    ["wc", ["-Z"], false],
    ["tail", ["-fn", "1"], false],
    ["uniq", ["--group", "sub/../../outside/secret.txt"], false],
    ["uniq", ["--group"], true],
    ["uniq", ["--group=append"], true],
    ["uniq", ["-c", "--group=append"], true],
    ["uniq", ["-cf", "2"], true],
    ["grep", ["-e", "needle", "--", "../secret.txt"], false],
    ["grep", ["-e", "needle", "--", "*.txt"], false],
    ["grep", ["-e", "needle", "--", "-"], true],
  ])("%s validates %j as %s", (bin, argv, expected) => {
    expect(validateSafeBinArgv(argv, safeProfile(bin))).toBe(expected);
  });

  it.each([".foo", ".env", "env", "env.FOO", ".foo | env", "$ENV", "($ENV).OPENAI_API_KEY"])(
    "blocks jq filter %s in safe-bin mode",
    (program) => {
      expect(validateSafeBinArgv([program], safeProfile("jq"), { binName: "jq" })).toBe(false);
    },
  );

  it("does not let custom config profiles widen the boolean allowlist", () => {
    const customFixtures = {
      wc: { allowedBooleanFlags: ["-l"], deniedFlags: ["--files0-from"] },
    } as unknown as SafeBinProfileFixtures;
    const normalized = normalizeSafeBinProfileFixtures(customFixtures);
    expect("allowedBooleanFlags" in expectDefined(normalized.wc, "normalized wc")).toBe(false);
    const profile = expectDefined(resolveSafeBinProfiles(normalized).wc, "resolved wc");
    expect(profile.allowedBooleanFlags?.size ?? 0).toBe(0);
    expect(validateSafeBinArgv(["-l"], profile)).toBe(false);
  });
});

describe("exec safe bin policy optional-value flags", () => {
  const uniq = () => safeProfile("uniq");

  it.each<[string[], boolean]>([
    // Attached `=value` form is the only way to bind a value (getopt_long
    // optional_argument semantics); a separate token stays an operand.
    [["--group"], true],
    [["--group=append"], true],
    [["--group=prepend"], true],
    [["--group=separate"], true],
    [["--group="], true],
    [["--group=both"], true],
    // GHSA-4pcj-3369-pvvp: a separate token after a bare `--group` is uniq's
    // INPUT operand, not the flag's value; previously the validator consumed
    // it as a phantom value and let file operands through maxPositional: 0.
    [["--group", "sub/../../outside/secret.txt"], false],
    [["--group", "payload.json5"], false],
    [["--group", "-"], true],
    [["--group", "--count", "sub/../../outside/secret.txt"], false],
    // Two smuggled operands: INPUT and OUTPUT (file overwrite primitive).
    [["--group", "payload.json5", "--group", "sub/../../../../etc/target"], false],
    [["--group=append", "payload.json5", "--group", "sub/../../outside/secret.txt"], false],
    // Unambiguous abbreviation of an optional-value flag keeps its semantics.
    [["--grou=append"], true],
    [["--grou", "sub/../../outside/secret.txt"], false],
    // Attached flag-looking values are safe literals bound to the flag, same
    // rule as mandatory-value flags; they cannot smuggle a second token.
    [["--group=--count"], true],
    [["--group=--count", "payload.json5"], false],
    [["--group=$HOME"], false],
    [["--group=/etc/passwd"], false],
    [["--group=./x"], false],
  ])("uniq %j validates as %s", (argv, expected) => {
    expect(validateSafeBinArgv(argv, uniq())).toBe(expected);
  });

  it("keeps optional-value flags out of custom config profiles", () => {
    const customFixtures = {
      uniq: { allowedOptionalValueFlags: ["--group"], deniedFlags: [] },
    } as unknown as SafeBinProfileFixtures;
    const normalized = normalizeSafeBinProfileFixtures(customFixtures);
    expect(
      "allowedOptionalValueFlags" in expectDefined(normalized.uniq, "normalized uniq"),
    ).toBe(false);
    const profile = expectDefined(resolveSafeBinProfiles(normalized).uniq, "resolved uniq");
    expect(profile.allowedOptionalValueFlags?.size ?? 0).toBe(0);
    expect(validateSafeBinArgv(["--group"], profile)).toBe(false);
  });

  it("rebuilds optional-value flag semantics when profile metadata is missing", () => {
    const withoutMetadata = {
      ...SAFE_BIN_PROFILES.uniq,
      knownLongFlags: undefined,
      knownLongFlagsSet: undefined,
      longFlagPrefixMap: undefined,
    };
    // `--group` must still be a known long flag via the runtime fallback.
    expect(validateSafeBinArgv(["--group=append"], withoutMetadata)).toBe(true);
    expect(validateSafeBinArgv(["--group", "payload.json5"], withoutMetadata)).toBe(false);
  });
});

describe("exec safe bin policy long-option metadata", () => {
  it("precomputes long-option prefix mappings for compiled profiles", () => {
    const sortProfile = safeProfile("sort");
    expect(sortProfile.knownLongFlagsSet?.has("--compress-program")).toBe(true);
    expect(sortProfile.longFlagPrefixMap?.get("--compress-prog")).toBe("--compress-program");
    expect(sortProfile.longFlagPrefixMap?.get("--f")).toBe(null);
  });

  it("preserves behavior when profile metadata is missing and rebuilt at runtime", () => {
    const withoutMetadata = {
      ...SAFE_BIN_PROFILES.sort,
      knownLongFlags: undefined,
      knownLongFlagsSet: undefined,
      longFlagPrefixMap: undefined,
    };
    expect(validateSafeBinArgv(["--compress-prog=sh"], withoutMetadata)).toBe(false);
    expect(validateSafeBinArgv(["--totally-unknown=1"], withoutMetadata)).toBe(false);
  });
});

describe("exec safe bin policy denied-flag matrix", () => {
  for (const [binName, profile] of Object.entries(SAFE_BIN_PROFILES)) {
    for (const deniedFlag of profile.deniedFlags ?? []) {
      for (const variant of buildDeniedFlagArgvVariants(deniedFlag)) {
        it(`${binName} denies ${deniedFlag} (${variant.join(" ")})`, () => {
          expect(validateSafeBinArgv(variant, profile, { binName })).toBe(false);
        });
      }
    }
  }
});

describe("exec safe bin policy docs parity", () => {
  it("keeps default safe-bin docs in sync with policy defaults", () => {
    const actual = readGeneratedDocBlock("DEFAULTS");
    const expected = DEFAULT_SAFE_BINS.map((bin) => `\`${bin}\``).join(", ");
    expect(actual).toBe(expected);
  });

  it("keeps denied-flag docs in sync with compiled policy profiles", () => {
    const actual = readGeneratedDocBlock("DENIED_FLAGS");
    const expected = Object.entries(SAFE_BIN_PROFILES)
      .flatMap(([bin, profile]) => {
        const deniedFlags = Array.from(profile.deniedFlags ?? []).toSorted();
        return deniedFlags.length === 0
          ? []
          : [`- \`${bin}\`: ${deniedFlags.map((flag) => `\`${flag}\``).join(", ")}`];
      })
      .toSorted()
      .join("\n");
    expect(actual).toBe(expected);
  });
});
