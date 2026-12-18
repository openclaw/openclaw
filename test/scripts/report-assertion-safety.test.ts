import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import {
  collectAssertionSafetyReport as assertionReport,
  countUnsafeAssertions as countAssertions,
  isGovernedAssertionSourcePath,
  main,
} from "../../scripts/report-assertion-safety.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const parser = createNativeTypeScriptParser();
const sha256 = (source: string | Buffer) => createHash("sha256").update(source).digest("hex");
afterAll(() => parser.close());

function count(source: string, fileName = "src/example.ts") {
  return countAssertions(source, fileName, parser.parseSourceFile(fileName, source), parser);
}

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const nestedGitEnvKeys = `ALTERNATE_OBJECT_DIRECTORIES COMMON_DIR CONFIG CONFIG_COUNT
CONFIG_PARAMETERS DIR GRAFT_FILE IMPLICIT_WORK_TREE INDEX_FILE NAMESPACE NO_REPLACE_OBJECTS
OBJECT_DIRECTORY PREFIX QUARANTINE_PATH REPLACE_REF_BASE SHALLOW_FILE WORK_TREE`
  .split(/\s+/u)
  .map((key) => `GIT_${key}`);

function git(cwd: string, args: string[], input?: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const key of nestedGitEnvKeys) {
    delete env[key];
  }
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
    {
      cwd,
      env,
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
}

function fileFixture(files: Record<string, string>, committed = false) {
  const root = tempDirs.make("openclaw-assertion-safety-");
  for (const [file, source] of Object.entries(files)) {
    fixtureFiles(root).write(file, source);
  }
  git(root, ["init"]);
  if (committed) {
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "fixture"]);
  }
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("report-assertion-safety", () => {
  it("counts only governed assertions without a SAFETY invariant", () => {
    const source = [
      "const label = `count ${total} items`;",
      "const half = total / 2;",
      "const frozen = value as const;",
      "const checked = value satisfies Shape;",
      "// SAFETY: the schema parser established Shape.",
      "const safe = value as Shape;",
      "const inlineSafe = value as Shape; // SAFETY: the schema parser established Shape.",
      "const afterInline = value as Shape;",
      "const present = value!;",
      'const note = "// SAFETY: string content is not a comment.";',
      "const unsafe = value as Shape;",
      "const angle = <Shape>value;",
      "const unknown = value as unknown;",
      "const angleUnknown = <unknown>value;",
    ].join("\n");

    expect(count(source)).toBe(3);
    expect(count("value as unknown as Shape;")).toBe(1);
    expect(count("declare const value: unknown as Shape;", "src/example.d.ts")).toBe(0);
    expect(
      [
        "src/example.ts",
        "extensions/example/src/index.tsx",
        "src/example.test.ts",
        "packages/example/test-utils/value.ts",
        "scripts/example.ts",
      ].map(isGovernedAssertionSourcePath),
    ).toEqual([true, true, false, false, false]);
  });

  it("returns an incomplete inventory for invalid source rather than a passing zero", () => {
    const root = fileFixture({ "src/invalid.ts": "const broken = ;" }, true);
    const report = assertionReport(root, "HEAD");
    expect(report.complete).toBe(false);
    expect(report.coverage.failed).toBe(1);
    expect(report.totals.counted).toBeNull();
  });

  it("reports frozen sites, policy exemptions, and ambiguous fingerprints", () => {
    const files = {
      "src/a.ts": [
        'const emoji = "🦊"; const first = value as Shape;',
        "const second = value as unknown;",
        "const literal = { value: 1 } as const;",
        "// SAFETY: fixture policy marker, not remediation.",
        "const documented = other as Shape;",
        "const angle = <Shape>value;",
      ].join("\n"),
      "src/b.ts": "export const other = value as Shape;",
      "src/zero.ts": "export const zero = 0;",
      "src/example.test.ts": "const test = value as Shape;",
      "src/example.d.ts": "declare const value: Shape;",
      "scripts/example.ts": "const support = value as Shape;",
    };
    const root = fileFixture(files, true);
    const commit = git(root, ["rev-parse", "HEAD"]).trim();
    fixtureFiles(root).write("src/a.ts", "const broken = ;");
    fs.rmSync(path.join(root, "src/b.ts"));
    const report = assertionReport(root, "HEAD");
    expect(report).toMatchObject({ complete: true, matching: "not-performed" });
    expect(report.source.commit).toBe(commit);
    expect(report.tooling.sha256["scripts/report-assertion-safety.mts"]).toBe(
      sha256(
        fs.readFileSync(new URL("../../scripts/report-assertion-safety.mts", import.meta.url)),
      ),
    );
    expect([report.coverage, report.totals]).toEqual([
      { discovered: 5, parsed: 3, failed: 0, unvisited: 0, excluded: 2 },
      { counted: 3, exempt: 3 },
    ]);
    const first = report.files.find((file) => file.path === "src/a.ts");
    expect(first).toMatchObject({
      blob: git(root, ["rev-parse", "HEAD:src/a.ts"]).trim(),
      sites: [
        {
          kind: "as",
          line: 1,
          exemption: null,
          column: files["src/a.ts"].indexOf("as Shape") + 1,
          start: files["src/a.ts"].indexOf("value as Shape"),
        },
        { exemption: "unknown" },
        { exemption: "const" },
        { exemption: "safety-comment" },
        { exemption: null },
      ],
    });
    expect(report.ambiguousFingerprints).toEqual([
      {
        fingerprint: sha256("value as Shape"),
        occurrences: 2,
      },
    ]);
    expect(
      report.files.filter((file) => file.status === "excluded").map((file) => file.exclusion),
    ).toEqual(["declaration", "test-support"]);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(main(root, [commit])).toBe(0);
    expect(output).toHaveBeenCalledExactlyOnceWith(JSON.stringify(report, null, 2));
  });
});
