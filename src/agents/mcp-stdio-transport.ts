import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
  SdkError,
  SdkErrorCode,
  isJSONRPCRequest,
  serializeMessage,
  type Transport,
  type JSONRPCMessage,
} from "@modelcontextprotocol/client";
import { getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { formatErrorMessage as formatUnredactedErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { captureMcpTrace } from "../infra/diagnostic-trace-propagation.js";
import { isErrno } from "../infra/errno.js";
import { materializeErrorStack, throwCollectedErrors } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { mergeProcessEnv } from "../infra/process-env.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  closeOwnedStdioProcess,
  createOwnedStdioProcess,
  isOwnedStdioRelayFailure,
  OwnedStdioCleanupError,
  type OwnedStdioProcess,
} from "../process/owned-stdio.js";
import { runWithSpawnBrokerAdmission } from "../process/spawn-broker/admission.js";
import type { ProcessCleanupResult } from "../process/supervisor/types.js";
import { parseMcpDockerCommand } from "./mcp-docker-command.js";
import { McpStdioFrameDecoder } from "./mcp-stdio-frame-decoder.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

const log = createSubsystemLogger("mcp/stdio");

type McpStdioDecoder = Pick<McpStdioFrameDecoder, "append" | "readMessage" | "clear">;

type McpStdioExit = { code: number | null; signal: NodeJS.Signals | null };

type OpenClawStdioServerParameters = {
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  exactEnv?: true;
  decoder?: McpStdioDecoder;
  cwd?: string;
  prepareDataDir?: string;
  allowsTraceContext?: (env: NodeJS.ProcessEnv, started: Pick<OwnedStdioProcess, "pid">) => boolean;
};

function withMcpTrace(message: JSONRPCMessage): JSONRPCMessage {
  if (!isJSONRPCRequest(message) || message.params?._meta?.traceparent !== undefined) {
    return message;
  }
  const trace = captureMcpTrace(true, message.method);
  if (!trace) {
    return message;
  }
  return {
    ...message,
    params: { ...message.params, _meta: { ...trace, ...message.params?._meta } },
  };
}

export class OpenClawStdioClientTransport extends EventTarget implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  onexit?: (exit: McpStdioExit) => void;

  private readonly readBuffer: McpStdioDecoder;
  private readonly stderrStream = new PassThrough();
  private process?: OwnedStdioProcess;
  private propagateTraceContext = false;
  private starting?: Promise<void>;
  private closing?: Promise<void>;
  private forceRequested = false;
  private closeNotified = false;
  private readonly startupAbort = new AbortController();
  private startupExit?: number;
  private startupCleanupError?: OwnedStdioCleanupError;
  private cleanup?: ProcessCleanupResult;
  private docker?: Awaited<
    ReturnType<typeof import("./mcp-docker-custody.js").prepareMcpDockerLaunch>
  >;

  constructor(private readonly serverParams: OpenClawStdioServerParameters) {
    super();
    this.readBuffer =
      serverParams.decoder ?? new McpStdioFrameDecoder(STDIO_DEFAULT_MAX_BUFFER_SIZE, "transport");
  }

  async start(): Promise<void> {
    if (this.starting || this.closing) {
      throw new Error(
        "OpenClawStdioClientTransport already started or closed; Client.connect() starts transports automatically.",
      );
    }
    this.starting = this.startProcess();
    return this.starting;
  }

  private async startProcess(): Promise<void> {
    const prepareDataDir = this.serverParams.prepareDataDir?.trim();
    if (prepareDataDir) {
      try {
        await fs.mkdir(prepareDataDir, { recursive: true });
      } catch (error) {
        const failure = new Error(
          `unable to prepare PLUGIN_DATA directory "${prepareDataDir}": ${formatErrorMessage(error)}`,
          { cause: error },
        );
        materializeErrorStack(failure);
        throw failure;
      }
    }

    if (this.closing || this.startupAbort.signal.aborted) {
      const failure = new Error("MCP stdio transport is closed");
      materializeErrorStack(failure);
      throw failure;
    }

    try {
      const env = this.serverParams.exactEnv
        ? mergeProcessEnv([this.serverParams.env])
        : mergeProcessEnv([getDefaultEnvironment(), this.serverParams.env]);
      const parsed = parseMcpDockerCommand(this.serverParams.command, this.serverParams.args);
      if (parsed.kind === "unsafe") {
        log.warn(
          `Docker MCP container custody unavailable: ${parsed.reason}. Use a direct docker run argument array for automatic cleanup.`,
        );
      } else if (parsed.kind === "docker") {
        const { prepareMcpDockerLaunch } = await import("./mcp-docker-custody.js");
        this.docker = await prepareMcpDockerLaunch(parsed, env, this.serverParams.cwd);
      }
      if (this.closing || this.startupAbort.signal.aborted) {
        throw new Error("MCP stdio transport is closed");
      }
      const child = await runWithSpawnBrokerAdmission("mcp", () =>
        createOwnedStdioProcess({
          argv: this.docker
            ? [this.docker.command, ...this.docker.args]
            : [this.serverParams.command, ...(this.serverParams.args ?? [])],
          cwd: this.serverParams.cwd,
          env: this.docker?.env ?? env,
          ...(this.serverParams.exactEnv ? { exactEnv: true as const } : {}),
          ...(this.docker
            ? { assertCurrent: this.docker.assertCurrent }
            : { abortSignal: this.startupAbort.signal }),
          ...(this.docker ? {} : { terminateOnHostLoss: true as const }),
          stderrDestination: this.stderrStream,
        }),
      );
      this.process = child;
      this.propagateTraceContext = this.serverParams.allowsTraceContext?.(env, child) === true;
      child.onError((error) => this.notifyError(error));
      let sawStdout = false;
      const receive = (chunk: Buffer) => {
        if (this.closing) {
          return;
        }
        try {
          sawStdout ||= chunk.length > 0;
          this.readBuffer.append(chunk);
          this.processReadBuffer();
        } catch (error) {
          this.notifyError(error instanceof Error ? error : new Error(String(error)));
          void this.close().catch(() => {});
        }
      };
      child.onStdout((text) => {
        if (!child.supportsRawOutput) {
          receive(Buffer.from(text));
        }
      }, receive);
      void child.wait().then(
        (exit) => {
          if (!this.closing && !sawStdout && (exit.code === 126 || exit.code === 127)) {
            this.startupExit = exit.code;
          }
          try {
            this.dispatchEvent(new Event("exit"));
            this.onexit?.(exit);
          } catch (error) {
            this.notifyError(error instanceof Error ? error : new Error(String(error)));
          } finally {
            void this.close().catch(() => {});
            this.notifyClosed();
          }
        },
        (error: unknown) => {
          this.notifyError(error instanceof Error ? error : new Error(String(error)));
          void this.close().catch(() => {});
          this.notifyClosed();
        },
      );
    } catch (error) {
      materializeErrorStack(error);
      if (error instanceof OwnedStdioCleanupError) {
        this.startupCleanupError = error;
        recordAgentCleanupFailure();
      }
      if (this.docker && !this.process) {
        const cleanup = this.docker
          .close(this.startupCleanupError ? undefined : Promise.resolve())
          .catch((cleanupError: unknown) => {
            recordAgentCleanupFailure();
            this.notifyError(
              cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)),
            );
          });
        if (!this.startupCleanupError) {
          await cleanup;
        }
      }
      this.notifyError(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  launchFailureHint(error: unknown, diagnostic: string): string | undefined {
    if (this.docker) {
      return undefined;
    }
    const { command } = this.serverParams;
    let reason: string;
    if (
      isErrno(error) &&
      error.path === command &&
      !isOwnedStdioRelayFailure(error) &&
      (error.syscall === "spawn" || error.syscall === `spawn ${command}`) &&
      (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EACCES")
    ) {
      reason = `could not start (${error.code})`;
    } else if (
      this.startupExit !== undefined &&
      error instanceof SdkError &&
      (error.code === SdkErrorCode.EraNegotiationFailed ||
        error.code === SdkErrorCode.ConnectionClosed)
    ) {
      reason = `exited with code ${this.startupExit} during startup`;
    } else {
      return undefined;
    }
    const name = path.basename(command);
    // A rule may mask the executable only in the original spawn error or its full path.
    const label =
      /^[a-zA-Z0-9_.+-]{1,80}$/.test(name) &&
      diagnostic === formatUnredactedErrorMessage(error) &&
      redactToolPayloadText(command) === command &&
      (name === command || redactToolPayloadText(name) === name)
        ? ` "${name}"`
        : "";
    return `Stdio launcher${label} ${reason}. Check that the program is installed and executable, then verify the working directory and PATH in the Gateway environment.`;
  }

  get stderr() {
    return this.stderrStream;
  }

  get pid() {
    return this.process?.pid ?? null;
  }

  get cleanupResult() {
    return this.cleanup;
  }

  private notifyError(error: Error): void {
    this.dispatchEvent(new Event("error"));
    this.onerror?.(error);
  }

  private notifyClosed(): void {
    if (this.closeNotified) {
      return;
    }
    this.closeNotified = true;
    this.onclose?.();
  }

  private processReadBuffer() {
    while (!this.closing) {
      try {
        const message = this.readBuffer.readMessage();
        if (message === null) {
          break;
        }
        this.onmessage?.(message);
      } catch (error) {
        this.notifyError(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.starting?.catch(() => undefined);
      try {
        const failures: unknown[] = [];
        if (this.docker) {
          try {
            await this.docker.close(
              this.process?.wait() ?? (this.startupCleanupError ? undefined : Promise.resolve()),
            );
          } catch (error) {
            failures.push(error);
          }
        }
        if (this.startupCleanupError) {
          failures.push(this.startupCleanupError);
        }
        if (this.process) {
          try {
            this.cleanup = await closeOwnedStdioProcess(this.process, {
              force: this.forceRequested,
            });
          } catch (error) {
            failures.push(error);
          }
        }
        throwCollectedErrors(failures, "MCP container and host-process cleanup failed");
      } catch (error) {
        materializeErrorStack(error);
        recordAgentCleanupFailure();
        throw error;
      } finally {
        this.process = undefined;
        this.readBuffer.clear();
        this.stderrStream.end();
        this.notifyClosed();
      }
    })();
    void this.closing.catch(() => recordAgentCleanupFailure());
    return this.closing;
  }

  retire(): Promise<void> {
    const closing = this.close();
    this.readBuffer.clear();
    this.notifyClosed();
    return closing;
  }

  terminate(): Promise<void> {
    if (!this.docker) {
      this.process?.kill("SIGTERM");
    }
    return this.retire();
  }

  forceClose(): Promise<void> {
    this.forceRequested = true;
    if (this.starting && !this.process) {
      this.startupAbort.abort();
    }
    if (this.docker) {
      this.docker.force();
    } else {
      this.process?.kill("SIGKILL");
    }
    return this.close();
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.closing ? undefined : this.process?.stdin;
      if (!stdin) {
        throw new Error("Not connected");
      }
      const json = serializeMessage(this.propagateTraceContext ? withMcpTrace(message) : message);
      stdin.write(json, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }
}
