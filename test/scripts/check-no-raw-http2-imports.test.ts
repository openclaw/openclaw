import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { createCommandTest } from "../helpers/command-fixture.js";

const it = createCommandTest();
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

it("skips unrelated source scans while preserving HTTP/2 import diagnostics and exclusions", async ({
  command,
}) => {
  const root = command.createTempDir("openclaw-http2-guard-");
  const sources = {
    "src/unrelated.ts": '// unrelated-scan-marker\nexport const protocol = "https";',
    "src/static.ts": '\nimport { connect } from "node:http2";',
    "src/reexport.ts": '\nexport { connect } from "http2";',
    "extensions/example/dynamic.ts": '\nawait import("node:http2");',
    "extensions/example/required.cts": '\nrequire("http2");',
    "src/infra/push-apns-http2.ts": 'import { connect } from "node:http2";',
    "src/fixture.test.ts": 'import { connect } from "node:http2";',
    "src/test/fixture.ts": 'require("http2");',
    "extensions/example/test-fixtures/fixture.ts": 'require("http2");',
    "src/comment.ts": '// http2 is mentioned without an import.\nexport const protocol = "https";',
  };
  for (const [file, source] of Object.entries(sources)) {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, source);
  }
  const observer = `
    const matchAll = String.prototype.matchAll;
    let scans = 0;
    String.prototype.matchAll = function (pattern) {
      if (this.includes("unrelated-scan-marker")) scans += 1;
      return Reflect.apply(matchAll, this, [pattern]);
    };
    process.once("exit", () => process.stdout.write("unrelated-scans:" + scans + "\\n"));
  `;
  const run = () =>
    command.run(
      resolveTestNodeExecPath(),
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(observer)}`,
        "--import",
        new URL("../../scripts/tsx.mjs", import.meta.url).href,
        path.join(repoRoot, "scripts/check-no-raw-http2-imports.mts"),
      ],
      { cwd: root, env: { ...process.env, NODE_OPTIONS: "" } },
    );

  const rejected = await run();
  expect(rejected.error).toBeUndefined();
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toBe(
    "Raw node:http2 imports are only allowed in src/infra/push-apns-http2.ts.\n" +
      "- extensions/example/dynamic.ts:2 imports node:http2\n" +
      "- extensions/example/required.cts:2 imports http2\n" +
      "- src/reexport.ts:2 imports http2\n" +
      "- src/static.ts:2 imports node:http2\n" +
      "Use connectApnsHttp2Session() so APNs HTTP/2 honors managed proxy policy.\n",
  );
  expect(rejected.stdout).toBe("unrelated-scans:0\n");

  for (const file of [
    "src/static.ts",
    "src/reexport.ts",
    "extensions/example/dynamic.ts",
    "extensions/example/required.cts",
  ]) {
    unlinkSync(path.join(root, file));
  }
  const accepted = await run();
  expect(accepted.error).toBeUndefined();
  expect(accepted.status).toBe(0);
  expect(accepted.stderr).toBe("");
  expect(accepted.stdout).toBe(
    "OK: raw node:http2 imports stay behind the APNs proxy wrapper.\nunrelated-scans:0\n",
  );
});
