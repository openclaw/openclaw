import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export async function createCompactionEnvironment(root: string) {
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const config = path.join(root, "openclaw.json");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    CI: "1",
    HOME: home,
    OPENCLAW_HOME: home,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_OAUTH_DIR: path.join(state, "credentials"),
    OPENCLAW_BUILD_PRIVATE_QA: "1",
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"),
  };
  for (const directory of [
    home,
    state,
    env.OPENCLAW_OAUTH_DIR,
    env.XDG_CONFIG_HOME,
    env.XDG_DATA_HOME,
    env.XDG_CACHE_HOME,
  ]) {
    assert.ok(directory);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  }
  await fs.writeFile(config, "{}\n", { mode: 0o600 });
  return env;
}

export async function requireCompactionEnvironment() {
  const tmp = process.env.TMPDIR;
  assert.ok(tmp && path.isAbsolute(tmp), "Outer launcher must own TMPDIR before imports");
  const root = await fs.realpath(tmp);
  for (const name of [
    "HOME",
    "OPENCLAW_HOME",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_OAUTH_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
  ]) {
    const value = process.env[name];
    assert.ok(value && path.isAbsolute(value), `Outer launcher must set ${name} before imports`);
    const relative = path.relative(root, value);
    assert.ok(
      relative && !relative.startsWith("..") && !path.isAbsolute(relative),
      `${name} must be inside the owned TMPDIR`,
    );
  }
  return { tmpRoot: root, tmp };
}

export function resolveCompactionPaths(
  scenarioId: string,
  values: { "repo-root"?: string; "artifact-base"?: string },
) {
  const repoRoot = path.resolve(
    values["repo-root"] ?? fileURLToPath(new URL("../../../..", import.meta.url)),
  );
  const relativeArtifacts =
    values["artifact-base"] ?? `.artifacts/qa-e2e/${scenarioId}-${randomUUID()}`;
  const artifactBase = path.resolve(repoRoot, relativeArtifacts);
  const artifactRelative = path.relative(repoRoot, artifactBase);
  assert.ok(
    artifactRelative && !artifactRelative.startsWith("..") && !path.isAbsolute(artifactRelative),
    "Artifacts must be inside the repository",
  );
  return { repoRoot, artifactBase, artifactRelative };
}

export async function loadCompactionRuntime(repoRoot: string, artifactBase: string) {
  await fs.access(path.join(repoRoot, "dist", "index.js"));
  await fs.access(path.join(repoRoot, "dist", "plugin-sdk", "qa-lab.js"));
  await fs.mkdir(artifactBase, { recursive: true });
  const [qa, sessions, store, transcript, guards, evidence, writer, hostStore] = await Promise.all([
    import("../../../../extensions/qa-lab/api.js"),
    import("openclaw/plugin-sdk/agent-sessions"),
    import("openclaw/plugin-sdk/session-store-runtime"),
    import("openclaw/plugin-sdk/session-transcript-runtime"),
    import("openclaw/plugin-sdk/string-coerce-runtime"),
    import("./script-evidence.js"),
    import("../../../../src/agents/embedded-agent-runner/run/session-bootstrap.js"),
    import("../../../../src/config/sessions/session-accessor.js"),
  ]);
  return {
    qa,
    sessions,
    store,
    transcript,
    isRecord: guards.isRecord,
    evidence,
    claimAgentSessionWriter: writer.claimAgentSessionWriter,
    loadSessionEntry: hostStore.loadSessionEntry,
    resolveSessionTranscriptDatabasePath: hostStore.resolveSessionTranscriptDatabasePath,
  };
}

export type CompactionRuntime = Awaited<ReturnType<typeof loadCompactionRuntime>>;
