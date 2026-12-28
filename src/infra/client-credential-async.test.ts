import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createHotSqliteRollbackJournal } from "../../test/helpers/sqlite-hot-journal.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareStartupClientCredentials } from "../commands/startup-client-credentials.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { withEnvAsync } from "../test-utils/env.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { runClientCredentialOperationAsync } from "./client-credential-async.js";
import { requestClientCredentialsFromApp } from "./client-credential-ipc.js";
import { resolveClientCredentialStorePath } from "./client-credential-paths.js";
import {
  ClientCredentialBusyError,
  runClientCredentialOperation,
  type ClientCredentialOperation,
} from "./client-credential-store.js";
import {
  generateStoredDeviceIdentity,
  storedDeviceIdentityToRow,
} from "./device-identity-material.js";
import type { ExecApprovalsSnapshot } from "./exec-approvals-core.js";
import { attachExecApprovalsSocket, ensureExecApprovalsSocket } from "./exec-approvals-socket.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import * as workerCpu from "./worker-cpu.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const mac = it.runIf(process.platform === "darwin");
const identityRead = { kind: "identity.read", identity_key: "primary" } as const;
const tokenKey = (device_id: string) => ({ device_id, role: "operator" });
function replaceToken(
  deviceId: string,
  token: string,
): Extract<ClientCredentialOperation, { kind: "token.replace" }> {
  const key = tokenKey(deviceId);
  return {
    kind: "token.replace",
    key,
    token: { ...key, token, scopes_json: "[]", updated_at_ms: 1 },
  };
}

function fixture() {
  const root = dirs.make("cc-");
  return { root, env: { HOME: root, OPENCLAW_STATE_DIR: root } };
}

async function holdStore(env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const child = spawn(
    resolveTestNodeExecPath(),
    [
      "--input-type=module",
      "-e",
      `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    process.stdout.write('ready');
    process.stdin.once('data', () => { db.close(); process.exit(0); });
  `,
      resolveClientCredentialStorePath(env),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  await once(child.stdout!, "data");
  return child;
}

async function releaseStore(child: ChildProcess) {
  const exited = once(child, "exit");
  child.stdin!.end("release");
  await exited;
}

async function listenApp(
  home: string,
  handle: (
    request: {
      operation: string;
      credentialRoot: string;
      credentialOperation: ClientCredentialOperation;
    },
    socket: net.Socket,
  ) => void,
  profile?: string,
): Promise<net.Server> {
  const control = path.join(home, profile ? `.openclaw-${profile}` : ".openclaw");
  fs.mkdirSync(control, { mode: 0o700 });
  const secret = "synthetic-app-control-key";
  fs.writeFileSync(path.join(control, "mac-control.token"), secret, { mode: 0o600 });
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let line = "";
    socket.on("data", (chunk) => {
      line += chunk.toString();
      if (!line.includes("\n")) {
        return;
      }
      const envelope = JSON.parse(line);
      expect(envelope.hmac).toBe(
        crypto
          .createHmac("sha256", secret)
          .update(`${envelope.nonce}:${envelope.ts}:${envelope.requestJson}`)
          .digest("hex"),
      );
      handle(JSON.parse(envelope.requestJson), socket);
    });
  });
  server.listen(path.join(control, "mac-control.sock"));
  await once(server, "listening");
  return server;
}

it("serializes first creation, preserves the winner and cancels queued writes without shared state", async () => {
  const { root, env } = fixture();
  const first = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity(123), 456);
  const second = {
    ...storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity(789), 999),
    private_key_pem: "competing-candidate",
  };
  const controller = new AbortController();
  const one = runClientCredentialOperationAsync(env, { kind: "identity.create", identity: first });
  const two = runClientCredentialOperationAsync(env, { kind: "identity.create", identity: second });
  const cancelled = runClientCredentialOperationAsync(
    env,
    replaceToken(first.device_id, "synthetic"),
    { signal: controller.signal },
  ).catch((error: unknown) => error);
  controller.abort();
  expect(await one).toEqual({ kind: "identity", identity: first });
  expect(await two).toEqual({ kind: "identity", identity: first });
  expect(await cancelled).toMatchObject({ name: "AbortError" });
  expect(
    await runClientCredentialOperationAsync(env, {
      kind: "token.read",
      key: tokenKey(first.device_id),
    }),
  ).toEqual({ kind: "token", token: null });
  expect(fs.existsSync(path.join(root, "state"))).toBe(false);
});

it("reads the committed CLI identity and token while another connection holds the write lock", async () => {
  const { env } = fixture();
  const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity());
  runClientCredentialOperation(env, { kind: "identity.create", identity });
  const { key, token } = replaceToken(identity.device_id, "committed-token");
  runClientCredentialOperation(env, { kind: "token.replace", key, token });

  using writer = openNodeSqliteDatabase(resolveClientCredentialStorePath(env));
  writer.exec("BEGIN IMMEDIATE; UPDATE device_auth_tokens SET token = 'uncommitted-token'");

  await expect(runClientCredentialOperationAsync(env, identityRead)).resolves.toEqual({
    kind: "identity",
    identity,
  });
  await expect(
    runClientCredentialOperationAsync(env, { kind: "token.read", key }),
  ).resolves.toEqual({
    kind: "token",
    token,
  });
});

it.skipIf(process.platform === "win32")(
  "recovers a hot rollback journal before returning the committed CLI token",
  async () => {
    const { env } = fixture();
    const { key, token } = replaceToken("fixture-device", "committed-token");
    runClientCredentialOperation(env, { kind: "token.replace", key, token });
    const pathname = resolveClientCredentialStorePath(env);
    createHotSqliteRollbackJournal({
      path: pathname,
      mutationSql: "UPDATE device_auth_tokens SET token = 'uncommitted-token'",
    });

    await expect(
      runClientCredentialOperationAsync(env, { kind: "token.read", key }),
    ).resolves.toEqual({
      kind: "token",
      token,
    });
    expect(fs.existsSync(`${pathname}-journal`)).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps credential authority bound to the current root alias",
  async () => {
    const first = fixture();
    const second = fixture();
    const alias = path.join(dirs.make("cc-alias-"), "root");
    const env = { ...first.env, OPENCLAW_STATE_DIR: alias };
    const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity());
    fs.symlinkSync(first.root, alias);
    await runClientCredentialOperationAsync(env, { kind: "identity.create", identity });
    expect(await runClientCredentialOperationAsync(env, identityRead)).toEqual({
      kind: "identity",
      identity,
    });
    fs.unlinkSync(alias);
    fs.symlinkSync(second.root, alias);
    expect(await runClientCredentialOperationAsync(env, identityRead)).toEqual({
      kind: "identity",
      identity: null,
    });
    expect(await runClientCredentialOperationAsync(first.env, identityRead)).toEqual({
      kind: "identity",
      identity,
    });
  },
);

it("waits for a short-lived offline owner when no app endpoint exists", async () => {
  const { env } = fixture();
  const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity());
  await runClientCredentialOperationAsync(env, { kind: "identity.create", identity });
  const child = await holdStore(env);
  let released: Promise<void> | undefined;
  const timer = setTimeout(() => {
    released = releaseStore(child);
  }, 500);
  try {
    expect(await runClientCredentialOperationAsync(env, identityRead)).toEqual({
      kind: "identity",
      identity,
    });
  } finally {
    clearTimeout(timer);
    await (released ?? releaseStore(child));
  }
});

it("classifies startup preparation contention as a typed busy error", async () => {
  const { env } = fixture();
  const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity());
  await runClientCredentialOperationAsync(env, { kind: "identity.create", identity });
  const child = await holdStore(env);
  try {
    const preparation = prepareStartupClientCredentials({ env });
    await expect(preparation).rejects.toBeInstanceOf(ClientCredentialBusyError);
    await expect(preparation).rejects.toMatchObject({
      name: "ClientCredentialBusyError",
      message: "Client credentials are busy; retry after the current owner finishes.",
    });
  } finally {
    await releaseStore(child);
  }
}, 15_000);

it("stores the default approval socket under an environment-only profile root", async () => {
  const home = dirs.make("cc-profile-");
  const root = path.join(home, ".openclaw-work");
  fs.mkdirSync(root, { mode: 0o700 });
  const env = { HOME: home, USERPROFILE: home, OPENCLAW_PROFILE: "work" };

  await ensureExecApprovalsSocket(env);

  expect(runClientCredentialOperation(env, { kind: "socket.read" })).toMatchObject({
    kind: "socket",
    socket: { socket_path: path.join(root, "exec-approvals.sock") },
  });
});

mac("routes approval socket ensure through the captured named-profile app", async () => {
  const { root, env: homeEnv } = fixture();
  const env = { ...homeEnv, OPENCLAW_PROFILE: "p" };
  const context = captureOpenClawStateWorkerContext({ env });
  const snapshot: ExecApprovalsSnapshot = {
    path: path.join(root, "exec-approvals.json"),
    exists: true,
    raw: "synthetic-policy",
    hash: "synthetic-policy-hash",
    file: { version: 1, defaults: { security: "deny" } },
  };
  const appSocket = {
    socket_key: "current" as const,
    socket_path: path.join(root, "approvals.sock"),
    socket_token: "synthetic-profile-socket-token",
    updated_at_ms: 1,
  };
  const requests: unknown[] = [];
  await using _ = await listenApp(
    root,
    (request, socket) => {
      requests.push(request);
      expect(request.credentialRoot).toBe(root);
      expect(request.credentialOperation.kind).toBe("socket.ensure");
      socket.end(
        `${JSON.stringify({ ok: true, result: { kind: "socket", socket: appSocket } })}\n`,
      );
    },
    "p",
  );
  await withEnvAsync({ HOME: root, USERPROFILE: root, OPENCLAW_PROFILE: "default" }, async () => {
    expect(await attachExecApprovalsSocket(snapshot, context)).toEqual({
      ...snapshot,
      file: {
        ...snapshot.file,
        socket: { path: appSocket.socket_path, token: appSocket.socket_token },
      },
    });
    expect(requests).toHaveLength(1);
    expect(fs.existsSync(resolveClientCredentialStorePath(env))).toBe(false);
  });
});

mac(
  "uses authenticated app custody and never replays a dispatched request after reply loss",
  async () => {
    const { root, env } = fixture();
    const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity());
    runClientCredentialOperation(env, { kind: "identity.create", identity });
    let loseReply = false;
    let release: (() => void) | undefined;
    const requests: unknown[] = [];
    await using _ = await listenApp(root, (request, socket) => {
      requests.push(request);
      expect(request.credentialRoot).toBe(root);
      expect(request.operation).toBe("client.credentials");
      if (loseReply) {
        release?.();
        socket.destroy();
      } else {
        socket.end(`${JSON.stringify({ ok: true, result: { kind: "identity", identity } })}\n`);
      }
    });
    const child = await holdStore(env);
    let released: Promise<void> | undefined;
    try {
      await prepareStartupClientCredentials({ env });
      expect(await runClientCredentialOperationAsync(env, identityRead)).toEqual({
        kind: "identity",
        identity,
      });
      loseReply = true;
      release = () => {
        released = releaseStore(child);
      };
      await expect(
        runClientCredentialOperationAsync(env, replaceToken(identity.device_id, "must-not-replay")),
      ).rejects.toThrow("did not reply");
      await released;
      expect(requests).toHaveLength(3);
      expect(
        runClientCredentialOperation(env, {
          kind: "token.read",
          key: tokenKey(identity.device_id),
        }),
      ).toEqual({ kind: "token", token: null });
    } finally {
      if (!released) {
        await releaseStore(child);
      }
    }
  },
);

mac.each([
  { code: "credential_root_unowned", message: "synthetic refusal", fallback: true },
  { code: "invalid_request", message: "Unknown control operation.", fallback: true },
  { code: "invalid_request", message: "synthetic refusal", fallback: false },
])(
  "uses offline custom-root custody only for predispatch $code refusal: $message",
  async ({ code, message, fallback }) => {
    const { root, env: homeEnv } = fixture();
    const customRoot = path.join(root, "unrelated-client");
    const env = { ...homeEnv, OPENCLAW_STATE_DIR: customRoot };
    const operation = replaceToken("custom-root-device", "synthetic-custom-root-token");
    const { token } = operation;
    await using _ = await listenApp(root, (request, socket) => {
      expect(request.credentialRoot).toBe(customRoot);
      socket.end(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
    });
    const result = runClientCredentialOperationAsync(env, operation);
    if (fallback) {
      await expect(result).resolves.toEqual({ kind: "changed", changed: true });
      expect(runClientCredentialOperation(env, { kind: "token.read", key: token })).toEqual({
        kind: "token",
        token,
      });
    } else {
      await expect(result).rejects.toThrow("synthetic refusal");
      expect(fs.existsSync(resolveClientCredentialStorePath(env))).toBe(false);
    }
  },
);

it.each(["Work", "gateway"])(
  "starts from the local store when macOS profile %s has no app endpoint",
  async (profile) => {
    const home = dirs.make("cc-profile-");
    const env = { HOME: home, USERPROFILE: home, OPENCLAW_PROFILE: profile };
    const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity());
    runClientCredentialOperation(env, { kind: "identity.create", identity });
    await withMockedPlatform("darwin", async () => {
      await prepareStartupClientCredentials({ env });
      await expect(runClientCredentialOperationAsync(env, identityRead)).resolves.toEqual({
        kind: "identity",
        identity,
      });
    });
  },
);

it("refuses to look for a macOS app under a profile name the CLI rejects", async () => {
  const { env } = fixture();
  await withMockedPlatform("darwin", () =>
    expect(
      requestClientCredentialsFromApp({ ...env, OPENCLAW_PROFILE: "../work" }, identityRead),
    ).rejects.toMatchObject({
      name: "ClientCredentialProfileError",
      exitCode: 2,
      message: expect.stringContaining('Invalid OPENCLAW_PROFILE "../work"'),
    }),
  );
});

it.each(["mac", "node"])("works without a macOS app for profile %s", async (profile) => {
  const { env } = fixture();
  await withMockedPlatform("darwin", () =>
    expect(
      requestClientCredentialsFromApp({ ...env, OPENCLAW_PROFILE: profile }, identityRead),
    ).resolves.toBeUndefined(),
  );
});

mac("asks the app that owns the same folder under a lowercase name", async ({ skip }) => {
  const { root, env } = fixture();
  const requests: string[] = [];
  await using _ = await listenApp(
    root,
    (request, socket) => {
      requests.push(request.operation);
      socket.end(
        `${JSON.stringify({ ok: false, error: { code: "busy", message: "synthetic owner" } })}\n`,
      );
    },
    "work",
  );
  skip(!fs.existsSync(path.join(root, ".openclaw-Work")), "requires a case-insensitive disk");
  await expect(
    requestClientCredentialsFromApp({ ...env, OPENCLAW_PROFILE: "Work" }, identityRead),
  ).rejects.toThrow("synthetic owner");
  expect(requests).toEqual(["client.credentials"]);
});

mac("rejects unsafe app credentials before dispatch", async () => {
  const { root, env } = fixture();
  const directory = path.join(root, ".openclaw");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "mac-control.token"), "synthetic", { mode: 0o644 });
  await expect(requestClientCredentialsFromApp(env, { kind: "socket.read" })).rejects.toThrow(
    "unsafe",
  );
});

it("retires the idle credential worker under pressure and preserves identity after recreation", async ({
  signal,
}) => {
  await drainGlobalSingletonLifecycleState();
  const created = vi.spyOn(workerCpu, "createCpuTrackedWorker");
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const entry = String(resolveRuntimeProcessEntrypointUrl("clientCredentials"));
  const observedWorkers = () =>
    created.mock.calls.flatMap(([url], index) => {
      const result = created.mock.results[index];
      return String(url) === entry && result?.type === "return" ? [result.value] : [];
    });
  const { env } = fixture();
  const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity(123), 456);
  try {
    expect(
      await runClientCredentialOperationAsync(env, { kind: "identity.create", identity }),
    ).toEqual({ kind: "identity", identity });
    expect(await runClientCredentialOperationAsync(env, identityRead)).toEqual({
      kind: "identity",
      identity,
    });
    expect(observedWorkers()).toHaveLength(1);
    const worker = observedWorkers()[0];
    if (!worker) {
      throw new Error("Expected the real credential worker");
    }
    const exited = once(worker, "exit");
    clock.mockReturnValue(1_000);
    channel("openclaw.memory.critical").publish(undefined);
    await withinTest(exited, signal);
    expect(worker.threadId).toBe(-1);
    expect(await runClientCredentialOperationAsync(env, identityRead)).toEqual({
      kind: "identity",
      identity,
    });
    expect(observedWorkers()).toHaveLength(2);
    expect(observedWorkers()[1]).not.toBe(worker);
  } finally {
    await drainGlobalSingletonLifecycleState();
    clock.mockRestore();
    created.mockRestore();
  }
});
