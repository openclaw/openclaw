import { readGatewayToolOperatorScopes } from "openclaw/plugin-sdk/agent-harness-runtime";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { consoleTools } from "./catalog.js";
import { redact } from "./process.js";
import { makeConsole } from "./runtime.js";
import { consoleSettings } from "./settings.js";

const WEB_OPERATOR_SESSION_RE = /^agent:[^:]+:(?:dashboard:[^:]+|main)$/u;

function allowsConsoleCaller(
  access: "write" | "owner",
  context: OpenClawPluginToolContext<2>,
): boolean {
  const { agentId, sessionKey, messageChannel } = context;
  if (context.sandboxed || !agentId || !sessionKey) {
    return false;
  }
  if (context.senderIsOwner === true) {
    return true;
  }
  if (access !== "write") {
    return false;
  }
  if (!WEB_OPERATOR_SESSION_RE.test(sessionKey)) {
    return false;
  }
  if (messageChannel === undefined || messageChannel === "") {
    return true;
  }
  return messageChannel.trim().toLowerCase() === "webchat";
}

export function registerConsole(api: OpenClawPluginApi) {
  api.session.controls.registerControlUiDescriptor({
    surface: "widget",
    id: "fleet",
    label: "Crabbox fleet",
    description: "View Crabbox machines available to this session.",
    requiredScopes: ["operator.read"],
  });
  const settings = api.pluginConfig?.console;
  if (settings === undefined) {
    return;
  }
  const config = consoleSettings(settings, api.config);
  const requiredScope = config.access === "owner" ? "operator.admin" : "operator.write";
  const assertConsoleScope = () => {
    const scopes = readGatewayToolOperatorScopes();
    if (!scopes?.includes("operator.admin") && !scopes?.includes(requiredScope)) {
      const access =
        config.access === "owner" ? "Gateway admin access" : "Gateway-wide write access";
      throw new Error(
        `The Crabbox console requires ${access} (${requiredScope}). Ask a Gateway admin for access.`,
      );
    }
  };
  api.session.controls.registerControlUiDescriptor({
    surface: "inline",
    id: "snapshot",
    version: 1,
    label: "Crabbox leases",
    description: "Point-in-time Crabbox lease inventory.",
    requiredScopes: [requiredScope],
  });
  let service: ReturnType<typeof makeConsole> | undefined;
  api.registerService({
    id: "crabbox-console",
    apiVersion: 3,
    start(context) {
      service = makeConsole(config, {
        cfg: context.config,
        scheduler: context.scheduler,
        work: context.sessionWork,
      });
    },
    stop() {
      service?.close();
      service = undefined;
    },
  });
  const current = () => {
    if (!service) {
      throw new Error("The Crabbox console requires a running Gateway.");
    }
    return service;
  };
  const names = new Set(consoleTools.map((t) => t.name));
  api.on("before_tool_call", async (event, ctx) => {
    if (!names.has(event.toolName)) {
      return undefined;
    }
    try {
      assertConsoleScope();
      const requireApproval = await current().approval(
        {
          toolName: event.toolName,
          toolCallId: event.toolCallId ?? ctx.toolCallId ?? "",
          sessionKey: ctx.sessionKey ?? "",
          sessionId: ctx.sessionId,
          signal: ctx.abortSignal,
        },
        event.params,
      );
      return requireApproval ? { requireApproval } : undefined;
    } catch (error) {
      return {
        block: true,
        blockReason: redact(
          error instanceof Error ? error.message : "Crabbox approval unavailable.",
        ),
      };
    }
  });
  for (const spec of consoleTools) {
    api.registerTool(
      {
        contextVersion: 2,
        create(context: OpenClawPluginToolContext<2>) {
          const { agentId, sessionKey, sessionId } = context;
          if (
            (config.mode === "session" && !context.sessionExec) ||
            !allowsConsoleCaller(config.access, context) ||
            !agentId ||
            !sessionKey
          ) {
            return null;
          }
          return {
            ...spec,
            ...(config.access === "owner" ? { ownerOnly: true } : {}),
            resultContentSource: "network",
            async execute(toolCallId, params, signal) {
              try {
                assertConsoleScope();
                const result = await current().execute(
                  {
                    sessionExec: context.sessionExec,
                    workspaceDir: context.workspaceDir,
                    agentId,
                    sessionKey,
                    sessionId,
                    toolCallId,
                    toolName: spec.name,
                    signal,
                    assertCurrent: () => {
                      context.assertInvocationCurrent();
                      context.assertInputCommitAllowed?.();
                    },
                  },
                  params,
                );
                if ("leases" in result && result.leases) {
                  return api.inlineView(
                    "snapshot",
                    { total: result.total, leases: result.leases, capturedAt: result.capturedAt },
                    { version: 1, summary: result.total + " Crabbox leases." },
                  );
                }
                return jsonResult(result);
              } catch (error) {
                const message =
                  error instanceof Error ? error.message : "Crabbox operation failed.";
                return jsonResult({ ok: false, error: redact(message).slice(0, 1200) });
              }
            },
          };
        },
      },
      { name: spec.name, workspaceAccess: "execute" },
    );
    api.registerToolMetadata({
      toolName: spec.name,
      displayName: spec.label,
      description: spec.description,
      risk: "high",
      tags: ["crabbox", "cloud"],
    });
  }
}
