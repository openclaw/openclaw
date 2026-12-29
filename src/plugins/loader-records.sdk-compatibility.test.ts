import { execFileSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { VERSION } from "../version.js";
import { createPluginRecord, recordPluginError } from "./loader-records.js";
import { writeArtifact, writeArtifacts } from "./public-surface.test-support.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";

const tempDirs = createTempDirTracker();
afterAll(() => tempDirs.cleanup());
const importProbe =
  'try { await import(process.argv[1]); console.log("null"); } catch (error) { console.log(JSON.stringify({name:error.name,message:error.message,code:error.code})); }';

function probeImport(nestedSdk: boolean) {
  const project = tempDirs.make("openclaw-sdk-skew-");
  const packageName = nestedSdk ? "@fixture/third-party" : "@openclaw/whatsapp";
  const rootDir = path.join(project, "node_modules", packageName);
  const sdkRoot = path.join(nestedSdk ? rootDir : project, "node_modules", "openclaw");
  const seam = `openclaw/plugin-sdk/${nestedSdk ? "channel-runtime" : "agent-harness-runtime"}`;
  writeArtifacts(sdkRoot, {
    "package.json": {
      exports: nestedSdk ? {} : { "./plugin-sdk/agent-harness-runtime": "./runtime.mjs" },
    },
    "runtime.mjs": "export const available = true;",
  });
  const source = path.join(rootDir, "index.mjs");
  writeArtifact(
    source,
    nestedSdk
      ? `import ${JSON.stringify(seam)};`
      : `import { MISSING_FIXTURE_EXPORT } from ${JSON.stringify(seam)}; export default MISSING_FIXTURE_EXPORT;`,
  );
  const args = ["--input-type=module", "-e", importProbe, pathToFileURL(source).href];
  const result = JSON.parse(execFileSync(resolveTestNodeExecPath(), args, { encoding: "utf8" }));
  const nativeError = Object.assign(new Error(result.message), result);
  return { source, rootDir, nativeError, seam };
}

const external = probeImport(false);
const nested = probeImport(true);

it.each([
  [
    "custom registry",
    false,
    true,
    undefined,
    undefined,
    "clawhub:community/fixture@1.2.3",
    "https://private.invalid/token",
  ],
  ["unknown registry", false, true, undefined, undefined, "clawhub:community/fixture@1.2.3", ""],

  ["exact ClawHub pin", false, true, undefined, undefined, "clawhub:community/fixture@1.2.3"],
  ["floating ClawHub tag", false, true, undefined, undefined, "clawhub:community/fixture@beta"],
  ["invalid package name", false, false, undefined, undefined, "clawhub:bad;name@1.2.3"],
  ["wrapped missing export", false, true, undefined, undefined, undefined],
  [
    "channel setup classification",
    true,
    false,
    "channel-setup-failure",
    undefined,
    "clawhub:community/fixture@1.2.3",
  ],
  ["plugin id requiring quoting", false, false, undefined, "custom plugin", undefined],
] as const)(
  "diagnoses %s",
  (
    _name,
    nestedSdk,
    wrapped,
    diagnosticCode,
    pluginId,
    clawhubSpec,
    registryUrl = "https://clawhub.ai",
  ) => {
    const id = pluginId ?? (nestedSdk ? "third-party-fixture" : "whatsapp");
    const { source, rootDir, nativeError, seam } = nestedSdk ? nested : external;
    const record = createPluginRecord({
      id,
      origin: "global",
      enabled: true,
      configSchema: false,
      source,
      rootDir,
      builtWithOpenClawVersion: "2026.7.1",
    });
    const registry = createEmptyPluginRegistry();
    recordPluginError({
      registry,
      record,
      seenIds: new Map(),
      phase: "load",
      diagnosticCode,
      install: clawhubSpec
        ? { source: "clawhub", spec: clawhubSpec, clawhubUrl: registryUrl || undefined }
        : undefined,
      error: wrapped ? new Error("native import failed", { cause: nativeError }) : nativeError,
    });
    expect(registry.diagnostics[0]).toMatchObject({
      pluginId: id,
      code: diagnosticCode ?? "sdk-incompatible",
      sdkCompatibility: {
        seam,
        coreVersion: VERSION,
        builtWithOpenClawVersion: "2026.7.1",
        nestedSdk,
      },
    });
    if (registryUrl !== "https://clawhub.ai" || clawhubSpec === "clawhub:bad;name@1.2.3") {
      expect(record.error).toContain("original ClawHub registry");
      expect(record.error).not.toContain("private.invalid");
      expect(record.error).toContain("--no-enable");
      expect(record.error).toContain("pinned to 1.2.3");
      expect(record.error).not.toContain("openclaw plugins");
      return;
    }
    if (!nestedSdk && clawhubSpec === "clawhub:community/fixture@1.2.3") {
      expect(record.error).toContain("pinned to 1.2.3");
      expect(record.error).toContain(
        "openclaw plugins install clawhub:community/fixture --force --no-enable",
      );
      expect(record.error).not.toContain("plugins update whatsapp");
      return;
    }
    const action = nestedSdk
      ? "This plugin bundles an incompatible OpenClaw SDK; update it or contact its author"
      : pluginId
        ? "Update this plugin or contact its author"
        : "Stop the Gateway, run `openclaw plugins update whatsapp`, then start the Gateway again";
    for (const part of [id, seam, VERSION, action]) {
      expect(record.error).toContain(part);
    }
  },
);
