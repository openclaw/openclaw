import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { formatErrorMessage } from "../infra/errors.js";
import { captureCurrentPluginBackgroundRunner } from "../plugins/plugin-instance-invocation.js";
import type { PluginRuntime, RuntimeLogger } from "../plugins/runtime/types.js";
import { sleep } from "../utils/sleep.js";
import { addSafeTimeoutDelayGraceMs } from "../utils/timer-delay.js";
import { decodeMeetingAudioBase64 } from "./audio-base64.js";
import { createMeetingOutputLoopbackVerifier } from "./output-loopback-verifier.js";
import type { MeetingRealtimeAudioFormat } from "./realtime-audio-format.js";
import type { MeetingRealtimeAudioTransport } from "./realtime-audio-transport.js";

const NODE_OUTPUT_GENERATION_CAPABILITY = Symbol.for(
  "openclaw.internal.meeting-node-output-generation.v1",
);

export function createNodeMeetingRealtimeAudioTransport(params: {
  runtime: PluginRuntime;
  nodeId: string;
  bridgeId: string;
  logger: RuntimeLogger;
  commandName: string;
  logScope: string;
  logPrefix: string;
  audioFormat?: MeetingRealtimeAudioFormat;
  audioPullMaxMs?: number;
}): MeetingRealtimeAudioTransport {
  const audioPullMaxMs = asSafeIntegerInRange(params.audioPullMaxMs, { min: 1 }) ?? 2_000;
  let stopped = false;
  let inputStarted = false;
  let consecutiveInputErrors = 0;
  let lastInputError: string | undefined;
  let fatalSignaled = false;
  let fatalHandler: (() => void) | undefined;
  let outputGeneration = 0;
  let outputGenerationSupported = false;
  let legacyOutputTail = Promise.resolve();
  const outputLoopbackVerifier = createMeetingOutputLoopbackVerifier({
    audioFormat: params.audioFormat ?? "pcm16-24khz",
  });
  const runInBackground = captureCurrentPluginBackgroundRunner();
  const invoke = (
    action: string,
    payload: Record<string, unknown> = {},
    timeoutMs = resolveTimeoutMs("meeting-bot.realtime-node-audio-transport.invoke", 5_000),
  ) =>
    runInBackground(() =>
      params.runtime.nodes.invoke({
        nodeId: params.nodeId,
        command: params.commandName,
        params: { action, bridgeId: params.bridgeId, ...payload },
        timeoutMs,
      }),
    );
  const runOutputCommand = <T>(task: () => Promise<T>): Promise<T> => {
    if (outputGenerationSupported) {
      return task();
    }
    const result = legacyOutputTail.then(task, task);
    legacyOutputTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const signalFatal = () => {
    if (!fatalSignaled) {
      fatalSignaled = true;
      fatalHandler?.();
    }
  };

  const transport: MeetingRealtimeAudioTransport = {
    onFatal: (handler) => {
      fatalHandler = handler;
      if (fatalSignaled) {
        handler();
      }
    },
    startInput: (onAudio) => {
      if (inputStarted) {
        throw new Error("audio input transport already started");
      }
      inputStarted = true;
      void (async () => {
        for (;;) {
          if (stopped) {
            break;
          }
          try {
            const timeoutMs = Math.min(
              resolveTimeoutMs("meeting-bot.realtime-node-audio-transport", 250),
              audioPullMaxMs,
            );
            const raw = await invoke(
              "pullAudio",
              { timeoutMs },
              addSafeTimeoutDelayGraceMs(timeoutMs, 1_750),
            );
            if (stopped) {
              break;
            }
            const rawRecord = asOptionalRecord(raw);
            const result = asOptionalRecord(rawRecord?.payload ?? raw) ?? {};
            const base64 = readNonBlankString(result.base64);
            if (base64) {
              const audio = decodeMeetingAudioBase64(base64, "pullAudio");
              outputLoopbackVerifier.recordInput(audio);
              onAudio(audio);
            }
            consecutiveInputErrors = 0;
            lastInputError = undefined;
            if (result.closed === true) {
              signalFatal();
              break;
            }
          } catch (error) {
            if (stopped) {
              break;
            }
            const message = formatErrorMessage(error);
            consecutiveInputErrors += 1;
            lastInputError = message;
            params.logger.warn(
              `${params.logScope} ${params.logPrefix} audio input failed (${consecutiveInputErrors}/5): ${message}`,
            );
            if (
              consecutiveInputErrors >= 5 ||
              /unknown bridgeId|bridge is not open/i.test(message)
            ) {
              signalFatal();
              break;
            }
            await sleep(250);
          }
        }
      })();
    },
    beginOutput: () => outputLoopbackVerifier.beginOutput(),
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      outputLoopbackVerifier.cancelOutput();
      try {
        await invoke("stop");
      } catch (error) {
        params.logger.warn(
          `${params.logScope} node audio bridge stop did not complete: ${formatErrorMessage(error)}`,
        );
      }
    },
    writeOutput: async (audio) => {
      if (stopped) {
        return;
      }
      const generation = outputGeneration;
      outputLoopbackVerifier.recordOutput(audio);
      try {
        await runOutputCommand(async () => {
          if (stopped) {
            return;
          }
          await invoke("pushAudio", {
            base64: audio.toString("base64"),
            ...(outputGenerationSupported ? { outputGeneration: generation } : {}),
          });
        });
      } catch (error) {
        if (!stopped && generation === outputGeneration) {
          outputLoopbackVerifier.cancelOutput();
        }
        throw error;
      }
    },
    clearOutput: async () => {
      if (stopped) {
        return;
      }
      outputGeneration += 1;
      outputLoopbackVerifier.cancelOutput();
      await runOutputCommand(async () => {
        if (stopped) {
          return;
        }
        await invoke("clearAudio", outputGenerationSupported ? { outputGeneration } : {});
      });
    },
    dispose: async () => {
      await transport.stop();
    },
    getHealth: () => ({
      consecutiveInputErrors,
      lastInputError,
      ...outputLoopbackVerifier.getHealth(),
    }),
  };

  Object.defineProperty(transport, NODE_OUTPUT_GENERATION_CAPABILITY, {
    get() {
      return outputGenerationSupported;
    },
    set(value) {
      outputGenerationSupported = value === true;
    },
  });

  return transport;
}
