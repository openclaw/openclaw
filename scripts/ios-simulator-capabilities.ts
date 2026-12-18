import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { OperationError, operationError } from "./ios-release-e2e.js";
import { createNativeDependencies } from "./lib/ios-release-e2e-native.js";
import {
  resolveCapabilityExecutionBudget,
  runSimulatorCapabilities,
} from "./lib/ios-simulator-capabilities.js";

async function main() {
  const { values } = parseArgs({
    options: {
      "target-sha": { type: "string" },
      output: { type: "string" },
      "deadline-ms": { type: "string" },
    },
  });
  const targetSha = values["target-sha"];
  if (!targetSha || !/^[a-f0-9]{40}$/u.test(targetSha) || !values.output) {
    throw new Error("usage: --target-sha <full-sha> --output <proof.json>");
  }
  const output = path.resolve(values.output);
  const abort = new AbortController();
  const cancel = () => abort.abort();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const proof: Record<string, unknown> = {
    schema: 1,
    kind: "simulator-capabilities",
    targetSha,
    status: "failed",
    complete: false,
    capabilities: ["network-path-and-loopback", "notification-center-provisional-delivery-removal"],
    limitations: [
      "no-alert-or-sound-parity",
      "no-health-storekit-or-paired-watch-proof",
      "no-performance-comparison",
    ],
    trials: [],
    errors: [],
  };
  await mkdir(path.dirname(output), { recursive: true });
  let pendingWrite = Promise.resolve();
  let proofWriteFailed = false;
  const writeProof = () => {
    pendingWrite = pendingWrite.then(async () => {
      if (proofWriteFailed) {
        proof.status = "failed";
        proof.complete = false;
      }
      try {
        const bytes = `${JSON.stringify(proof, null, 2)}\n`;
        await writeFile(`${output}.tmp`, bytes, { mode: 0o600 });
        await rename(`${output}.tmp`, output);
      } catch {
        if (!proofWriteFailed) {
          console.error("Simulator capability receipt write failed.");
          (proof.errors as string[]).push("proof-write:failed");
        }
        proofWriteFailed = true;
        proof.status = "failed";
        proof.complete = false;
      }
    });
    return pendingWrite;
  };
  let cleanup: (() => Promise<void>) | undefined;
  try {
    deadline = setTimeout(cancel, resolveCapabilityExecutionBudget(values["deadline-ms"]));
    deadline.unref();
    const native = await createNativeDependencies({
      mode: "compare",
      targetSha,
      signal: abort.signal,
      proof,
      capabilitySuite: true,
      onProgress: writeProof,
    });
    cleanup = native.cleanup;
    const result = await runSimulatorCapabilities(native.dependencies);
    proof.trials = result.trials;
    await native.assertCurrentSource();
    proof.status = result.complete && !proofWriteFailed ? "passed" : "failed";
  } catch (error) {
    const failure = error instanceof OperationError ? error : operationError("native-test", error);
    (proof.errors as string[]).push(failure.message);
    proof.diagnostics = [failure.diagnostic];
  } finally {
    try {
      await cleanup?.();
    } catch (error) {
      proof.status = "failed";
      (proof.errors as string[]).push(operationError("cleanup", error).message);
    }
    if (deadline) {
      clearTimeout(deadline);
    }
    if (abort.signal.aborted) {
      proof.status = "failed";
      const errors = proof.errors as string[];
      if (!errors.includes("native-test:cancelled")) {
        errors.push("native-test:cancelled");
      }
    }
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    proof.complete = proof.status === "passed";
    await writeProof();
  }
  process.exitCode = proof.status === "passed" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main().catch(() => {
    console.error("Simulator capability proof failed before its receipt could be written.");
    process.exitCode = 1;
  });
}
