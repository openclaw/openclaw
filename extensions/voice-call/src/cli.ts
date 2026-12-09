import { realpath } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { readRegularFile } from "openclaw/plugin-sdk/file-access-runtime";
import { MAX_TCP_PORT } from "openclaw/plugin-sdk/number-runtime";
import { withVoiceCallCliStateOwner } from "openclaw/plugin-sdk/realtime-voice";
import {
  isRecord,
  normalizeOptionalLowercaseString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { CallBriefSchema, type CallBrief } from "./call-brief.js";
import { registerVoiceCallLogs } from "./cli-call-log.js";
import { parseCliInteger, writeCliJson, writeCliLine } from "./cli-command-io.js";
import {
  callVoiceCallGateway,
  initiateVoiceCall,
  pollContinueGateway,
  resolveContinueTimeout,
  resolveOperationTimeout,
  runGatewayManagerCommand,
} from "./cli-gateway-call.js";
import {
  resolveVoiceCallStreamExposurePaths,
  validateProviderConfig,
  type VoiceCallConfig,
} from "./config.js";
import { findCallInStore, loadActiveCallsFromStore } from "./manager/store.js";
import { resolveVoiceCallAgentId } from "./resolve-call-agent-id.js";
import { setVoiceCallStateRuntime, type VoiceCallStateRuntime } from "./runtime-state.js";
import type { VoiceCallRuntime } from "./runtime.js";
import { resolveDefaultVoiceCallStoreDir } from "./store-path.js";
import { resolveUserPath } from "./utils.js";
import { resolveWebhookExposureStatus } from "./webhook-exposure.js";
import {
  cleanupTailscaleExposureRoute,
  getTailscaleSelfInfo,
  setupTailscaleExposureRoutes,
} from "./webhook/tailscale.js";
const briefFileDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function readCliBrief(options: {
  brief?: string;
  briefFile?: string;
}): Promise<CallBrief | undefined> {
  if (options.brief && options.briefFile) {
    throw new Error("Use either --brief or --brief-file");
  }
  let raw = options.brief;
  if (options.briefFile) {
    const { buffer } = await readRegularFile({
      filePath: await realpath(resolveUserPath(options.briefFile)),
    });
    // Replacement decoding would silently change the task sent to the call owner.
    try {
      raw = briefFileDecoder.decode(buffer);
    } catch (error) {
      throw new Error(
        `Brief file must be valid UTF-8: ${options.briefFile}. Re-save it as UTF-8 and retry.`,
        { cause: error },
      );
    }
  }
  if (raw === undefined) {
    return undefined;
  }
  if (raw.length > 16000) {
    throw new Error("Brief input is too large");
  }
  const value =
    options.briefFile || raw.trimStart().startsWith("{") || raw.trimStart().startsWith("[")
      ? JSON.parse(raw)
      : { task: raw };
  return CallBriefSchema.parse(value);
}
function resolveMode(input: string): "off" | "serve" | "funnel" {
  const raw = normalizeOptionalLowercaseString(input) ?? "";
  if (raw === "serve" || raw === "off") {
    return raw;
  }
  return "funnel";
}

function resolveDefaultStorePath(config: VoiceCallConfig): string {
  const base = config.store?.trim()
    ? resolveUserPath(config.store)
    : resolveDefaultVoiceCallStoreDir();
  return path.join(base, "calls.jsonl");
}

function buildSetupStatus(config: VoiceCallConfig, coreConfig: OpenClawConfig) {
  const validation = validateProviderConfig(config);
  const webhookExposure = resolveWebhookExposureStatus(config);
  const checks = [
    {
      id: "plugin-enabled",
      ok: config.enabled,
      message: config.enabled
        ? "Voice Call plugin is enabled"
        : "Enable plugins.entries.voice-call.enabled",
    },
    {
      id: "provider",
      ok: Boolean(config.provider),
      message: config.provider
        ? `Provider configured: ${config.provider}`
        : "Set plugins.entries.voice-call.config.provider",
    },
    {
      id: "provider-config",
      ok: validation.valid,
      message: validation.valid
        ? "Provider credentials/config look complete"
        : validation.errors.join("; "),
    },
    {
      id: "webhook-exposure",
      ok: webhookExposure.ok,
      message: webhookExposure.message,
    },
    {
      id: "mode",
      ok: !(config.streaming.enabled && config.realtime.enabled),
      message:
        config.streaming.enabled && config.realtime.enabled
          ? "streaming.enabled and realtime.enabled cannot both be true"
          : config.realtime.enabled
            ? `Realtime voice enabled (${config.realtime.provider ?? "first registered provider"})`
            : config.streaming.enabled
              ? `Streaming transcription enabled (${config.streaming.provider ?? "first registered provider"})`
              : "Notify/conversation calls use normal TTS/STT flow",
    },
  ];
  try {
    const agentId = resolveVoiceCallAgentId(config, coreConfig);
    checks.push({ id: "agent-owner", ok: true, message: `Response agent: ${agentId}` });
  } catch (error) {
    checks.push({ id: "agent-owner", ok: false, message: formatErrorMessage(error) });
  }
  return {
    ok: checks.every((check) => check.ok),
    checks,
  };
}

function writeSetupStatus(status: ReturnType<typeof buildSetupStatus>): void {
  writeCliLine("Voice Call setup: %s", status.ok ? "OK" : "needs attention");
  for (const check of status.checks) {
    writeCliLine("%s %s: %s", check.ok ? "OK" : "FAIL", check.id, check.message);
  }
}

async function runWithStandaloneRuntime(
  createRuntime: () => Promise<VoiceCallRuntime>,
  run: (ensureRuntime: () => Promise<VoiceCallRuntime>, signal?: AbortSignal) => Promise<void>,
  interruptGateway = false,
  admitSource = false,
): Promise<void> {
  if (admitSource) {
    return withVoiceCallCliStateOwner(() =>
      runWithStandaloneRuntime(createRuntime, run, interruptGateway),
    );
  }
  let runtime: Promise<VoiceCallRuntime> | undefined;
  const interrupted = createDeferred();
  const cancellation = new AbortController();
  let exitSignal: "SIGINT" | "SIGTERM" | undefined;
  const interrupt = (signal: "SIGINT" | "SIGTERM") => {
    exitSignal ??= signal;
    process.exitCode = exitSignal === "SIGINT" ? 130 : 143;
    cancellation.abort();
    interrupted.resolve();
  };
  const onSigint = () => interrupt("SIGINT");
  const onSigterm = () => interrupt("SIGTERM");
  const listen = () => {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  };
  try {
    if (interruptGateway) {
      listen();
    }
    await run(
      async () => {
        if (!runtime) {
          if (!interruptGateway) {
            listen();
          }
          runtime = createRuntime();
        }
        const active = await runtime;
        if (exitSignal) {
          if (interruptGateway) {
            cancellation.signal.throwIfAborted();
          }
          throw new Error(`Voice call command interrupted by ${exitSignal}`);
        }
        return active;
      },
      interruptGateway ? cancellation.signal : undefined,
    );
    // A standalone webhook continues serving after the call ID is printed.
    // Retain its command owner so scheduler teardown cannot run at action return.
    if (runtime) {
      await interrupted.promise;
    }
  } catch (error) {
    if (
      !interruptGateway ||
      !cancellation.signal.aborted ||
      !(error instanceof Error) ||
      error.name !== "AbortError"
    ) {
      throw error;
    }
  } finally {
    try {
      const active = await runtime?.catch(() => undefined);
      await active?.stop();
    } finally {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
  }
}

export function registerVoiceCallCli(params: {
  program: Command;
  config: VoiceCallConfig;
  coreConfig: OpenClawConfig;
  ensureRuntime: () => Promise<VoiceCallRuntime>;
  stateRuntime?: VoiceCallStateRuntime["state"];
}) {
  const { program, config, coreConfig, ensureRuntime: createRuntime, stateRuntime } = params;
  const ensureHistoryStateRuntime = (): void => {
    if (stateRuntime) {
      setVoiceCallStateRuntime({ state: stateRuntime });
    }
  };
  const root = program
    .command("voicecall")
    .description("Voice call utilities")
    .addHelpText("after", () => `\nDocs: https://docs.openclaw.ai/cli/voicecall\n`);
  const managerAction = (
    command: Pick<
      Parameters<typeof runGatewayManagerCommand>[0],
      | "gatewayCall"
      | "managerFallback"
      | "failureLabel"
      | "resolveGatewayPayload"
      | "acceptedCallId"
    >,
  ) =>
    runWithStandaloneRuntime(
      createRuntime,
      (ensureRuntime) => runGatewayManagerCommand({ config, ensureRuntime, ...command }),
      false,
      Boolean(command.acceptedCallId),
    );

  root
    .command("setup")
    .description("Show Voice Call provider and webhook setup status")
    .option("--json", "Print machine-readable JSON")
    .action((options: { json?: boolean }) => {
      const status = buildSetupStatus(config, coreConfig);
      if (options.json) {
        writeCliJson(status);
        return;
      }
      writeSetupStatus(status);
    });

  root
    .command("smoke")
    .description("Check Voice Call readiness and optionally place a short outbound test call")
    .option("-t, --to <phone>", "Phone number to call for a live smoke")
    .option(
      "--message <text>",
      "Message to speak during the smoke call",
      "OpenClaw voice call smoke test.",
    )
    .option("--mode <mode>", "Call mode: notify or conversation", "notify")
    .option("--yes", "Actually place the live outbound call")
    .option("--json", "Print machine-readable JSON")
    .action(
      async (options: {
        to?: string;
        message?: string;
        mode?: string;
        yes?: boolean;
        json?: boolean;
      }) =>
        runWithStandaloneRuntime(
          createRuntime,
          async (ensureRuntime) => {
            const setup = buildSetupStatus(config, coreConfig);
            if (!setup.ok) {
              if (options.json) {
                writeCliJson({ ok: false, setup });
              } else {
                writeSetupStatus(setup);
              }
              process.exitCode = 1;
              return;
            }
            if (!options.to || !options.yes) {
              if (options.json) {
                writeCliJson({
                  ok: true,
                  setup,
                  liveCall: false,
                  ...(options.to ? { wouldCall: options.to } : {}),
                });
              } else {
                writeSetupStatus(setup);
                if (options.to) {
                  writeCliLine("live-call: dry run for %s (add --yes to place it)", options.to);
                } else {
                  writeCliLine("live-call: skipped (pass --to and --yes to place one)");
                }
              }
              return;
            }
            const callId = await initiateVoiceCall({
              ensureRuntime,
              config,
              method: "voicecall.start",
              to: options.to,
              message: options.message,
              mode: options.mode,
              defaultMode: "notify",
              failureMessage: "smoke call failed",
            });
            if (options.json) {
              writeCliJson({ ok: true, setup, liveCall: true, callId });
              return;
            }
            writeSetupStatus(setup);
            writeCliLine("live-call: started %s", callId);
          },
          false,
          Boolean(options.to && options.yes),
        ),
    );

  const callAction =
    (method: "voicecall.initiate" | "voicecall.start") =>
    async (options: {
      to?: string;
      message?: string;
      mode?: string;
      brief?: string;
      briefFile?: string;
    }) =>
      runWithStandaloneRuntime(
        createRuntime,
        async (ensureRuntime) => {
          const callId = await initiateVoiceCall({
            ensureRuntime,
            config,
            method,
            brief: await readCliBrief(options),
            to: options.to,
            message: options.message,
            mode: options.mode,
          });
          writeCliJson({ callId });
        },
        false,
        true,
      );

  for (const name of ["call", "start"] as const) {
    const command = root.command(name);
    if (name === "call") {
      command
        .description("Initiate an outbound voice call")
        .requiredOption("-m, --message <text>", "Message to speak when call connects")
        .option(
          "-t, --to <phone>",
          "Phone number to call (E.164 format, uses config toNumber if not set)",
        );
    } else {
      command
        .description("Alias for voicecall call")
        .requiredOption("--to <phone>", "Phone number to call")
        .option("--message <text>", "Message to speak when call connects");
    }
    command
      .option(
        "--mode <mode>",
        "Call mode: notify (hangup after message) or conversation (stay open)",
        "conversation",
      )
      .option("--brief <text-or-json>", "Per-call task or structured JSON brief")
      .option("--brief-file <path>", "Read a structured JSON brief from a file")
      .action(callAction(name === "call" ? "voicecall.initiate" : "voicecall.start"));
  }

  root
    .command("continue")
    .description("Speak a message and wait for a response")
    .requiredOption("--call-id <id>", "Call ID")
    .requiredOption("--message <text>", "Message to speak")
    .action((options: { callId: string; message: string }) => {
      const gatewayParams = { callId: options.callId, message: options.message };
      const continueTimeoutMs = resolveContinueTimeout(config);
      return runWithStandaloneRuntime(
        createRuntime,
        (ensureRuntime, signal) =>
          runGatewayManagerCommand({
            config,
            ensureRuntime,
            signal,
            // Let the admitted speech operation settle; only local observation is cancelled.
            gatewayCall: () =>
              callVoiceCallGateway("voicecall.continue.start", gatewayParams, {
                timeoutMs: resolveOperationTimeout(config),
              }),
            resolveGatewayPayload: (payload) =>
              pollContinueGateway(payload, continueTimeoutMs, signal),
            managerFallback: (manager) => manager.continueCall(options.callId, options.message),
            acceptedCallId: options.callId,
            failureLabel: "continue",
          }),
        true,
        true,
      );
    });

  root
    .command("speak")
    .description("Speak a message without waiting for response")
    .requiredOption("--call-id <id>", "Call ID")
    .requiredOption("--message <text>", "Message to speak")
    .action((options: { callId: string; message: string }) =>
      managerAction({
        gatewayCall: () =>
          callVoiceCallGateway("voicecall.speak", {
            callId: options.callId,
            message: options.message,
          }),
        managerFallback: (manager) => manager.speak(options.callId, options.message),
        acceptedCallId: options.callId,
        failureLabel: "speak",
      }),
    );

  root
    .command("steer")
    .description("Steer an active realtime call through its owning Gateway")
    .requiredOption("--call-id <id>", "Call ID")
    .requiredOption("--message <text>", "Owner instruction")
    .option("--mode <mode>", "guidance or say", "guidance")
    .action(async (options: { callId: string; message: string; mode: string }) => {
      if (options.mode !== "say" && options.mode !== "guidance") {
        throw new Error("mode must be say or guidance");
      }
      const gateway = await callVoiceCallGateway("voicecall.steer", {
        callId: options.callId,
        message: options.message,
        mode: options.mode,
      });
      if (!gateway.ok) {
        throw new Error("Steering requires the running Gateway that owns the active call");
      }
      writeCliJson(gateway.payload);
    });

  root
    .command("dtmf")
    .description("Send DTMF digits to an active call")
    .requiredOption("--call-id <id>", "Call ID")
    .requiredOption("--digits <digits>", "DTMF digits")
    .action((options: { callId: string; digits: string }) =>
      managerAction({
        gatewayCall: () =>
          callVoiceCallGateway("voicecall.dtmf", {
            callId: options.callId,
            digits: options.digits,
          }),
        managerFallback: (manager) => manager.sendDtmf(options.callId, options.digits),
        failureLabel: "dtmf",
      }),
    );

  root
    .command("end")
    .description("Hang up an active call")
    .requiredOption("--call-id <id>", "Call ID")
    .action((options: { callId: string }) =>
      managerAction({
        gatewayCall: () => callVoiceCallGateway("voicecall.end", { callId: options.callId }),
        managerFallback: (manager) => manager.endCall(options.callId),
        failureLabel: "end",
      }),
    );

  root
    .command("status")
    .description("Show call status")
    .option("--call-id <id>", "Call ID")
    .option("--json", "Print machine-readable JSON")
    .action(async (options: { callId?: string; json?: boolean }) => {
      const gateway = await callVoiceCallGateway(
        "voicecall.status",
        options.callId ? { callId: options.callId } : undefined,
      );
      if (gateway.ok) {
        if (options.callId && isRecord(gateway.payload)) {
          if (gateway.payload.found === true && "call" in gateway.payload) {
            writeCliJson(gateway.payload.call);
            return;
          }
          if (gateway.payload.found === false) {
            writeCliJson({ found: false });
            return;
          }
        }
        writeCliJson(gateway.payload);
        return;
      }
      // Status is a read-only command. Starting the telephony runtime here would
      // bind the webhook port and keep this one-shot CLI process alive.
      ensureHistoryStateRuntime();
      const storePath = path.dirname(resolveDefaultStorePath(config));
      if (options.callId) {
        const call = await findCallInStore(storePath, options.callId);
        writeCliJson(call ?? { found: false });
        return;
      }
      writeCliJson({
        found: true,
        calls: Array.from((await loadActiveCallsFromStore(storePath)).activeCalls.values()),
      });
    });

  registerVoiceCallLogs({
    root,
    defaultFile: resolveDefaultStorePath(config),
    ensureHistoryStateRuntime,
  });

  root
    .command("expose")
    .description("Enable/disable Tailscale serve/funnel for the webhook")
    .option("--mode <mode>", "off | serve (tailnet) | funnel (public)", "funnel")
    .option("--path <path>", "Tailscale path to expose (recommend matching serve.path)")
    .option("--port <port>", "Local webhook port")
    .option("--serve-path <path>", "Local webhook path")
    .action(
      async (options: { mode?: string; port?: string; path?: string; servePath?: string }) => {
        const mode = resolveMode(options.mode ?? "funnel");
        const servePort = parseCliInteger(options.port ?? String(config.serve.port), "--port", {
          min: 1,
          max: MAX_TCP_PORT,
        });
        const servePath = options.servePath ?? config.serve.path;
        const tsPath = options.path ?? config.tailscale?.path ?? servePath;
        const streamExposurePaths = resolveVoiceCallStreamExposurePaths(config, {
          publicWebhookPath: tsPath,
          localWebhookPath: servePath,
        });
        const streamPaths = streamExposurePaths.map(({ publicPath }) => publicPath);
        const localUrl = `http://127.0.0.1:${servePort}${servePath}`;

        if (mode === "off") {
          for (const exposurePath of [tsPath, ...streamPaths]) {
            for (const tailscaleMode of ["serve", "funnel"] as const) {
              await cleanupTailscaleExposureRoute({
                mode: tailscaleMode,
                port: config.tailscale.port,
                path: exposurePath,
              });
            }
          }
          writeCliJson({ ok: true, mode: "off", path: tsPath, streamPaths });
          return;
        }

        const publicUrl = await setupTailscaleExposureRoutes({
          mode,
          port: config.tailscale.port,
          routes: [
            { path: tsPath, localUrl },
            ...streamExposurePaths.map(({ publicPath, localPath }) => ({
              path: publicPath,
              localUrl: `http://127.0.0.1:${servePort}${localPath}`,
            })),
          ],
        });

        const tsInfo = publicUrl ? null : await getTailscaleSelfInfo();
        const enableUrl = tsInfo?.nodeId
          ? `https://login.tailscale.com/f/${mode}?node=${tsInfo.nodeId}`
          : null;

        writeCliJson({
          ok: Boolean(publicUrl),
          mode,
          path: tsPath,
          streamPaths,
          localUrl,
          publicUrl,
          hint: publicUrl
            ? undefined
            : {
                note: "Tailscale serve/funnel may be disabled on this tailnet (or require admin enable).",
                enableUrl,
              },
        });
      },
    );
}
