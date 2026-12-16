import { API } from "typescript/sync";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  auditCanonicalCoercionExports,
  auditCoercionHelperDeclarations,
  findBannedCoercionHelperDeclarations,
  findExportedCallableNames,
  isGovernedCoercionHelperPath,
  runCoercionHelperDeclarationGuard,
  type CoercionHelperCarveOut,
  type CoercionHelperDeclaration,
} from "../../scripts/check-coercion-helper-declarations.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const parser = new API();
afterAll(() => parser.close());

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("coercion helper declaration AST guard", () => {
  it("finds callable declarations", () => {
    const source = [
      "export async function readString() {}",
      "const isRecord = (value: unknown) => Boolean(value);",
      "function containsAsciiControlCharacter() {}",
    ].join("\n");
    using retainedSource = parser.createSourceFile("src/example.ts", source);

    expect(
      findBannedCoercionHelperDeclarations(source, "src/example.ts", retainedSource.sourceFile),
    ).toEqual([
      { file: "src/example.ts", kind: "function", line: 1, name: "readString" },
      { file: "src/example.ts", kind: "variable", line: 2, name: "isRecord" },
      { file: "src/example.ts", kind: "function", line: 3, name: "containsAsciiControlCharacter" },
    ]);
  });

  it("ignores imports and inert text", () => {
    const source = [
      'import { isRecord, readString as importedReadString } from "./helpers.js";',
      'const fixture = "function toError() {}";',
    ].join("\n");
    using retainedSource = parser.createSourceFile("src/example.ts", source);

    expect(
      findBannedCoercionHelperDeclarations(source, "src/example.ts", retainedSource.sourceFile),
    ).toEqual([]);
  });

  it("allows one exact declaration and reports duplicate, unowned, and stale entries", () => {
    const declarations: CoercionHelperDeclaration[] = [
      { file: "src/allowed.ts", kind: "function", line: 2, name: "isRecord" },
      { file: "src/allowed.ts", kind: "function", line: 3, name: "isRecord" },
      { file: "src/new.ts", kind: "function", line: 4, name: "readString" },
    ];
    const carveOuts: CoercionHelperCarveOut[] = [
      {
        file: "src/allowed.ts",
        name: "isRecord",
        kind: "function",
        reason: "Dependency-free protocol boundary.",
      },
      {
        file: "src/removed.ts",
        name: "toError",
        kind: "function",
        reason: "Hostile object trap semantics.",
      },
    ];

    expect(auditCoercionHelperDeclarations(declarations, carveOuts)).toEqual({
      excessDeclarations: [
        { file: "src/allowed.ts", kind: "function", line: 3, name: "isRecord" },
        { file: "src/new.ts", kind: "function", line: 4, name: "readString" },
      ],
      invalidCarveOuts: [],
      staleCarveOuts: [
        {
          file: "src/removed.ts",
          name: "toError",
          kind: "function",
          reason: "Hostile object trap semantics.",
        },
      ],
    });
  });

  it("rejects duplicate and undocumented carve-outs", () => {
    const valid: CoercionHelperCarveOut = {
      file: "src/owner.ts",
      name: "isRecord",
      kind: "function",
      reason: "Exact function owner.",
    };
    const invalid = [valid, valid, { ...valid, file: "src/blank.ts", reason: "" }];

    expect(auditCoercionHelperDeclarations([], invalid).invalidCarveOuts).toEqual([
      "src/owner.ts [isRecord] is listed more than once",
      "src/blank.ts [isRecord] needs a non-empty reason",
    ]);
  });

  it("keeps authored code and excludes declarations and structural fixtures", () => {
    expect(isGovernedCoercionHelperPath("src/runtime.ts")).toBe(true);
    expect(isGovernedCoercionHelperPath("src/runtime.d.ts")).toBe(false);
    expect(isGovernedCoercionHelperPath("test/fixtures/example.ts")).toBe(false);
    expect(isGovernedCoercionHelperPath("src/example.test-fixtures.ts")).toBe(true);
  });

  it("finds directly exported callable declarations and export aliases", () => {
    const source = [
      "export function canonical() {}",
      "function local() {}",
      "export { local as alias };",
      "export const VALUE = 1;",
    ].join("\n");
    using retainedSource = parser.createSourceFile("src/owner.ts", source);

    expect(findExportedCallableNames(retainedSource.sourceFile)).toEqual(["alias", "canonical"]);
  });

  it("reports unclassified exports and stale, duplicate, or blank deferred entries", () => {
    const kept = { file: "src/owner.ts", name: "kept", status: "enforced" } as const;
    const deferredKept = {
      file: "src/owner.ts",
      name: "format",
      status: "deferred",
      reason: "Meaningful public collision.",
    } as const;
    const removed = {
      file: "src/owner.ts",
      name: "removed",
      status: "deferred",
      reason: "Removed owner.",
    } as const;
    const blank = {
      file: "src/other.ts",
      name: "unknown",
      status: "deferred",
      reason: "",
    } as const;
    const audit = auditCanonicalCoercionExports(
      new Map([["src/owner.ts", ["kept", "format", "newHelper"]]]),
      [kept, deferredKept, kept, removed, blank],
    );

    expect(audit.invalidClassifications).toEqual([
      "src/owner.ts [kept] is classified more than once",
      "src/other.ts [unknown] needs a non-empty deferred reason",
    ]);
    expect(audit.unclassifiedExports).toEqual([{ file: "src/owner.ts", name: "newHelper" }]);
    expect(audit.staleClassifications).toEqual([removed, blank]);
  });

  it("scans a temporary repository and reports sorted, owner-specific diagnostics", async () => {
    const repoRoot = tempDirs.make("coercion-helper-guard-");
    const fixture = fixtureFiles(repoRoot);
    fixture.write("src/z.ts", "class Owner { readString() {} }\n");
    fixture.write("extensions/demo/a.ts", "const asRecord = () => ({});\n");
    fixture.write("config/root.ts", "class Config { normalizeOptionalString() {} }\n");
    const stdout: string[] = [];
    const stderr: string[] = [];
    expect(
      await runCoercionHelperDeclarationGuard({
        carveOuts: [
          {
            file: "src/z.ts",
            name: "readString",
            kind: "function",
            reason: "Exact function owner.",
          },
        ],
        repoRoot,
        io: {
          stdout: { write: (value) => stdout.push(value) },
          stderr: { write: (value) => stderr.push(value) },
        },
      }),
    ).toBe(1);

    expect(stdout).toEqual([]);
    const output = stderr.join("");
    expect(output.indexOf("config/root.ts:1")).toBeLessThan(
      output.indexOf("extensions/demo/a.ts:1"),
    );
    expect(output.indexOf("extensions/demo/a.ts:1")).toBeLessThan(output.indexOf("src/z.ts:1"));
    expect(output).toContain("Banned local coercion-helper declarations:");
    expect(output).toContain("readString (method declaration)");
    expect(output).toContain("Stale coercion-helper carve-outs:");
    expect(output).toContain(
      "src/z.ts [readString] has no function declaration; remove the carve-out",
    );
    expect(output).toContain(
      "Core/package/UI/workspace-script code: use the matching @openclaw/normalization-core export or module.",
    );
    expect(output).toContain(
      "Bundled plugin production code: use the matching openclaw/plugin-sdk runtime; number-runtime is bundled/private-local, not a third-party typed contract.",
    );
    expect(output).toContain("Dependency-free, copied, generated, or serialized code");
  });
});
