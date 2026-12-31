import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../scripts/check-test-mock-exports.mts";
import { scanClosedMockFactories } from "../../scripts/lib/mock-factory-scan.mts";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
beforeEach(() => vi.stubEnv("GITHUB_ACTIONS", ""));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    env: createNestedGitEnv(),
    stdio: "ignore",
  });
}

describe("first-party mock export ratchet", () => {
  it("distinguishes real module pass-through, isolation, and closed or unproven factories", () => {
    const cases: [string, number][] = [
      ...[
        'vi.mock("./value.js", async original => { if (enabled) return await original(); });',
        'vi.mock("./value.js", async original => { try { return await original(); } catch { done(); } });',
        'vi.mock("./value.js", async original => ({...original()}));',
        'vi.mock("./value.js", async original => {let result = {...await original()}; result = {}; return result;});',
        'let factory = async original => ({...await original()}); factory = () => ({}); vi.doMock("./value.js", factory);',
        'vi.mock("./value.js", async original => { original = fake; return {...await original()}; });',
        'vi.doMock("./value.js", async original => { for (var original of [fake]) {} return await original(); });',
        'vi.mock("./value.js", async () => ({...await vi.importActual("./different.js"), read: vi.fn()}));',
        'vi.mock("./value.js", importedFactory);',
        '// mock-isolation: \nvi.mock("./value.js", () => ({read: vi.fn()}));',
        'vi.mock("./value.js", async () => { const vi = { importActual: async () => ({}) }; return {...await vi.importActual("./value.js")}; });',
        'vi.mock("./value.js", async original => { if (flag) return; return {...await original()}; });',
        'vi.mock("./value.js", async original => {const actual=await original(); if (flag) return {...actual}; return {read: vi.fn()};});',
        'import { vi as mocker } from "vitest"; mocker.mock("./value.js", () => ({}));',
        'let { vi: loader } = await import("vitest"); loader = fake; vi.doMock("./value.js", async () => loader.importActual("./value.js"));',
        'let { vi, expect: assertion } = await import("vitest"); assertion = fake; vi.doMock("./value.js", () => ({}));',
        'let { vi } = await import("vitest"); vi.doMock("./value.js", () => ({})); vi = fake;',
        'var { vi } = await import("vitest"); vi.mock("./value.js", () => ({}));',
        'const { vi } = await import("vitest"); vi.doMock("./value.js", () => ({}));',
        'const { vi: mocker } = await import("vitest"); mocker.mock("./value.js", () => ({}));',
      ].map((source): [string, number] => [source, 1]),
      ...[
        'vi.doMock("./value.js", async () => { try { return await vi.importActual("./value.js"); } finally { done(); } });',
        'const { vi } = await import("vitest"); vi.mock("./value.js", async () => await vi.importActual("./value.js"));',
        'let { vi, expect: assertion } = await import("vitest"); assertion = fake; vi.mock("./value.js", async () => await vi.importActual("./value.js"));',
        'function local(vi) { vi.mock("./value.js", () => ({})); }',
        'vi.mock("./value.js", async original => { if (enabled) return await original(); else return await original(); });',
        'vi.mock("./value.js", async original => ({...await original(), read: vi.fn()}));',
        'vi.mock("./value.js", original => original());',
        'vi.doMock("./value.js", async original => { for (let original of [fake]) {} return await original(); });',
        'vi.mock("./value.js", async () => { const actual = await vi.importActual("./value.js"); return {...actual, read: vi.fn()}; });',
        'vi.mock("./value.js");',
        'vi.mock("./value.js", {spy: true});',
        'vi.mock(import("./value.js"), async original => ({...await original(), read: vi.fn()}));',
        '// mock-isolation: real module boots a database\nvi.mock("./value.js", () => ({read: vi.fn()}));',
        'const factory = async () => ({...await vi.importActual("./value.js")}); vi.mock("./value.js",factory);',
        'vi.mock("third-party", () => ({read: vi.fn()}));',
      ].map((source): [string, number] => [source, 0]),
    ];
    using parser = createNativeTypeScriptParser();
    const syntax = parser.parseSourceFiles(
      cases.map(([text], index) => ({ fileName: `fixture-${index}.ts`, text })),
    );
    syntax.forEach((file, index) => {
      expect(
        scanClosedMockFactories(file, (specifier) =>
          specifier.startsWith(".") ? [specifier] : [],
        ),
        cases[index]![0],
      ).toHaveLength(cases[index]![1]);
    });
  });

  it("blocks new exact sites and baseline expansion, honors the index, and only prunes debt", () => {
    const root = temporary.make("openclaw-mock-exports-");
    const write = (file: string, text: string) => fs.writeFileSync(file, text);
    for (const dir of ["config", "src", "test"]) {
      fs.mkdirSync(path.join(root, dir));
    }
    const baseline = path.join(root, "config/test-mock-exports-baseline.txt");
    const readBaseline = () => fs.readFileSync(baseline, "utf8");
    const entries = (text: string) => text.split("\n").filter((line) => line.startsWith("["));
    const file = path.join(root, "test/example.test.ts");
    const manifest = JSON.stringify({ name: "example", exports: { "./value": "./src/value.ts" } });
    write(path.join(root, "package.json"), manifest);
    write(path.join(root, "src/value.ts"), "export const read = () => 1;");
    const original = 'vi.mock("example/value", () => ({ read: vi.fn() }));\n';
    write(file, original);
    const indirectFile = path.join(root, "test/indirect.test.ts");
    const indirect = [
      'const factory = () => ({read: vi.fn()}); vi.mock("example/value", factory);',
      'let mutableFactory = () => ({mutableRead: vi.fn()}); vi.doMock("example/value", mutableFactory);',
      'let assignedFactory; const replacement = () => ({assignedRead: vi.fn()}); assignedFactory = replacement; vi.doMock("example/value", assignedFactory);',
    ].join("\n");
    write(indirectFile, indirect);
    git(root, "init");
    git(root, "add", ".");
    git(root, "commit", "-m", "initial source");
    git(root, "tag", "before-baseline");
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(main(root, ["--base", "HEAD", "--prune"])).toBe(0);
    git(root, "add", ".");
    git(root, "commit", "-m", "initial approved baseline");
    const approved = readBaseline();
    expect(main(root, ["--base", "HEAD"])).toBe(0);
    for (const property of ["read", "mutableRead", "assignedRead"]) {
      write(indirectFile, indirect.replace(`${property}: vi.fn()`, "replacement: vi.fn()"));
      expect(main(root, ["--base", "HEAD"])).toBe(1);
    }
    write(indirectFile, indirect + "\nmutableFactory = () => ({replacement: vi.fn()});");
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    write(indirectFile, indirect);

    write(file, original.replace("read: vi.fn()", "\n  read: /* formatting */ vi.fn()\n"));
    expect(main(root, ["--base", "HEAD"])).toBe(0);
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
    vi.stubEnv("GITHUB_BASE_REF", "main");
    vi.stubEnv("GITHUB_STEP_SUMMARY", undefined);
    write(file, original + original);
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    expect(main(root, ["--base", "HEAD", "--prune"])).toBe(1);
    expect(main(root, ["--base", "before-baseline", "--prune"])).toBe(1);
    expect(readBaseline()).toBe(approved);
    git(root, "add", ".");
    write(file, original);
    write(path.join(root, "package.json"), JSON.stringify({ name: "example", exports: {} }));
    errors.length = 0;
    expect(main(root, ["--base", "HEAD", "--staged"])).toBe(1);
    expect(errors.join("\n")).toContain("test/example.test.ts:2: example/value");
    write(path.join(root, "package.json"), manifest);
    git(root, "add", ".");

    const alternate = path.join(root, "src/alternate.ts");
    write(alternate, "export const read = () => 2;");
    write(
      path.join(root, "package.json"),
      JSON.stringify({ name: "example", exports: { "./value": "./src/alternate.ts" } }),
    );
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    write(path.join(root, "package.json"), manifest);
    fs.rmSync(alternate);

    const other = path.join(root, "test/new.test.ts");
    write(other, original);
    const entry = entries(approved)[0]!;
    fs.appendFileSync(
      baseline,
      entry.replace('"test/example.test.ts"', '"test/new.test.ts"') + "\n",
    );
    errors.length = 0;
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    expect(errors.join("\n")).toContain("baseline may only shrink");
    expect(main(root, ["--base", "HEAD", "--prune"])).toBe(1);
    expect(main(root, ["--base", "before-baseline"])).toBe(1);

    fs.rmSync(other);
    fs.rmSync(indirectFile);
    write(baseline, approved);
    write(file, "// mock-isolation: preserve a database-free fixture\n" + original);
    expect(main(root, ["--base", "HEAD"])).toBe(1);
    expect(main(root, ["--base", "HEAD", "--prune"])).toBe(0);
    expect(entries(readBaseline())).toEqual([]);
    expect(main(root, ["--base", "HEAD"])).toBe(0);
    write(
      file,
      'vi.mock("example/value", async () => ({...await vi.importActual("../src/value.js")}));',
    );
    expect(main(root, ["--base", "HEAD"])).toBe(0);

    const spyOnly = path.join(root, "test/spy-only.test.ts");
    write(spyOnly, "const fn = vi.fn(); expect(fn.mock.calls).toEqual([]);\n");
    expect(main(root, ["--base", "HEAD"])).toBe(0);

    for (const variant of [
      'vi\n  .mock("example/value", () => ({ read: vi.fn() }));\n',
      'vi./* keep */mock("example/value", () => ({ read: vi.fn() }));\n',
      'vi.mock<Record<string, unknown>>("example/value", () => ({ read: vi.fn() }));\n',
      'vi.doMock("example/value", () => ({ read: vi.fn() }));\n',
    ]) {
      write(spyOnly, variant);
      expect(main(root, ["--base", "HEAD"])).toBe(1);
    }
    fs.rmSync(spyOnly);
    expect(main(root, ["--base", "HEAD"])).toBe(0);
  });
});
