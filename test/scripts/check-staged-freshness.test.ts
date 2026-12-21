import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { selectStagedFreshnessChecks } from "../../scripts/pre-commit/check-staged-freshness.mts";
import { createScriptTestHarness } from "./test-helpers.js";
import { createToolingDependencyFixture } from "./tooling-dependencies.test-support.mts";

const { createTempDir } = createScriptTestHarness();

const scripts = (paths: string[]) => selectStagedFreshnessChecks(paths).map(({ script }) => script);

describe("selectStagedFreshnessChecks", () => {
  it.each([
    {
      name: "native app i18n inventory",
      trigger: "apps/android/gradle/libs.versions.toml",
      entrypoint: "scripts/native-app-i18n.ts",
      script: "native:i18n:verify",
      args: ["verify"],
      fix: "pnpm native:i18n:baseline from an independently installed checkout of this branch",
    },
    {
      name: "config docs baseline",
      trigger: "extensions/example/openclaw.plugin.json",
      entrypoint: "scripts/generate-config-doc-baseline.ts",
      script: "config:docs:check",
      args: ["--check", "--staged"],
      fix: "pnpm config:docs:gen",
    },
    {
      name: "protocol generated models",
      trigger: "packages/gateway-protocol/src/schema/logs-chat.ts",
      entrypoint: "scripts/check-protocol.mts",
      script: "protocol:check",
      args: [],
      fix: "pnpm protocol:gen:swift && pnpm protocol:gen:kotlin",
    },
  ])(
    "qualifies $name tooling without using the package-script loader or linking it",
    ({ name, trigger, entrypoint, script: packageScript, args, fix }) => {
      const root = createTempDir("openclaw-hook-qualified-check-");
      const fixture = createToolingDependencyFixture(root);
      mkdirSync(path.dirname(path.join(fixture.checkout, trigger)), { recursive: true });
      writeFileSync(
        path.join(fixture.checkout, trigger),
        trigger.endsWith(".toml") ? "[versions]\n" : "{}\n",
      );
      writeFileSync(
        path.join(fixture.checkout, entrypoint),
        `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import value from "fixture-pkg";
assert.equal(value, "qualified");
assert.equal(createRequire(import.meta.url)("fixture-pkg").default, "qualified");
assert.equal(process.env.TOOLING_FIXTURE_PRELOADED, "1");
assert.equal(process.env.TSX_DISABLE_CACHE, "1");
assert.equal(process.versions.bun, undefined);
console.warn("Warning: committed count differs");
console.log("successful check output");
writeFileSync("checker-args", JSON.stringify(process.argv.slice(2)));
`,
      );
      const manifest = path.join(fixture.checkout, "package.json");
      writeFileSync(
        manifest,
        JSON.stringify({
          ...JSON.parse(readFileSync(manifest, "utf8")),
          scripts: { [packageScript]: "node missing-legacy-loader.mjs" },
        }),
      );
      execFileSync("git", ["add", trigger], {
        cwd: fixture.checkout,
      });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_OPTIONS: "",
        NODE_PATH: "",
        OPENCLAW_PR_TOOLING_ROOT: fixture.tooling,
      };
      for (const key of [
        "PNPM_CONFIG_MODULES_DIR",
        "pnpm_config_modules_dir",
        "npm_config_modules_dir",
        "OPENCLAW_PR_GIT",
      ]) {
        delete env[key];
      }
      const script = path.resolve(
        import.meta.dirname,
        "../../scripts/pre-commit/check-staged-freshness.mts",
      );
      const run = () =>
        spawnSync(process.execPath, [script], {
          cwd: fixture.checkout,
          env,
          encoding: "utf8",
        });
      const result = run();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stderr).toContain("Warning: committed count differs");
      expect(result.stderr).not.toContain("successful check output");
      expect(JSON.parse(readFileSync(path.join(fixture.checkout, "checker-args"), "utf8"))).toEqual(
        args,
      );
      expect(existsSync(path.join(fixture.checkout, "node_modules"))).toBe(false);

      fixture.writePackage(
        "fixture-pkg",
        'throw new Error("STALE PACKAGE EXECUTED");',
        "0.0.0-stale",
      );
      const rejected = run();
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain("requires 1.0.0");
      expect(rejected.stderr).toContain(`${name} failed`);
      expect(rejected.stderr).toContain(fix);
      expect(rejected.stdout + rejected.stderr).not.toContain("STALE PACKAGE EXECUTED");
      expect(existsSync(path.join(fixture.checkout, "node_modules"))).toBe(false);
    },
  );

  it.each([
    [0, "docs/proof with spaces.md"],
    [7, "docs/proof with spaces.md"],
    [0, "docs/proof & metadata.md"],
  ] as const)("executes package-script checks (status=%s, path=%s)", (exitCode, docPath) => {
    const root = createTempDir("openclaw-hook-pnpm-");
    mkdirSync(path.join(root, "docs"));
    writeFileSync(path.join(root, docPath), "# Proof\n");
    writeFileSync(
      path.join(root, "lint-fixture.cjs"),
      `require('node:fs').writeFileSync('lint-ran', JSON.stringify(process.argv.slice(2))); process.exit(${exitCode});`,
    );
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        scripts: {
          "lint:docs": 'node "lint-fixture.cjs"',
        },
      }),
    );
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["add", docPath], { cwd: root });
    const script = path.resolve(
      import.meta.dirname,
      "../../scripts/pre-commit/check-staged-freshness.mts",
    );
    const result = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8" });
    if (process.platform === "win32" && docPath.includes("&")) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("unsafe Windows cmd.exe argument");
      expect(existsSync(path.join(root, "lint-ran"))).toBe(false);
      return;
    }
    expect(result.status, result.stdout + result.stderr).toBe(exitCode ? 1 : 0);
    expect(JSON.parse(readFileSync(path.join(root, "lint-ran"), "utf8"))).toEqual([
      "--no-globs",
      docPath,
    ]);
    if (exitCode) {
      expect(result.stderr).toContain("docs markdown lint failed");
    }
  });

  it.each([
    [["docs/install/docker.md"], "lint:docs"],
    [["packages/gateway-protocol/src/schema/logs-chat.ts"], "protocol:check"],
    [
      ["apps/android/app/src/main/java/ai/openclaw/app/voice/TalkModeManager.kt"],
      "native:i18n:verify",
    ],
    [["extensions/x/openclaw.plugin.json"], "config:docs:check"],
    [["src/gateway/AGENTS.md"], "check:agents-md-size"],
  ])("selects the CI-owned check for %j", (paths, script) => {
    expect(scripts(paths)).toContain(script);
  });

  it("adds no work for paths no freshness check owns", () => {
    expect(scripts(["docs/missing-page.md", "src/runtime.ts"])).toEqual([]);
  });
});
