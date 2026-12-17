import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REQUIRED_OWNED_ENV_VARS = [
  "HOME",
  "OPENCLAW_HOME",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_OAUTH_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
] as const;

export async function requireOwnedCompactionEnvironment(options?: {
  requireHomeAlias?: boolean;
  requireTmpAliases?: boolean;
}): Promise<string> {
  const tmp = process.env.TMPDIR;
  assert.ok(tmp && path.isAbsolute(tmp), "Outer launcher must own TMPDIR before imports");
  const root = await fs.realpath(tmp);
  for (const name of REQUIRED_OWNED_ENV_VARS) {
    const value = process.env[name];
    assert.ok(value && path.isAbsolute(value), `Outer launcher must set ${name} before imports`);
    const relative = path.relative(root, value);
    assert.ok(
      relative && !relative.startsWith("..") && !path.isAbsolute(relative),
      `${name} must be inside the owned TMPDIR`,
    );
  }
  if (options?.requireHomeAlias) {
    assert.equal(process.env.OPENCLAW_HOME, process.env.HOME);
  }
  if (options?.requireTmpAliases) {
    assert.equal(process.env.TMP, tmp);
    assert.equal(process.env.TEMP, tmp);
  }
  return root;
}

// Deferred: OpenClaw modules may open state at import, so they load only after the
// isolated child proves it owns every state path.
export async function loadCompactionProofRuntime() {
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

export type CompactionProofRuntime = Awaited<ReturnType<typeof loadCompactionProofRuntime>>;

export async function launchIsolatedCompactionProof(params: {
  argv: string[];
  scriptUrl: string;
  tempDirPrefix: string;
  timeoutMs: number;
  requireGatewayStoppedMarker: boolean;
  retainedNamespaceMessage: (root: string) => string;
  runIsolatedChild: (argv: string[]) => Promise<number>;
}): Promise<number> {
  if (params.argv.includes("--isolated-child")) {
    return await params.runIsolatedChild(params.argv);
  }
  // The catalog can invoke this producer directly. Its outer process imports
  // only process tooling and owns the child's namespace until verified shutdown.
  const { runManagedCommand } = await import("../../../../scripts/lib/managed-child-process.mts");
  const root = await fs.realpath(
    // openclaw-temp-dir: allow outer producer owns child imports and process-tree cleanup.
    await fs.mkdtemp(path.join(os.tmpdir(), params.tempDirPrefix)),
  );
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
  let joined = false;
  try {
    const code = await runManagedCommand({
      bin: process.execPath,
      args: [
        "--import",
        "tsx",
        fileURLToPath(params.scriptUrl),
        ...params.argv,
        "--isolated-child",
      ],
      env,
      requireProcessTreeExit: true,
      timeoutMs: params.timeoutMs,
    });
    joined = true;
    return code;
  } finally {
    const confirmed = params.requireGatewayStoppedMarker
      ? (await fs.readFile(path.join(root, "gateway-stopped"), "utf8").catch(() => "")) ===
        "confirmed\n"
      : true;
    if (joined && confirmed) {
      await fs.rm(root, { recursive: true, force: true });
    } else {
      console.error(params.retainedNamespaceMessage(root));
    }
  }
}
