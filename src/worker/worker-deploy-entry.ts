import { flushCompileCache } from "node:module";
import "./worker-deploy-runtime.js";
import { assertSupportedRuntime } from "../infra/runtime-guard.js";
import { releaseProcessStdin } from "../process/release-stdin.js";
import workerDeployBrowserRuntime from "./worker-deploy-browser-runtime.js";
import { runWorkerProcess } from "./worker-process.js";

try {
  await assertSupportedRuntime();

  const args = process.argv.slice(2);
  const internalWorkerIpc = args.includes("--internal-worker-ipc");
  const internalWorkerPrewarm = args.includes("--internal-worker-prewarm");
  const managed = args.includes("--internal-worker-session");
  const nativeInference = args.includes("--internal-worker-native-inference");
  if (
    new Set(args).size !== args.length ||
    args.some(
      (arg) =>
        ![
          "--internal-worker-ipc",
          "--internal-worker-prewarm",
          "--internal-worker-session",
          "--internal-worker-native-inference",
        ].includes(arg),
    ) ||
    (internalWorkerPrewarm && args.length !== 1) ||
    (nativeInference && !managed)
  ) {
    throw new Error("worker deploy entry received unsupported arguments");
  }

  if (internalWorkerPrewarm) {
    const { loadWorkerTurnRuntime } = await import("./worker.runtime.js");
    await loadWorkerTurnRuntime();
    flushCompileCache();
  } else {
    await runWorkerProcess({
      connectEarly: true,
      internalWorkerIpc,
      managed,
      browserRuntime: workerDeployBrowserRuntime,
    });
  }
} catch (error) {
  const { formatCliOperatorError } = await import("../cli/failure-output.js");
  process.stderr.write(`${formatCliOperatorError(error)}\n`);
  process.exitCode = 1;
} finally {
  // Startup can fail before the worker lifetime adopts its input and IPC channel.
  // The running worker has already joined its cleanup before returning here.
  releaseProcessStdin();
  if (process.connected) {
    process.disconnect?.();
  }
}
