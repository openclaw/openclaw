import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { fileURLToPath } from "node:url";

const processOwner = fileURLToPath(new URL("./local-service-owner.py", import.meta.url));

export function ownedChild(executable, args, options, signal) {
  signal.throwIfAborted();
  const [stdin, stdout, stderr, fd3 = "ignore"] = options.stdio;
  const child = spawn(
    "/usr/bin/python3",
    ["-I", "-S", processOwner, fd3 === "ignore" ? "no-fd3" : "fd3", executable, ...args],
    { ...options, detached: true, stdio: [stdin, stdout, stderr, fd3, "pipe"] },
  );
  const control = child.stdio[4];
  const stop = () => control?.end();
  const abort = addAbortListener(signal, stop);
  const ready = Promise.withResolvers();
  let started = false;
  control?.once("data", (byte) => {
    if (byte.toString() === "R") {
      started = true;
      ready.resolve();
    }
  });
  control?.on("error", () => {});
  child.on("error", ready.reject);
  void ready.promise.catch(() => {});
  child.stdin?.on("error", () => {});
  child.once("exit", (code) => {
    if (code !== 0 && code !== 1 && code !== 2) {
      // We cannot safely reuse the profile or signal any saved PID. Exit now,
      // before any socket can report success; systemd owns the whole cgroup.
      process.stderr.write("Managed Antigravity lost native process ownership.\n");
      process.exit(1);
    }
  });
  const exited = new Promise((resolve) => {
    child.once("close", (code) => {
      abort[Symbol.dispose]();
      ready.reject(new Error("Could not start the managed Antigravity command"));
      resolve(started && code === 0 && !signal.aborted);
    });
  });
  return {
    child,
    spawned: ready.promise,
    exited,
    async dispose() {
      stop();
      await exited;
    },
  };
}
