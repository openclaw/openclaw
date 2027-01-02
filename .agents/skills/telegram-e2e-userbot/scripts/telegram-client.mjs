import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let prepared;

export async function untilAborted(promise, signal) {
  if (!signal) {
    return promise;
  }
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([promise, interrupted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function duringWindow(operation, ms, signal) {
  const timeout = new AbortController();
  const stop = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  stop.throwIfAborted();
  const expired = new Error("Telegram action timed out");
  if (ms <= 0) {
    throw expired;
  }
  const timer = setTimeout(() => timeout.abort(expired), ms);
  try {
    return await untilAborted(operation(stop), stop);
  } finally {
    clearTimeout(timer);
  }
}

export function proofAuthority({ env = process.env, parentPid, deadlineUnixMs } = {}) {
  const parent = env.TELEGRAM_PROOF_PARENT_PID;
  const file = env.TELEGRAM_PROOF_AUTHORITY_FILE;
  if ((parentPid === undefined) !== (deadlineUnixMs === undefined)) {
    throw new Error("Proof parent and deadline must be supplied together");
  }
  if (parent === undefined && file === undefined && parentPid === undefined) {
    return () => {};
  }
  const wall = Date.now();
  const monotonic = performance.now();
  let failure;
  function reject(reason) {
    failure = new Error(reason);
    throw failure;
  }
  // setpriv arms the Linux parent-death signal before exec. Recheck the parent
  // before loading TDLib to close the race if the controller exited earlier.
  if (
    process.platform !== "linux" ||
    process.ppid <= 1 ||
    parent !== String(process.ppid) ||
    (parentPid !== undefined &&
      (parentPid !== process.ppid ||
        !Number.isSafeInteger(deadlineUnixMs) ||
        wall >= deadlineUnixMs))
  ) {
    reject("Trusted proof owner is no longer active");
  }
  return () => {
    if (failure) {
      throw failure;
    }
    if (String(process.ppid) !== parent) {
      reject("Trusted proof owner is no longer active");
    }
    let expires;
    if (file !== undefined) {
      let value;
      try {
        value = readFileSync(file, "utf8").trim();
      } catch {
        reject("Trusted review authority expired.");
      }
      expires = Number(value);
      if (!/^\d+$/u.test(value) || !Number.isSafeInteger(expires)) {
        reject("Trusted review authority expired.");
      }
    }
    // A paused worker can resume before a timeout callback. Expiry at the
    // request boundary is final, even if the controller later renews its file.
    const now = Math.max(Date.now(), wall + (performance.now() - monotonic));
    if (expires !== undefined && now >= expires) {
      reject("Trusted review authority expired.");
    }
    if (deadlineUnixMs !== undefined && now >= deadlineUnixMs) {
      reject("Trusted proof action deadline expired.");
    }
  };
}

function preparedTdlib(check, library) {
  check();
  const prebuilt = library ? undefined : require("../runtime/node_modules/prebuilt-tdlib");
  const path = library ?? prebuilt.getTdjson();
  if (prepared && prepared.path !== path) {
    throw new Error("Restart the Telegram driver before changing TDLib builds");
  }
  if (!prepared) {
    const tdl = require("../runtime/node_modules/tdl");
    check();
    let result;
    try {
      tdl.configure({ tdjson: path, useOldTdjsonInterface: true, verbosityLevel: 0 });
      result = tdl.execute({ _: "getOption", name: "version" });
    } catch {
      throw new Error("Could not load the selected TDLib library.");
    }
    if (
      result._ !== "optionValueString" ||
      !result.value ||
      (prebuilt && result.value !== prebuilt.getTdlibInfo().version)
    ) {
      throw new Error("TDLib version differs from the prepared package");
    }
    prepared = { path, version: result.value, tdl };
  }
  return prepared;
}

export function probeTelegramRuntime(library) {
  const { path, version } = preparedTdlib(proofAuthority(), library);
  return { path, version };
}

export function openTelegramClient({ check = proofAuthority(), library } = {}) {
  const { tdl } = preparedTdlib(check, library);
  check();
  // The bare client sends immediately. Automatic login would queue requests
  // and could release them after the last authority check.
  const native = tdl.createBareClient();
  const errors = new AbortController();
  native.on("error", () => errors.abort(new Error("TDLib client error")));
  let requests = 0;
  let closing;
  return {
    get requestCount() {
      return requests;
    },
    signal: errors.signal,
    isClosed: () => native.isClosed(),
    on(event, listener) {
      native.on(event, listener);
    },
    off: (event, listener) => native.off(event, listener),
    iterUpdates: () => native.iterUpdates(),
    invoke(request) {
      errors.signal.throwIfAborted();
      if (closing || native.isClosed()) {
        throw new Error("TDLib client is closed");
      }
      check();
      requests++;
      return native.invoke(request);
    },
    close() {
      closing ??= native.close();
      return closing;
    },
  };
}
