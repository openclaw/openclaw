import { Type } from "typebox";
import { Value } from "typebox/value";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import type { UiCommand, UiCommandParams } from "../../../packages/gateway-protocol/src/index.js";
import { TemplatesDraftsReadParamsSchema } from "../../../packages/gateway-protocol/src/schema/template-drafts.js";
import { UiCommandResultSchema } from "../../../packages/gateway-protocol/src/schema/ui-command.js";
import { bindPluginInlineViewInvocation } from "../../plugins/inline-view.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { requesterProfileSchema } from "../schema/typebox.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readToolStringParam, ToolInputError } from "./common.js";
import { withGatewayPersonalToolUser } from "./gateway-caller-context.js";
import { callInProcessGatewayTool } from "./in-process-gateway.js";

const ScreenToolResultSchema = Type.Object(
  {
    ...UiCommandResultSchema.properties,
    pluginInlineView: Type.Optional(
      Type.Object(
        {
          pluginId: Type.Literal("openclaw"),
          viewId: Type.Literal("template-review"),
          version: Type.Literal(1),
          payload: Type.Object(
            { ...TemplatesDraftsReadParamsSchema.properties, sessionKey: Type.String() },
            { additionalProperties: false },
          ),
          summary: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
    pluginInlineViewInvocation: Type.Optional(
      Type.Object(
        {
          pluginId: Type.Literal("openclaw"),
          toolName: Type.Literal("screen"),
          toolCallId: Type.String(),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const BASE_ACTIONS = [
  "split_right",
  "split_down",
  "close_pane",
  "focus",
  "sidebar_show",
  "sidebar_hide",
  "terminal_show",
  "terminal_hide",
  "browser_show",
  "browser_hide",
  "desktop_show",
  "desktop_hide",
  "portal_show",
  "portal_hide",
  "navigate",
  "template_review",
] as const;

const ACTIONS = [...BASE_ACTIONS, "github_identity_settings"] as const;

const ScreenParameters = Type.Object(
  {
    action: Type.String({
      enum: [...ACTIONS],
      description: "Action",
    }),
    user: requesterProfileSchema(),
    draftId: Type.Optional(
      Type.String({
        description: "Request-specific private Template draft ID for template_review",
      }),
    ),
    sessionKey: Type.Optional(Type.String({ description: "Session. Default: current" })),
    environmentId: Type.Optional(
      Type.String({ description: "Desktop source, or a pending portal's environment ID" }),
    ),
    portalId: Type.Optional(Type.String({ description: "Portal ID returned by portal open/list" })),
    expanded: Type.Optional(
      Type.Boolean({
        description: "On show, fill the conversation pane; false restores split view",
      }),
    ),
    dock: Type.Optional(
      Type.String({ enum: ["bottom", "right"], description: "Panel dock on show" }),
    ),
  },
  { additionalProperties: false },
);

type ScreenToolOptions = {
  agentSessionKey?: string;
  agentId?: string;
  githubIdentitySettingsAvailable?: boolean;
  clientCaps?: readonly string[];
};

function resolveSessionKey(
  params: Record<string, unknown>,
  agentSessionKey: string | undefined,
): string {
  const sessionKey = readToolStringParam(params, "sessionKey") ?? agentSessionKey?.trim();
  if (!sessionKey) {
    throw new ToolInputError("sessionKey required");
  }
  return sessionKey === "current" && agentSessionKey?.trim() ? agentSessionKey.trim() : sessionKey;
}

function readDock(params: Record<string, unknown>): "bottom" | "right" | undefined {
  const dock = readToolStringParam(params, "dock");
  if (dock === undefined || dock === "bottom" || dock === "right") {
    return dock;
  }
  throw new ToolInputError("dock must be bottom or right");
}

function commandForAction(
  action: string,
  params: Record<string, unknown>,
  agentSessionKey: string | undefined,
  opts: ScreenToolOptions,
): UiCommand {
  if (action === "split_right" || action === "split_down") {
    return {
      kind: "split",
      direction: action === "split_right" ? "right" : "down",
      sessionKey: resolveSessionKey(params, agentSessionKey),
    };
  }
  if (action === "close_pane" || action === "focus" || action === "navigate") {
    return {
      kind: action === "close_pane" ? "close-pane" : action,
      sessionKey: resolveSessionKey(params, agentSessionKey),
    };
  }
  if (action === "template_review") {
    if (!opts.agentSessionKey?.trim() || !opts.agentId?.trim()) {
      throw new ToolInputError("Template review requires the current agent and conversation");
    }
    if (resolveSessionKey(params, agentSessionKey) !== opts.agentSessionKey.trim()) {
      throw new ToolInputError("Template review must stay in the current conversation");
    }
    const draftId = readToolStringParam(params, "draftId", { required: true });
    if (!Value.Check(TemplatesDraftsReadParamsSchema, { agentId: opts.agentId, draftId })) {
      throw new ToolInputError("Invalid Template draft id");
    }
    return { kind: "template-review", draftId };
  }
  if (action === "github_identity_settings") {
    if (!opts.githubIdentitySettingsAvailable) {
      throw new ToolInputError("github_identity_settings is unavailable in this Control UI");
    }
    return { kind: "agent-github-settings" };
  }
  if (action === "sidebar_show" || action === "sidebar_hide") {
    return { kind: "sidebar", visible: action === "sidebar_show" };
  }
  if (
    ACTIONS.some((candidate) => candidate === action) &&
    (action.endsWith("_show") || action.endsWith("_hide"))
  ) {
    const open = action.endsWith("_show");
    const dock = open ? readDock(params) : undefined;
    const expanded = open ? params.expanded : undefined;
    if (expanded !== undefined && typeof expanded !== "boolean") {
      throw new ToolInputError("expanded must be boolean");
    }
    if (action.startsWith("desktop_") || action.startsWith("portal_")) {
      const panelDock = dock ?? (expanded === undefined ? "right" : undefined);
      const environmentId = readToolStringParam(params, "environmentId");
      const target = readToolStringParam(
        params,
        action.startsWith("desktop_") ? "environmentId" : "portalId",
      );
      if (action.startsWith("portal_") && target && environmentId) {
        throw new ToolInputError("Choose portalId or a pending environmentId, not both");
      }
      return {
        kind: "panel",
        open,
        ...(expanded !== undefined ? { expanded } : {}),
        ...(open && panelDock ? { dock: panelDock } : {}),
        ...(action.startsWith("desktop_")
          ? { panel: "desktop", ...(target ? { environmentId: target } : {}) }
          : {
              panel: "portal",
              ...(target ? { portalId: target } : environmentId ? { environmentId } : {}),
            }),
      };
    }
    return {
      kind: "panel",
      panel: action.startsWith("terminal_") ? "terminal" : "browser",
      open,
      ...(expanded !== undefined ? { expanded } : {}),
      ...(dock ? { dock } : {}),
    };
  }
  throw new ToolInputError(`Unknown action: ${action}`);
}

export function createScreenTool(opts: ScreenToolOptions = {}): AnyAgentTool {
  const desktopOnly =
    opts.clientCaps?.includes(GATEWAY_CLIENT_CAPS.UI_DESKTOP_COMMANDS) === true &&
    !opts.clientCaps.includes(GATEWAY_CLIENT_CAPS.UI_COMMANDS);
  return {
    label: "Screen",
    name: "screen",
    description: `Drive the selected person's connected Control UI; presentation only, never application input or question settlement. Never create/expand a dashboard to open a panel. Generic side panel needs intended content. Inspect widgets in chat/dashboard frames, not hosting URLs. browser_* targets agent Browser; app previews use portal_show(portalId). desktop_show(environmentId=gateway|node:<nodeId>|task cloud ID) opens view-only; human explicitly takes control. Native apps: desktop_show/desktop_hide only; explicit source on show. Show dock=right|bottom; desktop/portal default right. expanded:true fills conversation; false restores split view, retaining panel/dock. Hiding never stops the app. terminal_* toggles Terminal; sidebar_* the session list. sessionKey defaults current. github_identity_settings reconnects this agent's GitHub account without exposing auth. template_review(draftId) is native inline human review of a request-specific private Template draft in this agent conversation; no publishing/new model turn. delivery=dispatched proves only command sending, not visible pixels. portal_show blocked/new-tab-required needs action; unverified, even network-reachable, is not a working preview. Inspect interaction or say unverified.`,
    parameters: ScreenParameters,
    outputSchema: ScreenToolResultSchema,
    requiredClientCaps: [
      desktopOnly ? GATEWAY_CLIENT_CAPS.UI_DESKTOP_COMMANDS : GATEWAY_CLIENT_CAPS.UI_COMMANDS,
    ],
    execute: async (_toolCallId, rawArgs) => {
      const params = rawArgs as Record<string, unknown>;
      const action = readToolStringParam(params, "action", { required: true });
      if (desktopOnly) {
        if (action !== "desktop_show" && action !== "desktop_hide") {
          throw new ToolInputError("This native app supports only desktop_show and desktop_hide.");
        }
        if (action === "desktop_show" && !readToolStringParam(params, "environmentId")) {
          throw new ToolInputError("desktop_show needs the exact desktop source ID.");
        }
      }
      const sessionKey =
        opts.agentSessionKey || readToolStringParam(params, "sessionKey")
          ? resolveSessionKey(params, opts.agentSessionKey)
          : undefined;
      const keyAgentId = parseAgentSessionKey(sessionKey)?.agentId;
      const payload: UiCommandParams = {
        command: commandForAction(action, params, opts.agentSessionKey, opts),
        ...(sessionKey ? { sessionKey } : {}),
        ...(opts.agentId
          ? { agentId: keyAgentId ? normalizeAgentId(keyAgentId) : opts.agentId }
          : {}),
      };
      if (payload.command.kind === "template-review") {
        const result = jsonResult({ ok: true });
        return bindPluginInlineViewInvocation(
          {
            ...result,
            details: {
              ok: true,
              pluginInlineView: {
                pluginId: "openclaw",
                viewId: "template-review",
                version: 1,
                payload: {
                  agentId: opts.agentId!,
                  sessionKey: opts.agentSessionKey!.trim(),
                  draftId: payload.command.draftId,
                },
                summary: "Preview the assembled Template before publishing to ClawHub.",
              },
            },
          },
          "openclaw",
          "screen",
          _toolCallId,
        );
      }
      return jsonResult(
        await withGatewayPersonalToolUser(readToolStringParam(params, "user"), () =>
          callInProcessGatewayTool("ui.command", payload),
        ),
      );
    },
  };
}
