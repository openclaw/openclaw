import fs from "node:fs/promises";
import path from "node:path";
import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { normalizeE164 } from "openclaw/plugin-sdk/account-resolution";
import {
  createActionGate,
  stringEnum,
  ToolAuthorizationError,
} from "openclaw/plugin-sdk/channel-actions";
import type { AnyAgentTool, OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import { safeStat } from "openclaw/plugin-sdk/path-existence-runtime";
import { mulawToPcm } from "openclaw/plugin-sdk/realtime-voice";
import { detectBinary } from "openclaw/plugin-sdk/setup-tools";
import { resolveOAuthDir } from "openclaw/plugin-sdk/state-paths";
import { shellEscape } from "openclaw/plugin-sdk/string-normalization-runtime";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { resolveTimeoutMs, resolveTimeoutSeconds } from "openclaw/plugin-sdk/time-runtime";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type, type Static } from "typebox";
import { resolveWhatsAppAccount } from "./accounts.js";
import { getWhatsAppConnectionController } from "./connection-controller-runtime-context.js";
import { resolveJidToE164 } from "./targets-runtime.js";

const MEOWCALLER_COMMAND = "meowcaller";
const SESSION_DATABASE = "wa-voip.db";
const MEOWCALLER_CONNECT_TIMEOUT_MS = 60_000;
const MEOWCALLER_ANSWER_TIMEOUT_MS = 45_000;
const CALL_SHUTDOWN_GRACE_MS = 10_000;
const MAX_AUDIO_DURATION_MS = 60_000;
const MIN_CALL_WINDOW_MS =
  MEOWCALLER_CONNECT_TIMEOUT_MS + MEOWCALLER_ANSWER_TIMEOUT_MS + CALL_SHUTDOWN_GRACE_MS;
const MAX_CALL_WINDOW_MS = MIN_CALL_WINDOW_MS + MAX_AUDIO_DURATION_MS;
const MAX_MESSAGE_LENGTH = 4_000;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
const MEOWCALLER_MAX_DURATION = "65s";

const activeCallAccounts = new Set<string>();

const NO_WHATSAPP_REQUESTER_REFUSAL =
  "OpenClaw didn’t run the WhatsApp call tool. This turn has no verified WhatsApp requester to call. Ask the requester to repeat their original request in a new message from their own WhatsApp account.";

const WhatsAppCallToolSchema = Type.Object(
  {
    action: stringEnum(["status", "call"] as const, {
      description: "Check MeowCaller setup or call the current WhatsApp requester",
    }),
    message: Type.Optional(
      Type.String({
        description: "Spoken message to play after the requester answers (maximum 60 seconds)",
        maxLength: MAX_MESSAGE_LENGTH,
      }),
    ),
  },
  { additionalProperties: false },
);

type WhatsAppCallToolParams = Static<typeof WhatsAppCallToolSchema>;

export function registerWhatsAppCallTool(api: OpenClawPluginApi): void {
  api.registerTool(
    (context): AnyAgentTool | null => {
      const cfg =
        context.getRuntimeConfig?.() ?? context.runtimeConfig ?? context.config ?? api.config;
      const isActionEnabled = createActionGate(cfg.channels?.whatsapp?.actions);
      if (!isActionEnabled("calls", false)) {
        return null;
      }
      const requesterSenderId =
        context.messageChannel === "whatsapp" ? context.requesterSenderId?.trim() : undefined;

      const accountId = normalizeAccountId(context.agentAccountId);
      const stateDir = path.join(resolveOAuthDir(), "whatsapp-calls", accountId);
      const sessionStorePath = path.join(stateDir, SESSION_DATABASE);

      const resolveRequesterE164 = async (senderId: string): Promise<string | null> => {
        if (!senderId.includes("@")) {
          return normalizeE164(senderId.replace(/^whatsapp:/i, ""));
        }

        const account = resolveWhatsAppAccount({ cfg, accountId });
        const lidLookup =
          getWhatsAppConnectionController(accountId)?.getCurrentSock()?.signalRepository.lidMapping;
        return await resolveJidToE164(senderId, { authDir: account.authDir, lidLookup });
      };
      const resolveLinkedWhatsAppSelfE164 = async (): Promise<string | null> => {
        const controller = getWhatsAppConnectionController(accountId);
        if (!controller) {
          return null;
        }
        const identity = controller.getSelfIdentity();
        if (!identity) {
          return null;
        }
        if (identity.e164) {
          return identity.e164;
        }
        const account = resolveWhatsAppAccount({ cfg, accountId });
        const lidLookup = controller.getCurrentSock()?.signalRepository.lidMapping;
        return await resolveJidToE164(identity.jid ?? identity.lid, {
          authDir: account.authDir,
          lidLookup,
        });
      };

      return {
        name: "whatsapp_call",
        label: "WhatsApp Call",
        description:
          "Call the current WhatsApp requester and play a synthesized spoken message. This tool cannot call arbitrary phone numbers. Works only in turns with a verified WhatsApp requester.",
        parameters: WhatsAppCallToolSchema,
        async execute(_toolCallId, rawParams, signal) {
          if (!requesterSenderId) {
            throw new ToolAuthorizationError(NO_WHATSAPP_REQUESTER_REFUSAL);
          }
          const params = rawParams as WhatsAppCallToolParams;
          const binaryFound = await detectBinary(MEOWCALLER_COMMAND);
          const sessionStoreFound = (await safeStat(sessionStorePath))?.isFile() === true;
          const answerTimeoutSeconds = resolveTimeoutSeconds(
            "plugin.whatsapp.call.answer",
            MEOWCALLER_ANSWER_TIMEOUT_MS / 1_000,
            cfg,
          );
          const answerTimeout = `${answerTimeoutSeconds}s`;
          if (params.action === "status") {
            let setupCommand: string;
            if (process.platform === "win32") {
              setupCommand = `meowcaller pair --store '${sessionStorePath.replaceAll("'", "''")}'`;
            } else {
              const quotedStateDir = shellEscape(stateDir);
              const quotedStorePath = shellEscape(sessionStorePath);
              setupCommand = `mkdir -p ${quotedStateDir} && chmod 700 ${quotedStateDir} && meowcaller pair --store ${quotedStorePath}`;
            }
            return jsonResult({
              binaryFound,
              sessionStoreFound,
              accountId,
              stateDir,
              setupCommand,
              setupShell: process.platform === "win32" ? "PowerShell" : "POSIX shell",
              requiredCommand: `meowcaller notify --store <path> --answer-timeout ${answerTimeout} --max-duration ${MEOWCALLER_MAX_DURATION} <target> <file>`,
              note: "MeowCaller uses a separate WhatsApp linked-device session; it cannot reuse OpenClaw's Baileys credentials.",
            });
          }

          const message = params.message?.trim();
          if (!message) {
            throw new Error("message required for call action");
          }
          if (message.length > MAX_MESSAGE_LENGTH) {
            throw new Error(`message must be at most ${MAX_MESSAGE_LENGTH} characters`);
          }
          if (!binaryFound) {
            throw new Error("MeowCaller is not installed; run whatsapp_call with action=status");
          }
          if (!sessionStoreFound) {
            throw new Error(
              "MeowCaller has no session store; run whatsapp_call with action=status, then run its setupCommand in an interactive terminal and scan the QR as a linked device",
            );
          }

          const target = await resolveRequesterE164(requesterSenderId);
          if (!target) {
            throw new Error("Could not resolve the current WhatsApp requester to a phone number");
          }
          const linkedSelf = await resolveLinkedWhatsAppSelfE164();
          if (linkedSelf === target) {
            throw new Error(
              "WhatsApp cannot call the linked account itself; use a dedicated OpenClaw WhatsApp number",
            );
          }

          if (activeCallAccounts.has(accountId)) {
            throw new Error("A WhatsApp call is already active for this account");
          }
          activeCallAccounts.add(accountId);
          try {
            const speech = await api.runtime.tts.textToSpeechTelephony({ text: message, cfg });
            if (!speech.success || !speech.audioBuffer || !speech.sampleRate) {
              throw new Error(speech.error ?? "TTS synthesis failed");
            }
            let pcm = speech.audioBuffer;
            const outputFormat = speech.outputFormat;
            const normalizedFormat = outputFormat?.trim().toLowerCase();
            if (!normalizedFormat?.startsWith("pcm")) {
              if (
                normalizedFormat === "ulaw_8000" ||
                normalizedFormat === "raw-8khz-8bit-mono-mulaw"
              ) {
                pcm = mulawToPcm(pcm);
              } else {
                throw new Error(
                  `TTS returned unsupported telephony format: ${outputFormat ?? "unknown"}`,
                );
              }
            }
            const audioDurationMs = (pcm.length / 2 / speech.sampleRate) * 1_000;
            if (audioDurationMs > MAX_AUDIO_DURATION_MS) {
              throw new Error("TTS audio exceeds the 60-second WhatsApp call limit");
            }
            const callWindowMs = Math.min(
              MAX_CALL_WINDOW_MS,
              resolveTimeoutMs(
                "plugin.whatsapp.call.command",
                Math.ceil(audioDurationMs) +
                  MEOWCALLER_CONNECT_TIMEOUT_MS +
                  CALL_SHUTDOWN_GRACE_MS +
                  answerTimeoutSeconds * 1_000,
                cfg,
              ),
            );
            const tempDir = await fs.mkdtemp(
              path.join(resolvePreferredOpenClawTmpDir(), "openclaw-whatsapp-call-"),
            );
            const audioPath = path.join(tempDir, "message.wav");
            try {
              const sampleRate = speech.sampleRate;
              if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
                throw new Error("TTS returned an invalid sample rate");
              }
              if (pcm.length === 0 || pcm.length % 2 !== 0) {
                throw new Error("TTS returned invalid 16-bit PCM audio");
              }

              const header = Buffer.alloc(44);
              header.write("RIFF", 0, "ascii");
              header.writeUInt32LE(36 + pcm.length, 4);
              header.write("WAVE", 8, "ascii");
              header.write("fmt ", 12, "ascii");
              header.writeUInt32LE(16, 16);
              header.writeUInt16LE(1, 20);
              header.writeUInt16LE(1, 22);
              header.writeUInt32LE(sampleRate, 24);
              header.writeUInt32LE(sampleRate * 2, 28);
              header.writeUInt16LE(2, 32);
              header.writeUInt16LE(16, 34);
              header.write("data", 36, "ascii");
              header.writeUInt32LE(pcm.length, 40);
              await fs.writeFile(audioPath, Buffer.concat([header, pcm]), {
                mode: 0o600,
              });
              const result = await api.runtime.system.runCommandWithTimeout(
                [
                  MEOWCALLER_COMMAND,
                  "notify",
                  "--store",
                  sessionStorePath,
                  "--answer-timeout",
                  answerTimeout,
                  "--max-duration",
                  MEOWCALLER_MAX_DURATION,
                  target,
                  audioPath,
                ],
                {
                  cwd: stateDir,
                  env: { MEOW_LOG_LEVEL: "warn" },
                  timeoutMs: callWindowMs,
                  signal,
                  killProcessTree: true,
                  maxOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
                },
              );
              if (result.termination === "signal") {
                throw new Error("WhatsApp call cancelled");
              }
              if (result.termination === "timeout") {
                throw new Error("MeowCaller exceeded the bounded WhatsApp call window");
              }
              if (result.termination !== "exit" || result.code !== 0) {
                throw new Error(
                  `MeowCaller did not complete the call (code ${result.code ?? "unknown"})`,
                );
              }
              return jsonResult({
                completed: true,
                recipient: "current WhatsApp requester",
                callWindowSeconds: Math.ceil(callWindowMs / 1_000),
                ttsProvider: speech.provider,
                note: "MeowCaller completed answer, playback, and hangup for the requester-bound call.",
              });
            } finally {
              await fs.rm(tempDir, { recursive: true, force: true });
            }
          } finally {
            activeCallAccounts.delete(accountId);
          }
        },
      };
    },
    {
      name: "whatsapp_call",
    },
  );
}
