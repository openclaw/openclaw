import childProcess from "node:child_process";
import fs from "node:fs";
import { Socket } from "node:net";
import { workerData } from "node:worker_threads";

const IDLE_TTL_MS = 60_000;
const CLOSE_GRACE_MS = 5_000;
const MAX_BUFFER = 1024 * 1024;
const STDERR_TAIL_CHARS = 4_000;

const STATE_IDLE = 0;
const STATE_RETIRED = 2;

const { port, control } = workerData;

let active = null;
let idleTimer = null;
let closingWorker = false;
let processing = false;

function sliceStderrTail(value) {
  return value.length <= STDERR_TAIL_CHARS ? value : value.slice(-STDERR_TAIL_CHARS);
}

function isSameLaunch(a, b) {
  if (
    a.executable !== b.executable ||
    a.cwd !== b.cwd ||
    a.adjustOomScore !== b.adjustOomScore ||
    a.argv.length !== b.argv.length
  ) {
    return false;
  }
  for (let i = 0; i < a.argv.length; i += 1) {
    if (a.argv[i] !== b.argv[i]) {
      return false;
    }
  }
  const aKeys = Object.keys(a.env);
  const bKeys = Object.keys(b.env);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const key of aKeys) {
    if (a.env[key] !== b.env[key]) {
      return false;
    }
  }
  return true;
}

function setChildIdle(entry, idle) {
  const method = idle ? "unref" : "ref";
  entry.child[method]();
  entry.child.channel?.[method]?.();
  for (const stream of [entry.child.stdout, entry.child.stderr]) {
    if (stream instanceof Socket) {
      stream[method]();
    }
  }
}

function retireChild(entry, error) {
  if (entry.retired) {
    return;
  }
  setChildIdle(entry, false);
  entry.retired = true;
  entry.resolveReady();
  if (entry.pending && error) {
    entry.pending.failure ??= error;
  }
  try {
    entry.child.kill("SIGKILL");
  } catch {}
}

async function closeChild(entry) {
  if (!entry) {
    return;
  }
  setChildIdle(entry, false);
  if (entry.retired) {
    await entry.closedPromise;
    return;
  }
  entry.retired = true;
  const timer = setTimeout(() => {
    entry.resolveReady();
    try {
      entry.child.kill("SIGKILL");
    } catch {}
  }, CLOSE_GRACE_MS);
  timer.unref();
  try {
    if (!entry.workerReady) {
      await entry.readyPromise;
    }
    if (!entry.nativeClosed) {
      entry.child.send("close", (error) => {
        if (error) {
          try {
            entry.child.kill("SIGKILL");
          } catch {}
        }
      });
    }
  } catch {
    try {
      entry.child.kill("SIGKILL");
    } catch {}
  }
  try {
    await entry.closedPromise;
  } finally {
    clearTimeout(timer);
  }
}

function spawnChild(launch) {
  const spawnOptions = {
    env: launch.env,
    ...(launch.inheritCwd ? {} : { cwd: launch.cwd }),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  };
  const child = childProcess.spawn(launch.executable, launch.argv, spawnOptions);
  if (launch.adjustOomScore && typeof child.pid === "number") {
    void fs.promises.writeFile(`/proc/${child.pid}/oom_score_adj`, "1000").catch(() => {});
  }
  let closeResolve;
  const closedPromise = new Promise((resolve) => {
    closeResolve = resolve;
  });
  let readyResolve;
  const readyPromise = new Promise((resolve) => {
    readyResolve = resolve;
  });
  const entry = {
    child,
    launch,
    sequence: 0,
    stderr: "",
    outputBytes: 0,
    retired: false,
    nativeClosed: false,
    workerReady: false,
    readyPromise,
    resolveReady: () => {
      readyResolve();
    },
    spawned: false,
    spawnReported: false,
    receivedMessage: false,
    spawnError: null,
    pending: null,
    closedPromise,
  };
  if (typeof child.pid === "number" && child.pid > 0) {
    Atomics.store(control, 2, child.pid);
  }
  child.once("spawn", () => {
    entry.spawned = true;
    if (typeof child.pid === "number" && child.pid > 0) {
      Atomics.store(control, 2, child.pid);
    }
  });
  child.on("error", (error) => {
    if (!entry.spawned) {
      entry.spawnError = {
        message: error.message,
        code: typeof error.code === "string" ? error.code : undefined,
      };
    }
    retireChild(entry, {
      kind: "error",
      message: error.message,
      spawnError: entry.spawnError,
    });
  });
  const captureOutput = (data, isStderr) => {
    entry.outputBytes += data.length;
    if (isStderr) {
      entry.stderr = sliceStderrTail(entry.stderr + data.toString("utf8"));
    }
    if (entry.outputBytes > MAX_BUFFER) {
      retireChild(entry, {
        kind: "error",
        message: "exceeded its output buffer",
      });
    }
  };
  child.stdout?.on("data", (data) => captureOutput(data, false));
  child.stderr?.on("data", (data) => captureOutput(data, true));
  child.on("message", (message) => {
    entry.receivedMessage = true;
    if (message === "ready" && !entry.workerReady) {
      entry.workerReady = true;
      entry.resolveReady();
      return;
    }
    if (entry.retired) {
      return;
    }
    const pending = entry.pending;
    if (
      !pending ||
      !message ||
      typeof message !== "object" ||
      Object.keys(message).length !== 2 ||
      !("id" in message) ||
      message.id !== pending.childReqId ||
      !("result" in message)
    ) {
      retireChild(entry, {
        kind: "error",
        message: "returned an unexpected response",
      });
      return;
    }
    entry.pending = null;
    clearTimeout(pending.timer);
    pending.resolve({
      kind: "result",
      result: message.result,
      stderr: entry.stderr,
    });
  });
  child.once("close", (code, signal) => {
    if (typeof child.pid === "number" && Atomics.load(control, 2) === child.pid) {
      Atomics.store(control, 2, 0);
    }
    entry.nativeClosed = true;
    entry.retired = true;
    entry.resolveReady();
    if (active === entry) {
      active = null;
    }
    const pending = entry.pending;
    if (pending) {
      entry.pending = null;
      clearTimeout(pending.timer);
      const failure = pending.failure;
      pending.resolve({
        kind: "error",
        message: failure?.message ?? `exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
        stderr: entry.stderr,
        timedOut: pending.timedOut === true,
        signal,
        code,
        started: entry.receivedMessage,
        spawnError: failure?.spawnError ?? entry.spawnError,
      });
    }
    closeResolve();
  });
  return entry;
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function armIdleTimer() {
  clearIdleTimer();
  if (closingWorker) {
    return;
  }
  idleTimer = setTimeout(async () => {
    idleTimer = null;
    if (closingWorker || processing) {
      return;
    }
    if (Atomics.compareExchange(control, 1, STATE_IDLE, STATE_RETIRED) !== STATE_IDLE) {
      armIdleTimer();
      return;
    }
    closingWorker = true;
    const entry = active;
    active = null;
    await closeChild(entry);
    port.close();
  }, IDLE_TTL_MS);
  idleTimer.unref();
}

async function handleRequest(message) {
  clearIdleTimer();
  processing = true;
  try {
    if (active && (active.retired || !isSameLaunch(active.launch, message.launch))) {
      const previous = active;
      active = null;
      await closeChild(previous);
    }
    if (!active) {
      active = spawnChild(message.launch);
    }
    const entry = active;
    setChildIdle(entry, false);
    entry.stderr = "";
    entry.outputBytes = 0;
    const childReqId = ++entry.sequence;

    const reply = await new Promise((resolve) => {
      const pending = {
        childReqId,
        timedOut: false,
        failure: null,
        timer: null,
        resolve,
      };
      pending.timer = setTimeout(() => {
        pending.timedOut = true;
        retireChild(entry, { kind: "error", message: "timed out" });
      }, message.timeoutMs);
      entry.pending = pending;
      const sendRequest = async () => {
        if (!entry.workerReady) {
          await entry.readyPromise;
          if (entry.retired) {
            return;
          }
        }
        try {
          entry.child.send({ id: childReqId, args: message.args }, (error) => {
            if (error) {
              retireChild(entry, { kind: "error", message: error.message });
            }
          });
        } catch (error) {
          retireChild(entry, {
            kind: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      };
      void sendRequest();
    });

    if (reply.kind === "result") {
      const resultOk = reply.result && typeof reply.result === "object" && reply.result.ok === true;
      if (!resultOk) {
        const killTimer = setTimeout(() => {
          try {
            entry.child.kill("SIGKILL");
          } catch {}
        }, CLOSE_GRACE_MS);
        killTimer.unref();
        try {
          await entry.closedPromise;
        } finally {
          clearTimeout(killTimer);
        }
        if (active === entry) {
          active = null;
        }
      } else if (message.retireAfterReply) {
        if (active === entry) {
          active = null;
        }
        await closeChild(entry);
      } else if (!entry.retired) {
        setChildIdle(entry, true);
      }
    } else if (active === entry) {
      active = null;
    }

    const childSpawned = entry.spawned && !entry.spawnReported;
    if (childSpawned) {
      entry.spawnReported = true;
    }
    const spawnedPid =
      childSpawned && typeof entry.child.pid === "number" ? entry.child.pid : undefined;

    port.postMessage({ id: message.id, ...reply, childSpawned, spawnedPid });
    Atomics.store(control, 0, message.id);
    Atomics.notify(control, 0, 1);
  } catch (error) {
    const entry = active;
    active = null;
    await closeChild(entry);
    port.postMessage({
      id: message.id,
      kind: "error",
      message: error instanceof Error ? error.message : String(error),
      stderr: "",
      timedOut: false,
      signal: null,
      code: null,
      started: false,
      spawnError: null,
    });
    Atomics.store(control, 0, message.id);
    Atomics.notify(control, 0, 1);
  } finally {
    processing = false;
    if (!closingWorker) {
      armIdleTimer();
    }
  }
}

async function handleClose() {
  clearIdleTimer();
  closingWorker = true;
  Atomics.store(control, 1, STATE_RETIRED);
  const entry = active;
  active = null;
  await closeChild(entry);
  port.close();
}

let queue = Promise.resolve();
port.on("message", (message) => {
  if (!message || typeof message !== "object") {
    return;
  }
  if (message.type === "close") {
    queue = queue.then(() => handleClose());
    return;
  }
  if (message.type === "request") {
    queue = queue.then(() => handleRequest(message));
  }
});
