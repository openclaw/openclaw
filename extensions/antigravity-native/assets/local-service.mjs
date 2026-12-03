import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { openPrivateBrowser } from "./local-service-browser.mjs";
import {
  checkStartupPolicy,
  installPolicy,
  ownedDirectory,
  removePolicy,
  stat,
} from "./local-service-policy.mjs";
import { ownedChild } from "./local-service-process.mjs";
import { AccountVerificationRequired, setupReadyResponse, turn } from "./local-service-turn.mjs";
import { loadBrowserGuard } from "./local-service-verification.mjs";
import {
  agentPattern,
  CONTROL_BYTES,
  controlReader,
  decoder,
  FRAME_BYTES,
  generationPattern,
  jsonLine,
  matches,
  modelPattern,
  nativeLines,
  record,
  Refusal,
  requestFrom,
  send,
} from "./local-service-wire.mjs";

const success = '{"event":"openclaw_service_exit","ok":true}\n';
const verificationRequired =
  '{"event":"openclaw_service_exit","ok":false,"reason":"account-verification-required"}\n';
const operationErrors = {
  login: "login-failed",
  catalog: "catalog-failed",
  "setup-check": "setup-check-failed",
  "setup-verify": "setup-verification-unavailable",
  "setup-verification-link": "setup-verification-unavailable",
  view: "viewer-unavailable",
  release: "service-unavailable",
  turn: "turn-failed",
};

async function catalog(native, run, signal) {
  await checkStartupPolicy(run.env.HOME);
  const proc = native(["--output-format", "json", "models"], run, signal, "ignore");
  try {
    await proc.spawned;
    let length = 0;
    const pieces = [];
    for await (const chunk of proc.child.stdout) {
      if ((length += chunk.length) > FRAME_BYTES) {
        throw new Error("native catalog limit");
      }
      pieces.push(chunk);
    }
    if (!(await proc.exited)) {
      throw new Error("native catalog exit");
    }
    const { command } = JSON.parse(decoder.decode(Buffer.concat(pieces, length)));
    const rows = command?.data?.models;
    if (command?.name !== "models" || !Array.isArray(rows) || !rows.length || rows.length > 512) {
      throw new Error("native catalog envelope");
    }
    const seen = new Set();
    return rows.map(({ id, label }) => {
      if (
        !matches(modelPattern, id) ||
        seen.has(id) ||
        typeof label !== "string" ||
        !label.trim() ||
        label.length > 256 ||
        /\p{Cc}/u.test(label)
      ) {
        throw new Error("native catalog row");
      }
      seen.add(id);
      return { id, label };
    });
  } finally {
    await proc.dispose();
  }
}

async function terminalLogin(native, run, signal, socket, input) {
  const proc = native(["acp", "--login", "--disable-telemetry"], run, signal);
  try {
    await proc.spawned;
    let bytes = 0;
    let pending = Buffer.alloc(0);
    let submitted = false;
    // The pinned CLI puts its URL on its own line. Ignore the rest, including
    // the unterminated code prompt, and never relay or log raw native output.
    for await (const chunk of proc.child.stdout) {
      bytes += chunk.length;
      if (bytes > 16_384) {
        throw new Error("native login output limit");
      }
      if (submitted) {
        continue;
      }
      pending = Buffer.concat([pending, chunk]);
      for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10)) {
        const line = decoder.decode(pending.subarray(0, end)).trim();
        pending = pending.subarray(end + 1);
        if (!line.startsWith("https://")) {
          continue;
        }
        const url = line.length <= 8192 && URL.parse(line);
        if (
          !url ||
          url.origin !== "https://accounts.google.com" ||
          url.pathname !== "/o/oauth2/auth" ||
          url.username ||
          url.password ||
          url.hash ||
          !url.searchParams.has("state") ||
          /\s/u.test(line)
        ) {
          throw new Error("unexpected native login destination");
        }
        const codeFrame = input.read(8192, signal);
        // Arm the one answer before publishing the URL. The reader can reject
        // on disconnect even if the write fails first.
        void codeFrame.catch(() => {});
        await send(socket, jsonLine({ ok: true, url: url.href }));
        const answer = JSON.parse(decoder.decode(await codeFrame));
        if (
          !record(answer) ||
          Object.keys(answer).length !== 1 ||
          !matches(/^[\x21-\x7e]{1,2048}$/u, answer.code)
        ) {
          throw new Refusal("invalid-request");
        }
        await send(proc.child.stdin, answer.code + "\n");
        proc.child.stdin.end();
        submitted = true;
        pending = Buffer.alloc(0);
        break;
      }
    }
    if (!submitted || !(await proc.exited)) {
      throw new Error("native terminal login failed");
    }
  } finally {
    await proc.dispose();
  }
}

async function login(native, view, run, method, signal, exposeViewer) {
  const proc = native(
    ["acp", "--disable-telemetry"],
    { ...run, env: { ...run.env, ...view.nativeEnv } },
    signal,
  );
  try {
    await proc.spawned;
    const frames = nativeLines(proc.child.stdout, FRAME_BYTES);
    const rpc = async (id, name, params) => {
      await send(proc.child.stdin, jsonLine({ jsonrpc: "2.0", id, method: name, params }));
      for (;;) {
        const { value, done } = await frames.next();
        if (done) {
          throw new Error("native ACP closed");
        }
        const reply = JSON.parse(decoder.decode(value));
        // ACP notifications never become viewer payload, prompt, or diagnostics.
        if (record(reply) && reply.id === undefined && typeof reply.method === "string") {
          continue;
        }
        if (
          !record(reply) ||
          reply.jsonrpc !== "2.0" ||
          reply.id !== id ||
          "error" in reply ||
          !record(reply.result)
        ) {
          throw new Error("native ACP refused");
        }
        return reply.result;
      }
    };
    const init = await rpc(1, "initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "OpenClaw", version: "1" },
    });
    if (
      init.protocolVersion !== 1 ||
      !Array.isArray(init.authMethods) ||
      !init.authMethods.some((auth) => auth?.id === method && auth.type === undefined)
    ) {
      throw new Error("native ACP method unavailable");
    }
    await exposeViewer(view.path);
    await rpc(2, "authenticate", { methodId: method });
    signal.throwIfAborted();
    proc.child.stdin.end();
    // Give the successful ACP conversation a clean EOF before using the same HOME.
    // If stock keeps waiting instead of exiting, the operation deadline still kills it.
    while (!(await frames.next()).done) {
      // Remaining notifications are not public.
    }
    if (!(await proc.exited)) {
      throw new Error("native ACP exit");
    }
  } finally {
    await proc.dispose();
  }
}

async function relayViewer(connection, input, viewer, signal) {
  if (!viewer || viewer.connection) {
    throw new Refusal("viewer-unavailable");
  }
  viewer.connection = connection;
  const rfb = createConnection({ path: viewer.path, signal });
  const closed = new Promise((resolve) => {
    connection.once("close", resolve);
  });
  try {
    await new Promise((resolve, reject) => {
      rfb.once("connect", resolve);
      rfb.on("error", reject);
    });
    rfb.once("close", () => connection.destroy());
    await send(connection, jsonLine({ ok: true }));
    input.detach();
    connection.pipe(rfb).pipe(connection);
    await closed;
  } finally {
    rfb.destroy();
    viewer.connection = undefined;
  }
}

// This factory accepts adapters only from trusted program code. The installed entry
// below fixes all production paths and has no CLI, environment, or wire overrides.
export async function startLocalService({ state, runtime, path, executable, browser }) {
  if (process.platform !== "linux" || !process.getuid?.()) {
    throw new Error("non-root Linux required");
  }
  await ownedDirectory(state);
  await ownedDirectory(runtime, 0o027);
  const profiles = join(state, "profiles");
  await mkdir(profiles, { recursive: true, mode: 0o700 });
  await ownedDirectory(profiles);
  for (const agent of await readdir(profiles, { withFileTypes: true })) {
    if (!agent.isDirectory() || !agentPattern.test(agent.name)) {
      continue;
    }
    const parent = join(profiles, agent.name);
    await ownedDirectory(parent);
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !generationPattern.test(entry.name)) {
        continue;
      }
      const profile = join(parent, entry.name);
      await ownedDirectory(profile);
      if (!(await stat(join(profile, "ready")))?.isDirectory()) {
        await rm(profile, { recursive: true });
      } else {
        await ownedDirectory(join(profile, "home"));
        await removePolicy(profile);
      }
    }
  }
  let ownershipLost = false;
  const startChild = (...args) =>
    ownedChild(...args, () => {
      if (ownershipLost) {
        return;
      }
      ownershipLost = true;
      process.exitCode = 1;
      process.stderr.write("Managed Antigravity lost native process ownership.\n");
      void close();
    });
  const openBrowser =
    browser ??
    (async (run, signal) => openPrivateBrowser(startChild, run, signal, await loadBrowserGuard()));
  const native = (args, run, signal, stdin = "pipe") =>
    startChild(
      executable,
      args,
      {
        cwd: run.cwd,
        env: run.env,
        stdio: [stdin, "pipe", "ignore"],
      },
      signal,
    );
  const inflight = new Set();
  const sockets = new Set();
  const profilesInUse = new Map();
  // One in-memory setup proof per agent. Service restart intentionally invalidates it.
  const setupProofs = new Map();
  const viewers = new Map();
  const setupBrowsers = new Map();
  const retireBrowser = async (key) => {
    const retained = setupBrowsers.get(key);
    if (!retained) {
      return;
    }
    setupBrowsers.delete(key);
    clearTimeout(retained.expiry);
    try {
      await retained.view.dispose();
    } finally {
      await rm(retained.attempt, { recursive: true, force: true });
    }
  };
  let stopping;

  async function handle(socket) {
    const stopped = new AbortController();
    socket.on("error", () => {});
    socket.once("end", () => stopped.abort());
    socket.once("close", () => stopped.abort());
    const input = controlReader(socket, stopped.signal);
    let request;
    let turnStarted = false;
    try {
      request = requestFrom(
        await input.read(
          CONTROL_BYTES,
          AbortSignal.any([stopped.signal, AbortSignal.timeout(5000)]),
        ),
      );
      const { op, agentId, generation } = request;
      const signal = AbortSignal.any([
        stopped.signal,
        AbortSignal.timeout(
          op === "login" || op === "view" || op === "setup-verify"
            ? 300_000
            : op === "turn"
              ? 1_200_000
              : op === "setup-check"
                ? 45_000
                : 20_000,
        ),
      ]);
      signal.throwIfAborted();
      const key = agentId + "/" + generation;
      if (op === "view") {
        await relayViewer(socket, input, viewers.get(key), signal);
        return;
      }
      while (profilesInUse.has(key)) {
        if (op !== "release") {
          throw new Refusal("busy");
        }
        // Setup closes the login socket before releasing its stage. Join its local
        // cancellation so rollback does not race its private HOME cleanup.
        const cancelled = Promise.withResolvers();
        const subscription = addAbortListener(signal, cancelled.resolve);
        try {
          await Promise.race([profilesInUse.get(key), cancelled.promise]);
          signal.throwIfAborted();
        } finally {
          subscription[Symbol.dispose]();
        }
      }
      const lease = Promise.withResolvers();
      profilesInUse.set(key, lease.promise);
      const releaseProfile = () => {
        if (profilesInUse.get(key) === lease.promise) {
          profilesInUse.delete(key);
        }
        lease.resolve();
      };
      const parent = join(profiles, agentId);
      const profile = join(parent, generation);
      const home = join(profile, "home");
      let created = false;
      let enrolled = false;
      let attempt;
      let startupView;
      let startupAbort;
      try {
        if (op === "login") {
          await mkdir(parent, { recursive: true, mode: 0o700 });
          await ownedDirectory(parent);
          if (await stat(profile)) {
            throw new Refusal("profile-exists");
          }
          await mkdir(profile, { mode: 0o700 });
          created = true;
          await mkdir(home, { mode: 0o700 });
        } else {
          const exists = await stat(parent);
          if (exists) {
            await ownedDirectory(parent);
          }
          const target = exists && (await stat(profile));
          if (target) {
            await ownedDirectory(profile);
          }
          if (op === "release") {
            if (setupProofs.get(agentId)?.generation === generation) {
              setupProofs.delete(agentId);
            }
            await retireBrowser(key);
            // The Gateway transaction, not this process, decides whether this generation is committed.
            if (target) {
              await rm(profile, { recursive: true });
            }
            socket.end(jsonLine({ ok: true }));
            return;
          }
          if (!target || !(await stat(join(profile, "ready")))?.isDirectory()) {
            throw new Refusal("profile-not-found");
          }
          await ownedDirectory(home);
        }
        attempt = await mkdtemp(join(runtime, "a-"));
        const cwd = join(attempt, "launch");
        const tmp = join(attempt, "tmp");
        await mkdir(cwd, { mode: 0o700 });
        await mkdir(tmp, { mode: 0o700 });
        const run = {
          cwd,
          attempt,
          env: {
            HOME: home,
            PATH: "/usr/bin:/bin",
            LANG: "C.UTF-8",
            TMPDIR: tmp,
            TMP: tmp,
            TEMP: tmp,
          },
        };
        if (op === "login" && request.method === "terminal-login") {
          await checkStartupPolicy(home);
          await terminalLogin(native, run, signal, socket, input);
          const models = await catalog(
            native,
            run,
            AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          );
          await rm(attempt, { recursive: true });
          attempt = undefined;
          signal.throwIfAborted();
          await mkdir(join(profile, "ready"), { mode: 0o700 });
          signal.throwIfAborted();
          enrolled = true;
          releaseProfile();
          socket.end(jsonLine({ ok: true, models }));
        } else if (op === "login") {
          // The opening RPC owns login, but the pending generation owns this
          // isolated Chrome process until setup commits, cancels, or expires.
          const browserScope = new AbortController();
          startupAbort = addAbortListener(signal, () => browserScope.abort());
          const view = (startupView = await openBrowser(run, browserScope.signal));
          const loginSignal = AbortSignal.any([signal, view.signal]);
          let models;
          try {
            await checkStartupPolicy(home);
            await login(native, view, run, request.method, loginSignal, async (rfbPath) => {
              viewers.set(key, { path: rfbPath });
              await send(socket, jsonLine({ ok: true }));
            });
            models = await catalog(
              native,
              run,
              AbortSignal.any([loginSignal, AbortSignal.timeout(20_000)]),
            );
          } finally {
            viewers.get(key)?.connection?.destroy();
            viewers.delete(key);
          }
          loginSignal.throwIfAborted();
          await mkdir(join(profile, "ready"), { mode: 0o700 });
          loginSignal.throwIfAborted();
          const expiry = setTimeout(() => {
            void retireBrowser(key).catch(() => {
              process.stderr.write(
                "Could not retire an expired Antigravity setup browser." + String.fromCharCode(10),
              );
            });
          }, 15 * 60_000).unref();
          setupBrowsers.set(key, { attempt, view, expiry });
          startupView = undefined;
          attempt = undefined;
          enrolled = true;
          startupAbort[Symbol.dispose]();
          startupAbort = undefined;
          releaseProfile();
          socket.end(jsonLine({ ok: true, models }));
        } else if (
          op === "setup-check" ||
          op === "setup-verify" ||
          op === "setup-verification-link"
        ) {
          // A continuation re-probes the exact generation and model, without inference.
          const check = op === "setup-check" ? request : { ...request, mode: "startup" };
          let readiness;
          let action;
          try {
            await installPolicy(profile, attempt, request);
            const probeSignal =
              op === "setup-verify"
                ? AbortSignal.any([signal, AbortSignal.timeout(45_000)])
                : signal;
            const response = await turn(native, run, check, probeSignal, socket);
            if (check.mode === "startup") {
              readiness = "admitted";
            } else if (response?.trim() === setupReadyResponse) {
              readiness = "verified";
            } else {
              throw new Error("unexpected inference check response");
            }
          } catch (error) {
            if (!(error instanceof AccountVerificationRequired)) {
              throw error;
            }
            readiness = "verification-required";
            action = error.action;
          } finally {
            await removePolicy(profile);
          }
          if (op === "setup-verification-link") {
            await rm(attempt, { recursive: true });
            attempt = undefined;
            signal.throwIfAborted();
            releaseProfile();
            socket.end(jsonLine({ ok: true, ...(action ? { url: action } : {}) }));
            return;
          }
          const retained = setupBrowsers.get(key)?.view;
          const setupBrowser = retained && !retained.signal.aborted ? retained : undefined;
          if (op === "setup-verify") {
            let opened = false;
            if (action && setupBrowser) {
              const verificationSignal = AbortSignal.any([signal, setupBrowser.signal]);
              try {
                await setupBrowser.openVerification(action, verificationSignal);
                opened = true;
              } catch {
                signal.throwIfAborted();
              }
              if (opened) {
                try {
                  verificationSignal.throwIfAborted();
                  viewers.set(key, { path: setupBrowser.path });
                  await send(socket, jsonLine({ ok: true, opened: true }));
                  const finish = await input.read(CONTROL_BYTES, verificationSignal);
                  if (decoder.decode(finish) !== "finish") {
                    throw new Refusal("invalid-request");
                  }
                } finally {
                  viewers.get(key)?.connection?.destroy();
                  viewers.delete(key);
                }
              }
            }
            await rm(attempt, { recursive: true });
            attempt = undefined;
            releaseProfile();
            socket.end(
              jsonLine(opened ? { ok: true, finished: true } : { ok: true, opened: false }),
            );
            return;
          }
          await rm(attempt, { recursive: true });
          attempt = undefined;
          signal.throwIfAborted();
          if (readiness === "verified") {
            await retireBrowser(key);
            setupProofs.set(agentId, { generation, model: request.model });
          }
          socket.end(
            jsonLine({
              ok: true,
              readiness,
              ...(action ? { canVerify: true } : {}),
            }),
          );
        } else if (op === "turn") {
          // A successful turn is visible only after process extinction and policy retirement.
          try {
            await installPolicy(profile, attempt, request);
            await turn(native, run, request, signal, socket, {
              input,
              onReady: () => {
                turnStarted = true;
                return send(socket, jsonLine({ ok: true }));
              },
            });
          } finally {
            await removePolicy(profile);
          }
          await rm(attempt, { recursive: true });
          attempt = undefined;
          signal.throwIfAborted();
          socket.end(success);
        } else {
          const models = await catalog(native, run, signal);
          await rm(attempt, { recursive: true });
          attempt = undefined;
          signal.throwIfAborted();
          const proof = setupProofs.get(agentId);
          socket.end(
            jsonLine({
              ok: true,
              models,
              ...(proof?.generation === generation ? { verifiedModel: proof.model } : {}),
            }),
          );
        }
      } finally {
        try {
          startupAbort?.[Symbol.dispose]();
          await startupView?.dispose();
          if (attempt) {
            await rm(attempt, { recursive: true, force: true });
          }
          if (created && !enrolled) {
            await rm(profile, { recursive: true, force: true });
          }
        } finally {
          releaseProfile();
        }
      }
    } catch (error) {
      if (socket.destroyed || stopped.signal.aborted) {
        return;
      }
      if (turnStarted) {
        socket.end(
          error instanceof Refusal && error.message === "account-verification-required"
            ? verificationRequired
            : undefined,
        );
        return;
      }
      socket.end(
        jsonLine({
          ok: false,
          error:
            error instanceof Refusal
              ? error.message
              : (request && operationErrors[request.op]) || "invalid-request",
        }),
      );
    }
  }

  const server = createServer((socket) => {
    if (stopping) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const pending = handle(socket);
    inflight.add(pending);
    void pending.finally(() => inflight.delete(pending));
  });
  server.maxConnections = 32;
  const close = () =>
    (stopping ??= (async () => {
      const closed = new Promise((resolve) => {
        server.close(resolve);
      });
      for (const socket of sockets) {
        socket.destroy();
      }
      await Promise.allSettled(inflight);
      await Promise.allSettled([...setupBrowsers.keys()].map(retireBrowser));
      await closed;
    })());
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    // Systemd's UMask=0077 means the socket cannot admit a peer before this chmod.
    await chmod(path, 0o660);
    return { close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function verifyPinnedExecutable(executable) {
  if ((await realpath(executable)) !== executable) {
    throw new Error("redirected native executable");
  }
  for (let path = executable; ; path = dirname(path)) {
    const info = await lstat(path);
    if (
      info.uid !== 0 ||
      (info.mode & 0o022) !== 0 ||
      (path === executable ? !info.isFile() || !(info.mode & 0o111) : !info.isDirectory())
    ) {
      throw new Error("untrusted native executable");
    }
    if (path === "/") {
      break;
    }
  }
  const hash = createHash("sha256");
  for await (const contents of createReadStream(executable)) {
    hash.update(contents);
  }
  if (hash.digest("hex") !== "7c96ad8c944c1a8d195ca34d2041a3d74d5166c96662b52183b748a3c455d52f") {
    throw new Error("wrong native executable");
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.umask(0o077);
    const executable = "/usr/local/lib/openclaw-antigravity/agy";
    await verifyPinnedExecutable(executable);
    const service = await startLocalService({
      executable,
      state: "/var/lib/openclaw-antigravity",
      runtime: "/run/openclaw-antigravity",
      path: "/run/openclaw-antigravity/control.sock",
    });
    for (const name of ["SIGTERM", "SIGINT"]) {
      process.once(name, () => {
        void service.close();
      });
    }
  } catch {
    process.stderr.write(
      "Managed Antigravity service could not start. Check the dedicated account, static unit, and pinned installation.\n",
    );
    process.exitCode = 1;
  }
}
