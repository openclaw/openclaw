import { setTimeout as delay } from "node:timers/promises";
import {
  createSubsystemLogger,
  redactSensitiveText,
  redactToolPayloadText,
} from "openclaw/plugin-sdk/logging-core";
import type {
  WorkerResourceReceipt,
  WorkerRetentionPolicy,
} from "openclaw/plugin-sdk/plugin-entry";
import type { SpawnResult } from "openclaw/plugin-sdk/process-runtime";
import { shellEscape } from "openclaw/plugin-sdk/string-normalization-runtime";
import { escapeRegExp, sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { runCrabboxProcess } from "./crabbox-process.js";
import { crabboxResourceIdentityArgs } from "./crabbox-worker-resource-receipt.js";
import { CRABBOX_STOP_TIMEOUT_MS } from "./crabbox-worker-timeouts.js";

const MAX_OUTPUT_BYTES = 64 * 1024;
// Structured responses must retain complete fleet records, rather than diagnostic tails.
const MAX_JSON_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_COMMAND_DETAIL_CHARS = 512;

export function sanitizeCrabboxNotice(text: string): string {
  return sliceUtf16Safe(redactToolPayloadText(text).replace(/\s+/gu, " ").trim(), 0, 512);
}

export type LeaseCommandContext = {
  binary: string;
  id: string;
  provider: string;
  resourceReceipt?: WorkerResourceReceipt;
  retention?: WorkerRetentionPolicy;
  assertCurrent?: () => void;
};

export function leaseRunArgs(
  context: LeaseCommandContext,
  forwardedEnvNames: readonly string[] = [],
  envProfilePath?: string,
): string[] {
  return [
    "run",
    "--provider",
    context.provider,
    "--network",
    "public",
    "--tailscale=false",
    "--id",
    context.id,
    "--keep=true",
    // Workspace transfer is owned by the worker tunnel; lease scripts must not
    // rsync the gateway checkout into the box just to execute setup or diagnostics.
    "--no-sync",
    ...forwardedEnvNames.flatMap((name) => ["--allow-env", name]),
    ...(envProfilePath ? ["--env-from-profile", envProfilePath] : []),
    "--script-stdin",
  ];
}

export type CrabboxCommandRunner = typeof runCrabboxProcess;

export async function runCrabboxCommand(params: {
  action: string;
  args: string[];
  binary: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Uint8Array;
  signal?: AbortSignal;
  timeoutMs: number;
  assertCurrent?: () => void;
  killGraceMs?: number;
}): Promise<CrabboxCommandResult> {
  params.signal?.throwIfAborted();
  params.assertCurrent?.();
  const deadline = performance.now() + params.timeoutMs;
  const json = params.args.includes("--json");
  const maxStdoutBytes = json ? MAX_JSON_OUTPUT_BYTES : MAX_OUTPUT_BYTES;
  const idIndex = params.args.indexOf("--id");
  const leaseId = params.args[0] === "run" && idIndex >= 0 ? params.args[idIndex + 1] : undefined;
  const claimChanged = leaseId ? `lease ${leaseId} claim changed; retry` : undefined;
  let attemptTimeoutMs = params.timeoutMs;
  let result: SpawnResult;
  for (let attempt = 1; ; attempt += 1) {
    try {
      result = await runCrabboxProcess([params.binary, ...params.args], {
        timeoutMs: attemptTimeoutMs,
        maxOutputBytes: { stdout: maxStdoutBytes, stderr: MAX_OUTPUT_BYTES },
        killProcessTree: true,
        ...(params.killGraceMs === undefined ? {} : { killGraceMs: params.killGraceMs }),
        ...(params.env === undefined ? {} : { env: params.env }),
        ...(params.input === undefined ? {} : { input: params.input }),
        ...(params.signal ? { signal: params.signal } : {}),
      });
    } catch (error) {
      params.signal?.throwIfAborted();
      throw crabboxExecutionError(params.action, error);
    }
    // The runner owns child/tree settlement; cancellation must not release that custody early.
    params.signal?.throwIfAborted();
    // Crabbox v0.83.2 claim.go:1026 refuses run admission before script execution.
    // Remote exit-2 errors end with "remote command exited 2", not this diagnostic.
    const diagnostic = result.stderr.trimEnd();
    if (
      !claimChanged ||
      result.termination !== "exit" ||
      result.code !== 2 ||
      result.stdout.trim() !== "" ||
      !(diagnostic === claimChanged || diagnostic.endsWith(`\n${claimChanged}`)) ||
      attempt === 3
    ) {
      break;
    }
    const backoffMs = 100 + Math.floor(Math.random() * 100);
    if (deadline - performance.now() <= backoffMs) {
      break;
    }
    createSubsystemLogger("gateway/worker-environments").info(
      `Crabbox ${params.action}: retrying lease ${leaseId} admission after a claim conflict (${attempt}/2)`,
    );
    await delay(backoffMs, undefined, { signal: params.signal });
    params.signal?.throwIfAborted();
    attemptTimeoutMs = Math.floor(deadline - performance.now());
    if (attemptTimeoutMs <= 0) {
      break;
    }
  }
  if (json && result.stdoutTruncatedBytes) {
    throw new Error(
      `Crabbox ${params.action} output was truncated at ${maxStdoutBytes} bytes. Run the Crabbox command directly to inspect the complete output.`,
    );
  }
  if (
    params.args[0] !== "run" ||
    result.termination !== "exit" ||
    result.code !== 7 ||
    !result.stderr.includes("pending signed finish:")
  ) {
    return result;
  }
  let finishRecoveryCommand =
    "crabbox receipt <run-id> --recover <file> --expected-signer <signer> --expected-finish-sha256 <digest> (use the original Crabbox diagnostic pins)";
  const pending = result.stderr.match(
    /pending signed finish: run="(run_[a-zA-Z0-9]+)" file=("(?:[^"\\\r\n]|\\.)*") signer=(sha256:[a-f0-9]{64}) finish-sha256=(sha256:[a-f0-9]{64}); use receipt --recover with these original pins/u,
  );
  if (pending) {
    try {
      const [, runId, quotedFile, signer, digest] = pending;
      const file: unknown = JSON.parse(quotedFile!);
      if (typeof file === "string" && file) {
        const args = [
          "receipt",
          runId!,
          "--recover",
          file,
          "--expected-signer",
          signer!,
          "--expected-finish-sha256",
          digest!,
        ];
        finishRecoveryCommand = [params.binary, ...args]
          .map((arg) => (/^[\w./:=+-]+$/u.test(arg) ? arg : shellEscape(arg)))
          .join(" ");
        const timeoutMs = Math.floor(deadline - performance.now());
        if (timeoutMs > 0) {
          // Reconcile the original finish only. Never replay the workload or its stdin.
          const recovery = await runCrabboxCommand({
            action: "finish recovery",
            binary: params.binary,
            args,
            env: params.env,
            signal: params.signal,
            killGraceMs: params.killGraceMs,
            timeoutMs,
          });
          if (recovery.termination === "exit" && recovery.code === 0) {
            const receipt: unknown = JSON.parse(recovery.stdout);
            if (
              typeof receipt === "object" &&
              receipt !== null &&
              "exit_code" in receipt &&
              typeof receipt.exit_code === "number" &&
              Number.isInteger(receipt.exit_code) &&
              receipt.exit_code >= 0
            ) {
              createSubsystemLogger("gateway/worker-environments").warn(
                `Crabbox ${params.action}: recovered signed finish for ${runId} (exit code ${receipt.exit_code})`,
              );
              return { ...result, code: receipt.exit_code };
            }
          }
        }
      }
    } catch {
      params.signal?.throwIfAborted();
      // Keep the original failure and pins when receipt submission or parsing fails.
    }
  }
  return { ...result, finishRecoveryCommand };
}

export function crabboxExecutionError(action: string, cause: unknown): Error {
  const message =
    cause instanceof Error
      ? cause.message
      : typeof cause === "string"
        ? cause
        : "unknown runner failure";
  const detail = redactToolPayloadText(message).replace(/\s+/gu, " ").trim();
  return new Error(
    `Crabbox ${action} execution failed: ${sliceUtf16Safe(detail, -MAX_COMMAND_DETAIL_CHARS)}`,
  );
}

function crabboxCommandDetail(result: SpawnResult): string {
  const raw = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  if (!raw) {
    return "";
  }
  const compressed = redactSensitiveText(raw).replace(/\s+/gu, " ");
  // Failure diagnoses come last; Crabbox's fixed banner is leading boilerplate.
  // Keep stderr last, matching the per-stream suffix capture in src/process/exec-output.ts.
  const tailMarker = "... ";
  return compressed.length <= MAX_COMMAND_DETAIL_CHARS
    ? `: ${compressed}`
    : `: ${tailMarker}${sliceUtf16Safe(compressed, tailMarker.length - MAX_COMMAND_DETAIL_CHARS)}`;
}

type CrabboxCommandResult = SpawnResult & {
  coordinatorAttempts?: number;
  coordinatorDetail?: string;
  finishRecoveryCommand?: string;
};

export function crabboxCommandError(action: string, result: CrabboxCommandResult): Error {
  const attempts = result.coordinatorAttempts
    ? ` (after ${result.coordinatorAttempts} attempts)`
    : "";
  const detail = crabboxCommandDetail(result) || result.coordinatorDetail || "";
  const recovery = result.finishRecoveryCommand
    ? `. Recover with: ${result.finishRecoveryCommand}`
    : "";
  if (result.termination !== "exit") {
    return new Error(
      `Crabbox ${action} did not exit normally (${result.termination})${detail}${attempts}`,
    );
  }
  return new Error(
    `Crabbox ${action} failed with exit code ${result.code ?? "unknown"}${detail}${attempts}${recovery}`,
  );
}

export function crabboxCommandOutput(action: string, result: SpawnResult): string {
  if (result.termination !== "exit" || result.code !== 0) {
    throw crabboxCommandError(action, result);
  }
  return result.stdout;
}

export function parseCrabboxJson(stdout: string, action: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`Crabbox ${action} returned invalid JSON`);
  }
}

function isCoordinatorTransportFailure(result: SpawnResult): boolean {
  if (result.termination !== "exit" || result.code === null || result.code === 0) {
    return false;
  }
  let hasLeaseTimeout = false;
  const lines = `${result.stderr}\n${result.stdout}`.trim().split(/[\r\n]+/u);
  return (
    lines.every((line) => {
      const diagnostic = line.replace(/^warning: could not inspect lease before release: /u, "");
      if (
        /^(?:context deadline exceeded\s+)?(?:Get|Post) "https:\/\/[^/\s"]+\/v1\/leases\/[^/\s"?]+(?:\/(?:release|heartbeat))?(?:\?[^\s"]*)?": context deadline exceeded$/u.test(
          diagnostic,
        )
      ) {
        hasLeaseTimeout = true;
        return true;
      }
      // Any other output may be from a remote script that already started.
      return (
        diagnostic === "context deadline exceeded" ||
        /^coordinator read retry \d+\/\d+ reason=timeout$/u.test(diagnostic)
      );
    }) && hasLeaseTimeout
  );
}

export function isFixedLeaseIdUnsupported(result: SpawnResult, provider: string): boolean {
  return (
    result.termination === "exit" &&
    result.code === 2 &&
    result.stdout.trim() === "" &&
    result.stderr.trim() === `provider=${provider} does not support fixed idempotent lease IDs`
  );
}

/** Only fixed-lease callers opt in; allocation keeps Gateway replay ownership. */
export async function runCrabboxCommandWithCoordinatorRetry(
  params: Parameters<typeof runCrabboxCommand>[0],
): Promise<CrabboxCommandResult> {
  const deadline = performance.now() + params.timeoutMs;
  let timeoutMs = params.timeoutMs;
  let coordinatorDetail: string | undefined;
  for (let attempt = 1; ; attempt += 1) {
    const result = await runCrabboxCommand({ ...params, timeoutMs });
    // This exact native conflict precedes execution of the fixed-lease command.
    const transient =
      isCoordinatorTransportFailure(result) ||
      (result.termination === "exit" &&
        result.code === 4 &&
        result.stdout.trim() === "" &&
        result.stderr.trim() === "lease_id_conflict: fixed claim changed during resolution; retry");
    if (transient) {
      coordinatorDetail = crabboxCommandDetail(result);
    }
    const observed =
      transient || attempt > 1
        ? { ...result, coordinatorAttempts: attempt, coordinatorDetail }
        : result;
    const backoffMs = 1_000 * 2 ** (attempt - 1);
    if (!transient || attempt === 3 || deadline - performance.now() <= backoffMs) {
      return observed;
    }
    await delay(backoffMs, undefined, { signal: params.signal });
    params.signal?.throwIfAborted();
    timeoutMs = deadline - performance.now();
    if (timeoutMs <= 0) {
      return observed;
    }
  }
}

export function isUnrecognizedLease(
  result: SpawnResult,
  identifier: string,
  action: "inspect" | "stop",
  requireConfirmedAbsence = false,
): boolean {
  const output = `${result.stderr}\n${result.stdout}`;
  if (
    result.termination !== "exit" ||
    result.code === null ||
    result.code === 0 ||
    !new RegExp(`(?:^|[^\\w-])${escapeRegExp(identifier)}(?=$|[^\\w-])`, "u").test(output) ||
    /\b(?:access\s+denied|auth|authentication|authorization|credentials?|forbidden|permission|token|unauthorized)\b/iu.test(
      output,
    )
  ) {
    return false;
  }
  if (/\bcoordinator\b/iu.test(output)) {
    const responses = output
      .trim()
      .split(/[\r\n]+/u)
      .map((line) =>
        line.match(
          /^(?:warning: could not inspect lease before release: )?coordinator (GET|POST) (?:https?:\/\/[^/\s]+)?\/v1\/leases\/([^/:?\s]+)(\/release)?(?:\?[^\s:]*)?:[ \t]*http (\d{3})\b([^\r\n]*)$/iu,
        ),
      );
    const hasRead = responses.some(
      (response) =>
        response?.[1] === "GET" &&
        response[2] === identifier &&
        !response[3] &&
        response[4] === "404",
    );
    if (action === "inspect") {
      return hasRead;
    }
    // A missing read alone cannot attest release. Accept only complete, matching
    // read/release not_found diagnostics, with no other failure output.
    return (
      hasRead &&
      responses.some((response) => response?.[1] === "POST" && response[3] === "/release") &&
      responses.every(
        (response) =>
          response?.[2] === identifier &&
          response[4] === "404" &&
          (response[1] === "GET" ? !response[3] : response[3] === "/release") &&
          /^:\s*(?:not_found|\{\s*"error"\s*:\s*"not_found"\s*\})\s*$/u.test(response[5] ?? ""),
      )
    );
  }
  if (requireConfirmedAbsence) {
    // Other text-only misses can describe lost local custody, not provider absence.
    return result.code === 4 && output.trim() === `aws instance not found: ${identifier}`;
  }
  return (
    (result.code === 4 &&
      (/\b(?:was\s+)?not found\b/iu.test(output) ||
        /\bno longer exists\b/iu.test(output) ||
        /\b(?:points to|is bound to) (?:a )?missing (?:instance|sandbox)\b/iu.test(output) ||
        /\bdisappeared before release\b/iu.test(output) ||
        /\bunknown blacksmith testbox(?:\s|:)/iu.test(output) ||
        (action === "inspect" &&
          (/\bis not claimed by Crabbox\b/iu.test(output) ||
            /\bwandb sandbox "[^"\r\n]+" has no matching local ownership claim\b/iu.test(
              output,
            ))) ||
        /\bunknown lease(?:\s|:)/iu.test(output))) ||
    (action === "inspect" &&
      result.code === 5 &&
      /\bcoder workspace "[^"\r\n]+" not found\b/iu.test(output))
  );
}

export async function stopCrabboxLease(params: {
  binary: string;
  id: string;
  provider: string;
  warn: (message: string) => void;
  resourceReceipt?: WorkerResourceReceipt;
  retention?: WorkerRetentionPolicy;
  assertCurrent?: () => void;
  onCleanupAccepted?: () => void;
  signal?: AbortSignal;
}): Promise<void> {
  const deadline = performance.now() + CRABBOX_STOP_TIMEOUT_MS;
  if (params.retention && !params.resourceReceipt) {
    throw new Error("Crabbox retained teardown requires the original resource receipt");
  }
  const stop = async (wait: boolean): Promise<"released" | "accepted" | "blocking"> => {
    const timeoutMs = deadline - performance.now();
    if (timeoutMs <= 0) {
      throw new Error("Crabbox stop exceeded its cleanup deadline");
    }
    params.assertCurrent?.();
    let result = await runCrabboxCommandWithCoordinatorRetry({
      action: "stop",
      assertCurrent: params.assertCurrent,
      args: [
        "stop",
        "--provider",
        params.provider,
        "--id",
        params.id,
        ...(params.resourceReceipt ? crabboxResourceIdentityArgs(params.resourceReceipt) : []),
        ...(!wait ? ["--wait=false"] : []),
      ],
      binary: params.binary,
      timeoutMs,
      signal: params.signal,
    });
    if (
      !wait &&
      result.termination === "exit" &&
      result.code === 2 &&
      result.stdout.trim() === "" &&
      result.stderr.trim() === "--wait=false requires an ordinary coordinator-backed stop"
    ) {
      return "blocking";
    }
    const output = `${result.stderr}\n${result.stdout}`;
    if (
      params.provider === "azure" &&
      result.termination === "exit" &&
      result.code === 4 &&
      output.includes("Azure fixed lease cannot be adopted without its create intent")
    ) {
      // Recovery shares the cleanup allowance reserved by the provider lifecycle.
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        throw new Error("Crabbox stop timed out before Azure fixed-lease recovery", {
          cause: crabboxCommandError("stop", result),
        });
      }
      result = await runCrabboxCommandWithCoordinatorRetry({
        action: "stop recovery",
        assertCurrent: params.assertCurrent,
        args: [
          "stop",
          "--provider",
          params.provider,
          "--id",
          params.id,
          "--force",
          ...(!wait ? ["--wait=false"] : []),
        ],
        binary: params.binary,
        timeoutMs: remainingMs,
        signal: params.signal,
      });
    }
    params.assertCurrent?.();
    if (!params.resourceReceipt && isUnrecognizedLease(result, params.id, "stop")) {
      params.warn(
        `Crabbox lease ${params.id} (provider ${params.provider}) is absent; treating stop as already released`,
      );
      return "released";
    }
    crabboxCommandOutput("stop", result);
    return wait ? "released" : "accepted";
  };
  if (params.onCleanupAccepted) {
    const result = await stop(false);
    if (result === "released") {
      return;
    }
    if (result === "accepted") {
      params.onCleanupAccepted();
    }
  }
  // Terminal inspection can still describe a billable resource. Crabbox's waiting
  // stop owns physical-release proof; both calls share one bounded cleanup budget.
  await stop(true);
}
