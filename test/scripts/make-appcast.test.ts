import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const scriptPath = "scripts/make_appcast.sh";
const runtimeManifestPath =
  "OpenClaw.app/Contents/Resources/runtime/lib/node_modules/openclaw/package.json";
const releasedManifest = JSON.stringify({
  name: "openclaw",
  openclaw: { schemaVersions: { state: 42, agent: 48 } },
});

type AppcastRun = {
  version?: string;
  manifest?: string;
  previousFeed?: string;
  generatedItem?: (version: string) => string;
  generator?: "env" | "host-build" | "path";
  prepare?: (at: (name: string) => string) => void;
};

const signedItem = (version: string) =>
  `<item><sparkle:shortVersionString>${version}</sparkle:shortVersionString><enclosure sparkle:edSignature="fixture-signature" /></item>`;

async function runAppcast(options: AppcastRun = {}) {
  const version = options.version ?? "2026.8.2";
  const root = tempDirs.make("openclaw-appcast-");
  const at = (name: string) => path.join(root, name);
  mkdirSync(at("scripts"));
  const executable = (name: string, body: string) => {
    mkdirSync(path.dirname(at(name)), { recursive: true });
    writeFileSync(at(name), body, { mode: 0o755 });
  };
  copyFileSync(scriptPath, at("scripts/make_appcast.sh"));
  executable("scripts/changelog-to-html.sh", "#!/bin/sh\necho '<p>Release notes</p>'\n");
  const zip = at(`OpenClaw-${version}.zip`);
  const archive = new JSZip();
  archive.file("OpenClaw.app/Contents/Info.plist", "fixture plist");
  if (options.manifest !== undefined) {
    archive.file(runtimeManifestPath, options.manifest);
  }
  writeFileSync(zip, await archive.generateAsync({ type: "nodebuffer" }));
  writeFileSync(at("appcast.xml"), options.previousFeed ?? "previous feed");
  const item = (options.generatedItem ?? signedItem)(version);
  const generator = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(at("arguments.json"))}, JSON.stringify({ tool: __filename, args }));
// Sparkle names the feed after the app's SUFeedURL basename unless -o pins it.
const output = args.includes("-o") ? args[args.indexOf("-o") + 1] : path.join(args.at(-1), "appcast-arm64.xml");
const previous = fs.existsSync(output) ? fs.readFileSync(output, "utf8") : "";
const kept = previous.startsWith("<rss") ? previous.replace(/<\\/channel><\\/rss>$/u, "") : "<rss><channel>";
fs.writeFileSync(output, kept + ${JSON.stringify(item)} + "</channel></rss>");
`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SPARKLE_PRIVATE_KEY_FILE: at("unused-fixture-key"),
    SPARKLE_RELEASE_VERSION: version,
    KEEP_SPARKLE_NOTES: "0",
  };
  delete env.SPARKLE_GENERATE_APPCAST;
  if ((options.generator ?? "env") === "env") {
    executable("generate-appcast", generator);
    env.SPARKLE_GENERATE_APPCAST = at("generate-appcast");
  } else {
    const hostArch = spawnSync("uname", ["-m"], { encoding: "utf8" }).stdout.trim();
    executable("path-bin/generate_appcast", generator);
    env.PATH = `${at("path-bin")}:${process.env.PATH ?? ""}`;
    if (options.generator === "host-build") {
      executable(
        `apps/macos/.build/${hostArch}/artifacts/sparkle/Sparkle/bin/generate_appcast`,
        generator,
      );
    }
  }
  options.prepare?.(at);
  const result = spawnSync("/bin/bash", [at("scripts/make_appcast.sh"), zip], {
    encoding: "utf8",
    env,
  });
  const invocation = existsSync(at("arguments.json"))
    ? (JSON.parse(readFileSync(at("arguments.json"), "utf8")) as { tool: string; args: string[] })
    : undefined;
  return { at, result, invocation, readFeed: () => readFileSync(at("appcast.xml"), "utf8") };
}

it.skipIf(process.platform === "win32").each([
  ["2026.8.2", undefined],
  ["2026.8.2-beta.1", "beta"],
  ["2026.8.2.beta.1", "beta"],
  ["2026.8.33", "extended-stable"],
  ["2026.8.2-alpha.1", "refused"],
])("generates the correct Sparkle channel for %s with system Bash", async (version, channel) => {
  const { at, result, invocation, readFeed } = await runAppcast({
    version,
    manifest: releasedManifest,
  });
  if (channel === "refused") {
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Alpha releases do not ship via Sparkle");
    expect(invocation).toBeUndefined();
    expect(readFeed()).toBe("previous feed");
    return;
  }
  expect(result.status, result.stderr).toBe(0);
  const args = invocation?.args ?? [];
  expect(args).toContain("--embed-release-notes");
  expect(args.includes("--channel")).toBe(Boolean(channel));
  if (channel) {
    expect(args[args.indexOf("--channel") + 1]).toBe(channel);
  }
  expect(args).not.toContain("");
  expect(args[args.indexOf("-o") + 1]).toBe(path.join(args.at(-1) ?? "", "appcast.xml"));
  expect(readFeed()).toContain(
    `<sparkle:shortVersionString>${version}</sparkle:shortVersionString>`,
  );
  expect(existsSync(at(`OpenClaw-${version}.html`))).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "stamps the packaged runtime's schema versions on the new release only",
  async () => {
    const previousFeed =
      '<rss><channel><item><sparkle:shortVersionString>2026.8.1</sparkle:shortVersionString><enclosure sparkle:edSignature="old" /></item></channel></rss>';
    const { result, readFeed } = await runAppcast({
      manifest: releasedManifest,
      previousFeed,
      generatedItem: (version) =>
        `<item>
            <sparkle:shortVersionString>${version}</sparkle:shortVersionString>
            <openclaw:stateSchemaVersion>1</openclaw:stateSchemaVersion>
            <description><![CDATA[<p>Costs $& and $' stay literal.</p>]]></description>
            <enclosure sparkle:edSignature="fixture-signature" />
        </item>`,
    });

    expect(result.status, result.stderr).toBe(0);
    const feed = readFeed();
    expect(feed).toMatch(/^<rss xmlns:openclaw="[^"]+">/u);
    expect(feed).toContain(
      '<sparkle:shortVersionString>2026.8.1</sparkle:shortVersionString><enclosure sparkle:edSignature="old" /></item>',
    );
    expect(feed).toContain(
      `            <sparkle:shortVersionString>2026.8.2</sparkle:shortVersionString>
            <openclaw:stateSchemaVersion>42</openclaw:stateSchemaVersion>
            <openclaw:agentSchemaVersion>48</openclaw:agentSchemaVersion>
            <description><![CDATA[<p>Costs $& and $' stay literal.</p>]]></description>`,
    );
    expect(feed.match(/<openclaw:stateSchemaVersion>/gu)).toHaveLength(1);
  },
);

it.skipIf(process.platform === "win32").each([
  ["has no runtime manifest", undefined, "Could not read"],
  [
    "omits the agent schema",
    JSON.stringify({ openclaw: { schemaVersions: { state: 42 } } }),
    "does not declare openclaw.schemaVersions.agent",
  ],
  [
    "declares a non-integer schema",
    JSON.stringify({ openclaw: { schemaVersions: { state: 42, agent: "48" } } }),
    "does not declare openclaw.schemaVersions.agent",
  ],
])("keeps the published feed when the packaged app %s", async (_case, manifest, message) => {
  const { result, readFeed } = await runAppcast({ manifest });

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(message);
  expect(readFeed()).toBe("previous feed");
});

it.skipIf(process.platform === "win32")(
  "keeps the published feed when the new release is unsigned",
  async () => {
    const { result, readFeed } = await runAppcast({
      manifest: releasedManifest,
      generatedItem: (version) =>
        `<item><sparkle:shortVersionString>${version}</sparkle:shortVersionString><enclosure /></item>`,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is missing sparkle:edSignature");
    expect(readFeed()).toBe("previous feed");
  },
);

it.skipIf(process.platform === "win32").each([
  ["host-build", "/apps/macos/.build/"],
  ["path", "/path-bin/generate_appcast"],
] as const)("finds generate_appcast from %s", async (generator, toolPath) => {
  const { result, invocation } = await runAppcast({ manifest: releasedManifest, generator });

  expect(result.status, result.stderr).toBe(0);
  expect(invocation?.tool).toContain(toolPath);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "fails without an unbound-variable error before release notes exist",
  async () => {
    const { result, at } = await runAppcast({
      manifest: releasedManifest,
      prepare: (file) => chmodSync(file("appcast.xml"), 0o000),
    });
    chmodSync(at("appcast.xml"), 0o644);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Permission denied");
    expect(result.stderr).not.toContain("unbound variable");
  },
);
