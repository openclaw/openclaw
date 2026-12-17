import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { GATEWAY_SERVER_CAPS } from "../../packages/gateway-protocol/src/server-capabilities.js";
import { NODE_AGENT_CLI_INPUT_SUBMITTED } from "../infra/node-commands.js";
import { logWarn } from "../logger.js";
import type { CliBackendPlugin } from "../plugins/cli-backend.types.js";
import { loadBundledPluginPublicArtifactModuleFromCandidatesSync } from "../plugins/public-surface-loader.js";
import type { OpenClawPluginNodeHostCommandIo } from "../plugins/types.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import type { RunExit, SpawnSecretInput } from "../process/supervisor/types.js";
import { truncateUtf8Suffix } from "../utils/utf8-truncate.js";
import { prepareNodeClaudeSkillSession } from "./claude-skill-session.js";
import type { NodeHostClient } from "./client.js";
import type { ClaudeCliNodeRunParams } from "./invoke-agent-cli-claude-params.js";
import type { NodeInvokeRequestPayload, RunResult } from "./invoke-types.js";
import { createNodeInvokeProgressWriter } from "./node-invoke-progress.js";

const OUTPUT_CAP_BYTES = 200_000;
const STDERR_TAIL_BYTES = 20_000;
const TERMINAL_EVENT_MAX_BYTES = 1024 * 1024;

function isClaudeResultLine(line: string): boolean {
  if (Buffer.byteLength(line, "utf8") > TERMINAL_EVENT_MAX_BYTES) {
    return false;
  }
  return safeParseJsonRecord(line)?.type === "result";
}

export async function runClaudeCliNodeCommand(params: {
  client: NodeHostClient;
  frame: NodeInvokeRequestPayload;
  request: ClaudeCliNodeRunParams;
  argv: string[];
  cwd: string | undefined;
  env: Record<string, string> | undefined;
  secretInput?: SpawnSecretInput;
  timeoutMs: number | undefined;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  skillIo?: OpenClawPluginNodeHostCommandIo;
}): Promise<RunResult> {
  const cancelledResult = (): RunResult => ({
    exitCode: 130,
    timedOut: false,
    success: false,
    stdout: "",
    stderr: "Claude CLI invocation cancelled",
    error: null,
    truncated: false,
  });
  if (params.signal?.aborted) {
    return cancelledResult();
  }
  let promptDir: string | undefined;
  let skillSession: Awaited<ReturnType<typeof prepareNodeClaudeSkillSession>> | undefined;
  let cleanupSkillArtifacts: (() => Promise<void>) | undefined;
  let artifactCleanup: Promise<void> | undefined;
  let artifactCleanupStarted = false;
  let argv = params.argv;
  try {
    const runtime = loadBundledPluginPublicArtifactModuleFromCandidatesSync<{
      assertClaudeManagedRuntimeSupported: NonNullable<CliBackendPlugin["validateExecution"]>;
      CLAUDE_MANAGED_INPUT_ENV: Record<string, string>;
    }>({ dirName: "anthropic", artifactCandidates: ["cli-runtime-policy-api.js"] });
    if (!runtime) {
      throw new Error("Upgrade and restart this node host for managed Claude input.");
    }
    const env = {
      ...(params.env ?? process.env),
      CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
      ...runtime.CLAUDE_MANAGED_INPUT_ENV,
    };
    const invocation = argv.slice(0, argv.length - params.request.argv.length);
    if (invocation.length === 0) {
      throw new Error("Claude CLI invocation is missing its executable.");
    }
    params.assertCurrent?.();
    await runtime.assertClaudeManagedRuntimeSupported({
      command: invocation[0]!,
      leadingArgv: invocation.slice(1),
      cwd: params.cwd ?? process.cwd(),
      env,
      abortSignal: params.signal,
    });
    if (params.request.skillRuntime) {
      if (!params.skillIo) {
        throw new Error("Upgrade and restart this node host for Claude skill resources.");
      }
      skillSession = await prepareNodeClaudeSkillSession(params.skillIo);
      cleanupSkillArtifacts = skillSession.cleanup;
      argv = [...argv, ...skillSession.argv];
    }
    const systemPrompt = skillSession
      ? [skillSession.rewriteReferences(params.request.systemPrompt ?? ""), skillSession.catalog]
          .filter(Boolean)
          .join("\n\n")
      : params.request.systemPrompt;
    if (systemPrompt !== undefined) {
      promptDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-node-claude-prompt-"));
      const promptPath = path.join(promptDir, "system-prompt.md");
      await fs.writeFile(promptPath, systemPrompt, { mode: 0o600 });
      // Claude otherwise reuses the first prompt until compaction, even with a
      // new file on resume. Match the local runtime's systemPromptSnapshot: false.
      argv = [...argv, "--system-prompt-file", promptPath, "--system-prompt-snapshot", "off"];
    }
    if (params.signal?.aborted) {
      return cancelledResult();
    }
    const supervisor = getProcessSupervisor();
    const runId = randomUUID();
    let cancelled = false;
    let truncated = false;
    let outputBytes = 0;
    let stderr = "";
    let terminalLineBuffer = "";
    let terminalLineTouchesTruncation = false;
    let terminalResultLine: string | undefined;
    const decoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const terminalDecoder = new StringDecoder("utf8");
    const progress = createNodeInvokeProgressWriter({
      client: params.client,
      frame: params.frame,
      idleTimeoutMs: params.request.idleTimeoutMs,
      signal: params.signal,
      onError: () => supervisor.cancel(runId),
    });
    let stdoutQueue = Promise.resolve();
    const writeProgress = (text: string) => {
      if (!skillSession) {
        return progress.write(text);
      }
      stdoutQueue = stdoutQueue.then(() => skillSession!.writeStdout(text));
      void stdoutQueue.catch(() => supervisor.cancel(runId));
      return stdoutQueue;
    };
    const abortRun = () => {
      cancelled = true;
      supervisor.cancel(runId);
    };
    const retain = (chunk: Buffer) => {
      const remaining = Math.max(0, OUTPUT_CAP_BYTES - outputBytes);
      const retained = chunk.subarray(0, remaining);
      outputBytes += retained.length;
      truncated ||= retained.length !== chunk.length;
      return retained;
    };
    const captureTerminalLines = (raw: Buffer, touchesTruncation: boolean) => {
      terminalLineBuffer += terminalDecoder.write(raw);
      terminalLineTouchesTruncation ||= touchesTruncation;
      for (let newline = terminalLineBuffer.indexOf("\n"); newline >= 0;) {
        const line = terminalLineBuffer.slice(0, newline).replace(/\r$/u, "");
        terminalLineBuffer = terminalLineBuffer.slice(newline + 1);
        if (terminalLineTouchesTruncation && isClaudeResultLine(line)) {
          terminalResultLine = line;
        }
        terminalLineTouchesTruncation = touchesTruncation;
        newline = terminalLineBuffer.indexOf("\n");
      }
      if (Buffer.byteLength(terminalLineBuffer, "utf8") > TERMINAL_EVENT_MAX_BYTES) {
        terminalLineBuffer = "";
        terminalLineTouchesTruncation = false;
      }
    };

    let exit: RunExit | undefined;
    let runError: Error | undefined;
    params.signal?.addEventListener("abort", abortRun, { once: true });
    try {
      const runPromise = supervisor.spawn({
        runId,
        mode: "child",
        beforeSpawn: params.assertCurrent,
        argv,
        cwd: params.cwd,
        env,
        exactEnv: true,
        input:
          skillSession?.rewriteReferences(params.request.stdin ?? "") ?? params.request.stdin ?? "",
        secretInput: params.secretInput,
        onInputSubmitted: () => {
          if (params.client.serverCapabilities?.has(GATEWAY_SERVER_CAPS.NODE_CLI_INPUT_SUBMITTED)) {
            void writeProgress(NODE_AGENT_CLI_INPUT_SUBMITTED);
          }
        },
        timeoutMs: params.timeoutMs ?? params.request.timeoutMs,
        noOutputTimeoutMs: params.request.idleTimeoutMs,
        captureOutput: false,
        onStdoutRaw: (raw) => {
          const retained = retain(raw);
          captureTerminalLines(retained, false);
          if (retained.length < raw.length) {
            captureTerminalLines(raw.subarray(retained.length), true);
          }
          if (retained.length === 0) {
            if (!skillSession) {
              progress.queueHeartbeat();
            }
            return;
          }
          void writeProgress(decoder.write(retained));
        },
        onStderrRaw: (raw) => {
          retain(raw);
          stderr = truncateUtf8Suffix(`${stderr}${stderrDecoder.write(raw)}`, STDERR_TAIL_BYTES);
          if (!skillSession) {
            progress.queueHeartbeat();
          }
        },
      });
      if (params.signal?.aborted) {
        abortRun();
      }
      const run = await runPromise;
      if ((promptDir || cleanupSkillArtifacts) && run.waitForExtinction) {
        const ownedPromptDir = promptDir;
        const ownedSkillCleanup = cleanupSkillArtifacts;
        promptDir = undefined;
        cleanupSkillArtifacts = undefined;
        artifactCleanup = run
          .waitForExtinction()
          .then(async (outcome) => {
            if (outcome && outcome.status === "uncertain") {
              throw new Error(`Retaining Claude artifacts: ${outcome.reason}`, { cause: outcome });
            }
            artifactCleanupStarted = true;
            if (ownedPromptDir) {
              await fs.rm(ownedPromptDir, { recursive: true, force: true });
            }
            await ownedSkillCleanup?.();
          })
          .catch((error: unknown) => {
            logWarn(`Claude CLI system prompt cleanup failed: ${String(error)}`);
          });
      }
      exit = await run.wait();
    } catch (error) {
      runError = error instanceof Error ? error : new Error(String(error));
    } finally {
      params.signal?.removeEventListener("abort", abortRun);
      progress.stopHeartbeats();
    }

    void writeProgress(decoder.end());
    terminalLineBuffer += terminalDecoder.end();
    stderr = truncateUtf8Suffix(`${stderr}${stderrDecoder.end()}`, STDERR_TAIL_BYTES);
    if (terminalLineTouchesTruncation && isClaudeResultLine(terminalLineBuffer)) {
      terminalResultLine = terminalLineBuffer;
    }
    if (truncated && terminalResultLine) {
      void writeProgress(`\n${terminalResultLine}\n`);
    }
    await stdoutQueue.catch((error: unknown) => {
      runError = error instanceof Error ? error : new Error(String(error));
    });
    await progress.flush();
    progress.stop();

    const idleTimedOut = !cancelled && exit?.noOutputTimedOut === true;
    const timedOut = !cancelled && exit?.timedOut === true;
    const timeoutMessage = idleTimedOut
      ? "Claude CLI produced no output before the idle timeout"
      : timedOut
        ? "Claude CLI exceeded the hard timeout"
        : "";
    const finalError = progress.error ?? runError;
    return {
      exitCode: cancelled ? 130 : (exit?.exitCode ?? (timedOut ? 124 : 1)),
      timedOut,
      noOutputTimedOut: idleTimedOut,
      success: exit?.exitCode === 0 && !timedOut && !cancelled && !finalError,
      stdout: "",
      stderr: truncateUtf8Suffix(
        [
          stderr,
          timeoutMessage,
          cancelled ? "Claude CLI invocation cancelled" : "",
          finalError?.message,
        ]
          .filter(Boolean)
          .join("\n"),
        STDERR_TAIL_BYTES,
      ),
      error: finalError?.message ?? null,
      truncated,
    };
  } finally {
    try {
      await skillSession?.close();
    } finally {
      try {
        await cleanupSkillArtifacts?.();
      } finally {
        if (promptDir) {
          await fs.rm(promptDir, { recursive: true, force: true });
        }
        if (artifactCleanupStarted) {
          await artifactCleanup;
        }
      }
    }
  }
}
