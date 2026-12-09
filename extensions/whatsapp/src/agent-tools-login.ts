import {
  optionalPositiveIntegerSchema,
  readPositiveIntegerParam,
  ToolAuthorizationError,
} from "openclaw/plugin-sdk/channel-actions";
import type { ChannelAgentTool } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawPluginApi, OpenClawPluginToolContext } from "openclaw/plugin-sdk/core";
import { readNonBlankString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { textResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import { startWebLoginWithQr, waitForWebLogin } from "../login-qr-api.js";

const QR_DATA_URL_MAX_LENGTH = 16_384;

const WhatsAppLoginParameters = Type.Object({
  action: Type.Enum(["start", "wait"], { type: "string" }),
  timeoutMs: optionalPositiveIntegerSchema(),
  force: Type.Optional(Type.Boolean()),
  accountId: Type.Optional(Type.String()),
  currentQrDataUrl: Type.Optional(
    Type.String({
      maxLength: QR_DATA_URL_MAX_LENGTH,
      // llama.cpp rejects a whole tool catalog when a model-facing pattern
      // lacks either anchor; real QR images also require a nonempty payload.
      pattern: "^data:image/png;base64,.+$",
    }),
  ),
});

class WhatsAppToolInputError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

const OWNER_ONLY_REFUSAL =
  "I did not run whatsapp_login. It needs the Gateway owner's authority, and this turn does not run with it. Ask the Gateway owner to do it. Do not retry whatsapp_login.";

// Every sender gets the same definition so the session's tool catalog does not change
// with the sender (a changed catalog resets native CLI sessions); the owner check runs
// before any login action instead.
export function createWhatsAppLoginTool(context: OpenClawPluginToolContext): ChannelAgentTool {
  return {
    label: "WhatsApp Login",
    name: "whatsapp_login",
    description:
      "Generate a WhatsApp QR code for linking, or wait for the scan to complete. Only the Gateway owner can run it.",
    parameters: WhatsAppLoginParameters,
    execute: async (_toolCallId, args, signal) => {
      if (context.senderIsOwner !== true) {
        throw new ToolAuthorizationError(OWNER_ONLY_REFUSAL);
      }
      const beforeCredentialPersistence = async () => {
        context.assertInvocationCurrent?.();
        if (!signal || signal.aborted) {
          throw new Error("WhatsApp login was stopped. Start a new login to retry.");
        }
      };
      const renderReply = (
        params: { message: string; qrDataUrl?: string; connected?: boolean },
        noQrDetails: { connected: boolean } | { qr: false },
      ) => {
        if (!params.qrDataUrl) {
          return textResult(params.message, noQrDetails);
        }
        const text = [
          params.message,
          "",
          "Open WhatsApp → Linked Devices and scan:",
          "",
          `![whatsapp-qr](${params.qrDataUrl})`,
        ].join("\n");
        return textResult(text, {
          connected: params.connected ?? false,
          qr: true,
        });
      };

      const rawAction = (args as { action?: unknown })?.action;
      const action = rawAction === undefined ? "start" : rawAction;
      if (action !== "start" && action !== "wait") {
        throw new WhatsAppToolInputError(
          'Unknown WhatsApp login action. Expected "start" or "wait".',
        );
      }
      const accountId = readNonBlankString((args as { accountId?: unknown }).accountId);
      const timeoutMs = readPositiveIntegerParam(args as Record<string, unknown>, "timeoutMs");
      if (action === "wait") {
        const result = await waitForWebLogin({
          accountId,
          timeoutMs,
          currentQrDataUrl: readNonBlankString(
            (args as { currentQrDataUrl?: unknown }).currentQrDataUrl,
          ),
        });
        return renderReply(result, { connected: result.connected });
      }

      await beforeCredentialPersistence();
      const result = await startWebLoginWithQr({
        accountId,
        timeoutMs,
        beforeCredentialPersistence,
        force:
          typeof (args as { force?: unknown }).force === "boolean"
            ? (args as { force?: boolean }).force
            : false,
      });

      return renderReply(result, { qr: false });
    },
  };
}

export function registerWhatsAppLoginTool(api: OpenClawPluginApi): void {
  api.registerTool(
    { contextVersion: 2, create: (context) => createWhatsAppLoginTool(context) },
    { name: "whatsapp_login" },
  );
}
