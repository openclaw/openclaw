import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { createConfigIO, resetConfigRuntimeState } from "../../../../src/config/config.js";
import { getRuntimeConfigSnapshot } from "../../../../src/config/runtime-snapshot.js";
import { loadSessionEntry } from "../../../../src/config/sessions/session-accessor.js";
import {
  connectWebchatClient,
  getGatewayTestPort,
  installGatewayTestHooks,
  rpcReq,
  startTestGatewayServer,
  testState,
} from "../../../../src/gateway/test-helpers.js";
import { ensureSessionDiffBaseline } from "../../../../src/sessions/session-diff-baseline.js";
import {
  keepsCaseDistinct,
  useAutoCleanupTempDirTracker,
} from "../../../../test/helpers/temp-dir.js";

installGatewayTestHooks();

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const caseSensitiveVolume = keepsCaseDistinct();
const GATEWAY_TOKEN = "qa-session-diff-scratch-token";
const AGENT_ID = "main";
const SCRATCH_DIRECTORIES = 5_100;
const TRACKED_SCRATCH_FILE = ".openclaw/tmp/fixture.txt";
const CASE_VARIANT_DIR = ".openclaw/TMP";

const execute = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (
    await execute("git", [
      "-C",
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ])
  ).stdout;

type Checkout = { name: string; root: string; sessionKey: string };
type GatewaySocket = Awaited<ReturnType<typeof connectWebchatClient>>;
type DiffFile = { path: string; status: string };
type DiffRead = { ok: boolean; scratchFiles: number; paths: string[] };
type Baseline = {
  fileCount: number;
  scratchFiles: number;
  paths: string[];
  truncated: boolean;
  captureClaim: string | null;
};

async function createCheckout(
  name: string,
  options: { scratchDirectories: number; caseVariant?: boolean },
): Promise<Checkout> {
  const root = await fs.realpath(tempDirs.make(`qa-session-diff-${name}-`));
  const checkout = path.join(root, "checkout");
  const scratch = path.join(checkout, ".openclaw", "tmp");
  await fs.mkdir(scratch, { recursive: true });
  await fs.writeFile(path.join(checkout, TRACKED_SCRATCH_FILE), "base\n");
  await fs.writeFile(path.join(checkout, "tracked.txt"), "base\n");
  if (options.caseVariant) {
    await fs.writeFile(path.join(checkout, ".gitignore"), "/Build.log\n");
  }
  await git(checkout, "init", "-b", "main");
  await git(checkout, "add", ".");
  await git(checkout, "commit", "-qm", "base");
  for (let index = 0; index < options.scratchDirectories; index++) {
    const directory = path.join(scratch, `run-${String(index).padStart(6, "0")}`);
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "out.txt"), "scratch\n");
  }
  if (options.caseVariant) {
    await git(checkout, "config", "core.ignoreCase", "true");
    await fs.mkdir(path.join(checkout, CASE_VARIANT_DIR), { recursive: true });
    await fs.writeFile(path.join(checkout, CASE_VARIANT_DIR, "notes.txt"), "kept\n");
    await fs.writeFile(path.join(checkout, "build.log"), "ignored through case folding\n");
  }
  return {
    name,
    root: checkout,
    sessionKey: `agent:${AGENT_ID}:qa-session-diff-${name}`,
  };
}

async function settleBaseline(checkout: Checkout, storePath: string): Promise<Baseline> {
  const session = { storePath, sessionKey: checkout.sessionKey };
  const entry = loadSessionEntry(session);
  expect.assert(entry);
  await ensureSessionDiffBaseline({
    cfg: getRuntimeConfigSnapshot() ?? {},
    agentId: AGENT_ID,
    cwd: checkout.root,
    entry,
    isNewSession: true,
    sessionKey: checkout.sessionKey,
    storePath,
  });
  const stored = loadSessionEntry(session);
  expect.assert(stored?.sessionDiffBaseline);
  expect(stored.sessionDiffBaseline.sessionId).toBe(entry.sessionId);
  const { files } = stored.sessionDiffBaseline;
  return {
    fileCount: files.length,
    scratchFiles: files.filter((file) => file.path.startsWith(".openclaw/tmp/")).length,
    paths: files.map((file) => file.path),
    truncated: stored.sessionDiffBaseline.truncated ?? false,
    captureClaim: stored.sessionDiffBaselineCapture?.status ?? null,
  };
}

async function readDiff(
  ws: GatewaySocket,
  checkout: Checkout,
  params: Record<string, unknown>,
): Promise<DiffRead> {
  const response = await rpcReq(
    ws,
    "sessions.diff",
    { sessionKey: checkout.sessionKey, ...params },
    130_000,
  );
  const files = ((response.payload as { files?: DiffFile[] } | undefined)?.files ?? []).toSorted(
    (left, right) => left.path.localeCompare(right.path),
  );
  return {
    ok: response.ok,
    scratchFiles: files.filter((file) => file.path.startsWith(".openclaw/tmp/run-")).length,
    paths: files.map((file) => `${file.status} ${file.path}`),
  };
}

async function withGateway(port: number, run: (ws: GatewaySocket) => Promise<void>) {
  const gateway = await startTestGatewayServer(port, {
    host: "127.0.0.1",
    auth: { mode: "token", token: GATEWAY_TOKEN },
    controlUiEnabled: false,
  });
  try {
    const ws = await connectWebchatClient({ port });
    try {
      await run(ws);
    } finally {
      ws.close();
    }
  } finally {
    await gateway.close();
  }
}

async function withConfiguredGateway(
  checkout: Checkout,
  run: (ws: GatewaySocket, storePath: string) => Promise<void>,
): Promise<void> {
  const port = await getGatewayTestPort();
  const configPath = createConfigIO().configPath;
  const storePath = path.join(path.dirname(configPath), "qa-session-diff", "sessions.json");
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  testState.sessionStorePath = storePath;
  await fs.writeFile(
    configPath,
    `${JSON.stringify(
      {
        gateway: { mode: "local", port, auth: { mode: "token", token: GATEWAY_TOKEN } },
        session: { store: storePath },
        agents: { defaults: { workspace: path.dirname(checkout.root) } },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  resetConfigRuntimeState();
  try {
    await withGateway(port, async (ws) => {
      const created = await rpcReq(ws, "sessions.create", {
        key: checkout.sessionKey,
        agentId: AGENT_ID,
        cwd: checkout.root,
      });
      if (!created.ok) {
        throw new Error(`sessions.create failed for the ${checkout.name} checkout`);
      }
      await run(ws, storePath);
    });
  } finally {
    testState.sessionStorePath = undefined;
  }
}

it(
  "sessions.diff through a running Gateway ignores bulk runtime scratch",
  { timeout: 300_000 },
  async () => {
    testState.gatewayAuth = { mode: "token", token: GATEWAY_TOKEN };
    const bulk = await createCheckout("scratch", { scratchDirectories: SCRATCH_DIRECTORIES });
    const observations: Record<string, DiffRead | Baseline> = {};
    const record = (key: string, value: DiffRead | Baseline) => {
      observations[key] = value;
    };
    await withConfiguredGateway(bulk, async (ws, storePath) => {
      record("baseline", await settleBaseline(bulk, storePath));
      record("diffWithScratch", await readDiff(ws, bulk, {}));
      await fs.writeFile(path.join(bulk.root, "notes.txt"), "kept\n");
      await fs.appendFile(path.join(bulk.root, TRACKED_SCRATCH_FILE), "edited\n");
      record("diffUncommitted", await readDiff(ws, bulk, { scope: "uncommitted" }));
      record("diffSummary", await readDiff(ws, bulk, { summaryOnly: true }));
    });
    process.env.GIT_LITERAL_PATHSPECS = "1";
    try {
      await withConfiguredGateway(bulk, async (ws) => {
        record("diffLiteralPathspecs", await readDiff(ws, bulk, { scope: "uncommitted" }));
      });
    } finally {
      delete process.env.GIT_LITERAL_PATHSPECS;
    }

    expect(observations.baseline).toMatchObject({
      fileCount: 0,
      scratchFiles: 0,
      truncated: false,
      captureClaim: null,
    });
    const diff = (key: string) => observations[key] as DiffRead;
    const expected = ["modified .openclaw/tmp/fixture.txt", "added notes.txt"];
    expect(diff("diffWithScratch")).toMatchObject({ ok: true, paths: [] });
    expect(diff("diffUncommitted").paths).toEqual(expected);
    expect(diff("diffSummary").paths).toEqual(expected);
    expect(diff("diffLiteralPathspecs").paths).toEqual(expected);
  },
);

it.skipIf(!caseSensitiveVolume)(
  "sessions.diff through a running Gateway keeps a folder that differs from the scratch root only by case",
  { timeout: 300_000 },
  async () => {
    testState.gatewayAuth = { mode: "token", token: GATEWAY_TOKEN };
    const variant = await createCheckout("case", { scratchDirectories: 1, caseVariant: true });
    const observations: Record<string, Baseline | DiffRead> = {};
    await withConfiguredGateway(variant, async (ws, storePath) => {
      observations.baseline = await settleBaseline(variant, storePath);
      await fs.writeFile(path.join(variant.root, CASE_VARIANT_DIR, "later.txt"), "later\n");
      observations.diff = await readDiff(ws, variant, {});
    });
    expect(observations.baseline).toEqual({
      fileCount: 2,
      scratchFiles: 1,
      paths: [".openclaw/TMP/notes.txt", ".openclaw/tmp/run-000000/out.txt"],
      truncated: false,
      captureClaim: null,
    });
    expect(observations.diff).toEqual({
      ok: true,
      scratchFiles: 0,
      paths: ["added .openclaw/TMP/later.txt"],
    });
  },
);
