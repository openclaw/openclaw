import type { Static } from "typebox";
import type { GatewayCompletionRouteSchema } from "../../../packages/gateway-protocol/src/schema/model-runtime-options.js";
import { resolveModelRuntimeRoute } from "../../../src/shared/model-runtime-route.js";
import { t } from "../i18n/index.ts";
import { registerModelControlsEnglish } from "../i18n/locales/en-model-controls.ts";

registerModelControlsEnglish();

const AGENT_RUNTIME_LABELS = new Map([
  ["acp-vibe", "Vibe"],
  ["agentsapi", "Agents API"],
  ["claude-cli", "Claude CLI"],
  ["codex", "Codex"],
  ["codex-cli", "Codex"],
  ["google-gemini-cli", "Gemini CLI"],
  ["openclaw", "OpenClaw"],
]);

function formatAgentRuntimeLabel(id: string): string {
  const normalized = id.trim().toLowerCase();
  return (
    AGENT_RUNTIME_LABELS.get(normalized) ??
    `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`
  );
}

export function formatModelRuntimeLabel(
  provider: string,
  runtimeId: string | undefined,
  translate: typeof t = t,
): { label: string; detail?: string } | undefined {
  const route = resolveModelRuntimeRoute(provider, runtimeId);
  if (route) {
    return {
      label: translate(`chat.modelControls.routes.${route}.label`),
      detail: translate(`chat.modelControls.routes.${route}.detail`),
    };
  }
  return runtimeId ? { label: formatAgentRuntimeLabel(runtimeId) } : undefined;
}

export type CompletionRoute = Static<typeof GatewayCompletionRouteSchema>;

export function formatCompletionRoute(
  route: CompletionRoute | undefined,
): { label: string; detail: string } | undefined {
  if (!route) {
    return undefined;
  }
  const params = { runtime: route.label };
  return {
    label: t(`chat.modelControls.completionRoutes.${route.kind}.label`, params),
    detail: t(`chat.modelControls.completionRoutes.${route.kind}.detail`, params),
  };
}
