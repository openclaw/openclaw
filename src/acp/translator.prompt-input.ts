import os from "node:os";
import type { PromptRequest } from "@agentclientprotocol/sdk";
import type { AcpServerOptions, AcpSession } from "@openclaw/acp-core/types";
import { parseAgentSessionKeyParts } from "@openclaw/session-url-contract";
import type { CommandsListResult } from "../../packages/gateway-protocol/src/index.js";
import {
  matchesNormalizedTextAlias,
  normalizeCommandBody,
} from "../auto-reply/commands-registry-normalize.js";
import type { GatewayClient } from "../gateway/client.js";
import { matchRegisteredPluginCommand } from "../plugins/plugin-command-matcher.js";
import { shortenHomePath } from "../utils.js";
import { extractAttachmentsFromPrompt, extractTextFromPrompt } from "./event-mapper.js";
import { parseSessionMeta } from "./session-mapper.js";

// Maximum allowed prompt size (2MB) to prevent DoS via memory exhaustion (CWE-400, GHSA-cxpw-2g23-2vgw)
const MAX_PROMPT_BYTES = 2 * 1024 * 1024;

function isRegisteredEditorCommand(text: string, { commands }: CommandsListResult): boolean {
  const body = normalizeCommandBody(text);
  const plugins = commands
    .filter((command) => command.source === "plugin")
    .map((command) => ({
      name: command.name,
      nativeNames: command.nativeName ? { webchat: command.nativeName } : undefined,
      acceptsArgs: command.acceptsArgs,
    }));
  return (
    Boolean(
      matchRegisteredPluginCommand({
        commands: plugins,
        commandBody: body,
        aliasScope: { kind: "provider", provider: "webchat" },
      }),
    ) ||
    matchesNormalizedTextAlias(
      body,
      commands.filter((command) => command.source !== "plugin"),
    )
  );
}

export function prepareAcpPromptInput(
  params: PromptRequest,
  session: AcpSession,
  opts: AcpServerOptions,
  gateway: GatewayClient,
) {
  const userText = extractTextFromPrompt(params.prompt, MAX_PROMPT_BYTES);
  const displayCwd = shortenHomePath(session.cwd);
  const prefixCwd = parseSessionMeta(params._meta).prefixCwd ?? opts.prefixCwd ?? true;
  const finish = (withHint: boolean) => {
    const message = withHint ? `[Working directory: ${displayCwd}]\n\n${userText}` : userText;
    // The cwd prefix also counts against the prompt budget.
    if (Buffer.byteLength(message, "utf-8") > MAX_PROMPT_BYTES) {
      throw new Error(`Prompt exceeds maximum allowed size of ${MAX_PROMPT_BYTES} bytes`);
    }
    const provenanceMode = opts.provenanceMode ?? "off";
    const systemInputProvenance =
      provenanceMode === "off"
        ? undefined
        : {
            kind: "external_user" as const,
            originSessionId: params.sessionId,
            sourceChannel: "acp",
            sourceTool: "openclaw_acp",
          };
    const systemProvenanceReceipt =
      provenanceMode === "meta+receipt"
        ? [
            "[Source Receipt]",
            "bridge=openclaw-acp",
            `originHost=${os.hostname()}`,
            `originCwd=${displayCwd}`,
            `acpSessionId=${params.sessionId}`,
            `originSessionId=${params.sessionId}`,
            `targetSession=${session.sessionKey}`,
            "[/Source Receipt]",
          ].join("\n")
        : undefined;
    return {
      message,
      attachments: extractAttachmentsFromPrompt(params.prompt),
      systemInputProvenance,
      systemProvenanceReceipt,
    };
  };
  if (
    !prefixCwd ||
    !userText.trimStart().startsWith("/") ||
    !params.prompt.every((block) => block.type === "text")
  ) {
    return finish(prefixCwd);
  }
  return gateway
    .request<CommandsListResult>("commands.list", {
      sessionKey: session.sessionKey,
      agentId: parseAgentSessionKeyParts(session.sessionKey)?.agentId,
      provider: "webchat",
      scope: "text",
      includeArgs: false,
    })
    .then((catalog) => finish(!isRegisteredEditorCommand(userText, catalog)));
}
