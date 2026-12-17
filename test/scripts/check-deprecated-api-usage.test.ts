import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { createScriptTestHarness } from "./test-helpers.js";
import { writeFixtureFiles } from "./z0632-fixtures.test-support.js";

const { createTempDir } = createScriptTestHarness();
const inbound = "openclaw/plugin-sdk/inbound-reply-dispatch";

it("scans overlapping roots once and reports violations in rule/root order", () => {
  const root = fs.realpathSync(createTempDir("deprecated-guard-"));
  const preload = path.join(root, "account-source-io.mjs");
  writeFixtureFiles(root, {
    "src/a.ts": `import { x } from "${inbound}";\nimport { y } from "@${inbound}";\ndeliverOutboundPayloads();`,
    "extensions/probe/a.ts": `export { x } from "${inbound}";\ndeliverOutboundPayloads();`,
    "packages/a.ts": `import { x } from "openclaw/plugin-sdk/agent-media-payload";\ndeliverOutboundPayloads();`,
    "src/infra/outbound/deliver.ts": "deliverOutboundPayloads();",
    "src/a.test.ts": "deliverOutboundPayloads();",
    "account-source-io.mjs": `import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const seen = new Set();
for (const method of ["readFileSync", "readdirSync"]) {
  const original = fs[method];
  fs[method] = function (file, ...args) {
    const relative = typeof file === "string" ? path.relative(process.cwd(), file).split(path.sep).join("/") : "";
    if (/^(src|extensions|packages)(\\/|$)/.test(relative)) {
      const key = method + ":" + relative;
      if (seen.has(key)) throw new Error("Repeated source I/O: " + key);
      seen.add(key);
    }
    return original.call(this, file, ...args);
  };
}
syncBuiltinESMExports();
`,
  });
  const rules = [
    "message-api",
    "facade-internal-imports",
    "extension-plugin-sdk-compat-subpaths",
    "plugin-sdk-compat-subpaths",
  ];
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(preload).href,
      fileURLToPath(new URL("../../scripts/check-deprecated-api-usage.mts", import.meta.url)),
      ...rules.map((id) => `--rule=${id}`),
    ],
    { cwd: root, encoding: "utf8" },
  );
  expect(result).toMatchObject({ status: 1, stdout: "" });
  const locations = [...result.stderr.matchAll(/^- ([^:]+): ([^:]+:\d+): /gm)].map(
    ([, rule, location]) => `${rule}: ${location}`,
  );
  expect(locations).toEqual([
    ...["src/a.ts:1", "src/a.ts:2", "packages/a.ts:1"].map(
      (file) => `plugin-sdk-compat-subpaths: ${file}`,
    ),
    "extension-plugin-sdk-compat-subpaths: extensions/probe/a.ts:1",
    ...["src/a.ts:1", "src/a.ts:2", "extensions/probe/a.ts:1"].map(
      (file) => `facade-internal-imports: ${file}`,
    ),
    ...["src/a.ts:3", "extensions/probe/a.ts:2", "packages/a.ts:2"].map(
      (file) => `message-api: ${file}`,
    ),
  ]);
});

it("reports SDK import syntax without widening the public bans", () => {
  const root = fs.realpathSync(createTempDir("deprecated-report-"));
  const sdk = "openclaw/plugin-sdk/agent-runtime";
  writeFixtureFiles(root, {
    "extensions/probe/usage.ts": [
      `import type { A } from "${sdk}";`,
      `import { type B } from "@${sdk}.js";`,
      `export { type C } from "${sdk}";`,
      `type D = import("${sdk}").D;`,
      `import type E = require("${sdk}");`,
      `import { type F, g } from "${sdk}";`,
      `export * from "${sdk}";`,
      `void import("${sdk}");`,
      `require("${sdk}");`,
      `// import "${sdk}";`,
      `const text = 'require("${sdk}")';`,
      `import "${sdk}-extra";`,
    ].join("\n"),
    "extensions/probe/escaped.ts": String.raw`import "openclaw/plugin-sdk/agent\u002druntime";`,
    "src/ignored.test.ts": `import "${sdk}";`,
  });
  const run = () =>
    spawnSync(
      process.execPath,
      [
        "--import",
        new URL("../../scripts/tsx.mjs", import.meta.url).href,
        fileURLToPath(new URL("../../scripts/check-deprecated-api-usage.mts", import.meta.url)),
        "--report-sdk-imports",
        "--rule=plugin-sdk-compat-subpaths",
        "--rule=extension-plugin-sdk-compat-subpaths",
      ],
      { cwd: root, encoding: "utf8" },
    );
  const result = run();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(`${sdk} removal-pending advisory value=5 type=5`);
  expect(result.stdout).toContain(`${inbound} deprecated restricted value=0 type=0`);
  expect(result.stdout).toContain(`extensions/probe/usage.ts:4 type ${sdk}`);
  expect(result.stdout).toContain(`extensions/probe/usage.ts:6 value ${sdk}`);
  expect(result.stdout).toContain(`extensions/probe/escaped.ts:1 value ${sdk}`);

  const referencesBeyondPipeBuffer = 8192;
  writeFixtureFiles(root, {
    "packages/banned.ts": `import "${inbound}";`,
    "packages/bulk.ts": `import "${sdk}";\n`.repeat(referencesBeyondPipeBuffer),
  });
  const failed = run();
  expect(failed.status).toBe(1);
  expect(failed.stdout.match(/^packages\/bulk\.ts:/gm)).toHaveLength(referencesBeyondPipeBuffer);
  expect(failed.stdout).not.toContain("guard passed");
  expect(failed.stdout).toContain(`${inbound} deprecated restricted value=1 type=0`);
  expect(failed.stderr).toContain("plugin-sdk-compat-subpaths: packages/banned.ts:1");
});
