import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { writeFixtureFiles } from "./z0632-fixtures.test-support.js";

const fixtures = createFixtureLifetime();
afterEach(() => fixtures.cleanup());

it("enforces account scope through the CLI for literal and escaped calls", async ({ signal }) => {
  await fixtures.run(async () => {
    const root = fixtures.createTempDir("pairing-account-scope-");
    for (const file of [
      "scripts/check-pairing-account-scope.mts",
      "scripts/lib/pairing-guard-context.mts",
      "scripts/lib/native-typescript.mts",
      "scripts/lib/local-check-runtime.mts",
      "scripts/lib/repo-root.mjs",
      "scripts/lib/direct-run.mjs",
      "scripts/lib/ts-guard-utils.mts",
    ]) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.resolve(file), target);
    }
    fs.symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
    const read = 'readChannelAllowFromStore("telegram", "user");';
    const escaped = String.raw`readChannelAllowFromSt\u006fre("telegram", "user");
upsertChannelPairingRequ\u0065st({ channel: "telegram" });
\u{72}eadChannelAllowFromStore("telegram", "user");
upsertChannelPairing\u{52}equest({ channel: "telegram" });`;
    expect(escaped).not.toContain("readChannelAllowFromStore");
    expect(escaped).not.toContain("upsertChannelPairingRequest");
    writeFixtureFiles(root, {
      "package.json": JSON.stringify({ type: "module" }),
      "pnpm-workspace.yaml": "packages: []\n",
      "src/bad.ts": [
        read,
        'readChannelAllowFromStore("telegram", "user", null);',
        'upsertChannelPairingRequest({ channel: "telegram" });',
        "upsertChannelPairingRequest({ accountId: undefined });",
        "upsertChannelPairingRequest({ accountId: null });",
        "upsertChannelPairingRequest(undefined);",
      ].join("\n"),
      "src/escaped.ts": escaped,
      "src/good.ts":
        'readChannelAllowFromStore("telegram", "user", "work"); const accountId = "work"; upsertChannelPairingRequest({ accountId });',
      "src/ignored.test.ts": read,
      "src/unrelated.ts": "export const unrelated = () => 1;",
      "extensions/example/edge.test-support.ts": read,
    });
    const run = () =>
      runNodeScript(
        [
          "--import",
          path.resolve("scripts/tsx.mjs"),
          path.join(root, "scripts/check-pairing-account-scope.mts"),
        ],
        process.env,
        undefined,
        { cwd: root, signal, requireProcessTreeExit: process.platform !== "win32" },
      );
    const rejected = await run();
    expect(rejected.error).toBeUndefined();
    expect(rejected.status, rejected.stderr).toBe(1);
    const readReason = "readChannelAllowFromStore call must pass explicit accountId as 3rd arg";
    const upsertReason = "upsertChannelPairingRequest call must include accountId in params";
    const at = (file: string, line: number, reason: string) =>
      `- ${path.join(...file.split("/"))}:${line} (${reason})`;
    expect(
      rejected.stderr
        .split(/\r?\n/)
        .filter((line) => line.startsWith("- "))
        .toSorted(),
    ).toEqual(
      [
        at("src/bad.ts", 1, readReason),
        at("src/bad.ts", 2, readReason),
        ...[3, 4, 5, 6].map((line) => at("src/bad.ts", line, upsertReason)),
        at("src/escaped.ts", 1, readReason),
        at("src/escaped.ts", 2, upsertReason),
        at("src/escaped.ts", 3, readReason),
        at("src/escaped.ts", 4, upsertReason),
        at("extensions/example/edge.test-support.ts", 1, readReason),
      ].toSorted(),
    );
    writeFixtureFiles(root, {
      "src/bad.ts": "export {};",
      "src/escaped.ts": "export {};",
      "extensions/example/edge.test-support.ts": "export {};",
    });
    expect(await run()).toMatchObject({ error: undefined, status: 0, stdout: "", stderr: "" });
  });
});
