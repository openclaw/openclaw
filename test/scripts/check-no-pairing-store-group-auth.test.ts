import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFixtureLifetime } from "../helpers/fixture-lifetime.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { writeFixtureFiles } from "./z0632-fixtures.test-support.js";

const fixtures = createFixtureLifetime();
afterEach(() => fixtures.cleanup());

it("retains group-auth diagnostics and exemptions through the CLI", async ({ signal }) => {
  await fixtures.run(async () => {
    const root = fixtures.createTempDir("pairing-group-auth-");
    for (const file of [
      "scripts/check-no-pairing-store-group-auth.mts",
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
    const forbidden = "const groupAllowed = storeAllowList;";
    const exemptions = [
      "src/channels/message-access/legacy-policy.ts",
      "src/channels/allow-from.ts",
      "src/security/fix.ts",
      "src/security/audit-channel.ts",
    ];
    const escaped = String.raw`const groupAllow = \u0073toreAllowFrom;
const groupSender = readSt\u{6f}reAllowFromForDmPolicy();
const config = { "\x67roupAllowFrom": \u0073toreAllowFrom };`;
    expect(escaped).not.toMatch(/storeAllowFrom|storeAllowList|readStoreAllowFromForDmPolicy/i);
    writeFixtureFiles(root, {
      "package.json": JSON.stringify({ type: "module" }),
      "pnpm-workspace.yaml": "packages: []\n",
      "src/bad.ts": [
        "const groupAllowFrom = storeAllowFrom;",
        "const config = { groupAllowed: storedAllowFrom };",
        'const groupAuth = readChannelAllowFromStore("x");',
        'const groupSender = api.readChannelAllowFromStoreSync("x");',
        "normalizeAllowFromWithStore({ storeAllowFrom: storeAllowList, allowFrom: groupAllowFrom });",
      ].join("\n"),
      "src/case.ts": "const GROUPALLOWFROM = STOREALLOWFROM;",
      "src/escaped.ts": escaped,
      "src/hex-property.ts": String.raw`const config = { "\x67roupAllowed": storeAllowList };`,
      "src/good.ts": [
        "resolveEffectiveAllowFromLists",
        "resolveDmGroupAccessWithLists",
        "resolveMattermostEffectiveAllowFromLists",
        "resolveIrcEffectiveAllowlists",
      ]
        .map((name, index) => `const groupAuth${index} = ${name}({ storeAllowFrom });`)
        .join("\n"),
      "src/ignored.test.ts": forbidden,
      "src/unrelated.ts": String.raw`export const text = "\n"; const pattern = /\d+/;`,
      "extensions/example/edge.test-support.ts": forbidden,
      ...Object.fromEntries(exemptions.map((file) => [file, forbidden])),
    });
    const run = () =>
      runNodeScript(
        [
          "--import",
          path.resolve("scripts/tsx.mjs"),
          path.join(root, "scripts/check-no-pairing-store-group-auth.mts"),
        ],
        process.env,
        undefined,
        { cwd: root, signal, requireProcessTreeExit: process.platform !== "win32" },
      );
    const rejected = await run();
    expect(rejected.error).toBeUndefined();
    expect(rejected.status, rejected.stderr).toBe(1);
    const at = (file: string, line: number, reason: string) =>
      `- ${path.join(...file.split("/"))}:${line} (${reason})`;
    const variable = (name: string) =>
      `group-scoped variable "${name}" references pairing-store identifiers`;
    const property = (name: string) =>
      `group-scoped property "${name}" references pairing-store identifiers`;
    expect(
      rejected.stderr
        .split(/\r?\n/)
        .filter((line) => line.startsWith("- "))
        .toSorted(),
    ).toEqual(
      [
        at("src/bad.ts", 1, variable("groupAllowFrom")),
        at("src/bad.ts", 2, property("groupAllowed")),
        at("src/bad.ts", 3, variable("groupAuth")),
        at("src/bad.ts", 4, variable("groupSender")),
        at(
          "src/bad.ts",
          5,
          "group allowlist uses normalizeAllowFromWithStore(...) with pairing-store entries",
        ),
        at("src/case.ts", 1, variable("GROUPALLOWFROM")),
        at("src/escaped.ts", 1, variable("groupAllow")),
        at("src/escaped.ts", 2, variable("groupSender")),
        at("src/escaped.ts", 3, property("groupAllowFrom")),
        at("src/hex-property.ts", 1, property("groupAllowed")),
        at("extensions/example/edge.test-support.ts", 1, variable("groupAllowed")),
      ].toSorted(),
    );
    expect(rejected.stderr).toContain("Group auth must be composed via shared resolvers");
    writeFixtureFiles(
      root,
      Object.fromEntries(
        [
          "src/bad.ts",
          "src/case.ts",
          "src/escaped.ts",
          "src/hex-property.ts",
          "extensions/example/edge.test-support.ts",
        ].map((file) => [file, "export {}; "]),
      ),
    );
    expect(await run()).toMatchObject({ error: undefined, status: 0, stdout: "", stderr: "" });
  });
});
