import path from "node:path";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  appendQaChildOutput,
  createQaChildOutputCapture,
  QA_CHILD_STDERR_TAIL_BYTES,
  QA_CHILD_STDOUT_MAX_BYTES,
  readQaChildOutput,
} from "./child-output.js";
import { QaSuiteInfraError } from "./errors.js";
import { parseQaCliJsonOutput } from "./json.js";
import { verifyQaMemoryIndexCommand } from "./memory-index-oracle.js";
import { resolveQaNodeExecPath } from "./node-exec.js";
import type { QaSuiteRuntimeEnv, QaSuiteTimeoutEnv } from "./suite-runtime-types.js";

export async function runQaCli(
  env: Pick<QaSuiteRuntimeEnv, "gateway" | "repoRoot"> & QaSuiteTimeoutEnv,
  args: string[],
  opts?: { timeoutMs?: number; json?: boolean; env?: NodeJS.ProcessEnv },
): Promise<unknown> {
  const stdout = createQaChildOutputCapture();
  const command = env.gateway.cliCommand ?? {
    executablePath: await resolveQaNodeExecPath(),
    argsPrefix: [path.join(env.repoRoot, "dist", "index.js")],
    cwd: env.gateway.tempRoot,
  };
  const result = await runUtf8CommandWithTimeout(
    [command.executablePath, ...command.argsPrefix, ...args],
    {
      cwd: command.cwd,
      baseEnv: env.gateway.runtimeEnv,
      env: opts?.env,
      input: "",
      timeoutMs: resolveTimerTimeoutMs(
        opts?.timeoutMs,
        resolveTimeoutMs("plugin.qa-lab.cli-command", 60_000, env.cfg),
      ),
      killProcessTree: true,
      requireProcessTreeExtinction: true,
      killSignal: "SIGKILL",
      killGraceMs: 0,
      maxOutputBytes: QA_CHILD_STDERR_TAIL_BYTES,
      outputCapture: "tail",
      terminateOnOutputError: true,
      onOutputChunk: (chunk, stream) => {
        if (stream === "stdout") {
          appendQaChildOutput(stdout, chunk);
        }
      },
    },
  );
  const diagnostic = (stream: "stdout" | "stderr") => {
    const text = result[stream].trim();
    return result[`${stream}TruncatedBytes`] && text
      ? `[qa cli ${stream} truncated to last ${QA_CHILD_STDERR_TAIL_BYTES} bytes]\n${text}`
      : text;
  };
  let error: Error | undefined;
  if (result.termination === "timeout") {
    const diagnostics = (["stdout", "stderr"] as const)
      .map((stream) => {
        const text = diagnostic(stream);
        return text ? `${stream}:\n${text}` : "";
      })
      .filter(Boolean)
      .join("\n");
    error = new QaSuiteInfraError(
      "qa_cli_timeout",
      `qa cli timed out: openclaw ${args.join(" ")}${diagnostics ? `\n${diagnostics}` : ""}`,
    );
  } else if (result.code !== 0) {
    error = new Error(`qa cli failed (${result.code ?? "unknown"}): ${diagnostic("stderr")}`);
  } else if (stdout.exceeded) {
    error = new Error(
      `qa cli stdout exceeded ${QA_CHILD_STDOUT_MAX_BYTES} bytes; refusing to parse truncated output`,
    );
  }
  if (result.cleanup === "uncertain") {
    const cleanup = new Error("qa cli settlement failed: process-tree cleanup unconfirmed");
    throw error
      ? new AggregateError([error, cleanup], "qa cli command and settlement failed")
      : cleanup;
  }
  if (error) {
    throw error;
  }
  await verifyQaMemoryIndexCommand(args, (statusArgs) =>
    runQaCli(env, statusArgs, { ...opts, json: true }),
  );
  const text = readQaChildOutput(stdout).trim();
  if (!opts?.json) {
    return text;
  }
  return parseQaCliJsonOutput(text, args);
}
