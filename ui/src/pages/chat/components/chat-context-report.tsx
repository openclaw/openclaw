import { Show, createMemo, onSettled, type Element } from "solid-js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { ApplicationGateway } from "../../../app/gateway.ts";
import { registerChatDetailsEnglish } from "../../../i18n/locales/en-chat-details.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { projectOwner } from "../../../lib/reactive/projection.ts";
import { sessionContextReportsForGateway } from "../../../lib/session-context-report.ts";
import { showToast } from "../../../lib/toast.ts";

registerEnglishCatalog(registerChatSessionEnglish);
registerEnglishCatalog(registerChatDetailsEnglish);

export const contextLabelKeys = {
  messages: "contextMessages",
  files: "contextFiles",
  tools: "contextTools",
  skills: "contextSkills",
  system: "contextSystem",
} as const;
export const contextGroupLabelKeys = {
  "agent-workspace": "contextAgentWorkspace",
  "execution-project": "contextProject",
  personal: "contextPersonal",
  other: "contextOtherFiles",
  openclaw: "contextSystemTools",
  mcp: "contextMcpTools",
  client: "contextClientTools",
  "unknown-tools": "contextTools",
  "latest-steps": "contextLatestSteps",
  "earlier-steps": "contextEarlierSteps",
} as const;

export type ContextReportProps = {
  gateway: ApplicationGateway;
  session: GatewaySessionRow;
  agentId?: string;
  used: number;
  presented?: boolean;
};
type ContextReportSnapshot = ReturnType<ReturnType<typeof sessionContextReportsForGateway>["get"]>;

export function ChatContextReport(
  props: Omit<ContextReportProps, "used"> & {
    used?: number;
    children: (read: () => ContextReportSnapshot, refresh: () => Promise<void>) => Element;
  },
) {
  const binding = createMemo(
    () => {
      const { key, sessionId, model, modelProvider, activeModel, activeModelProvider } =
        props.session;
      const hasAlternateRoute =
        activeModel &&
        activeModelProvider &&
        (activeModel !== model || activeModelProvider !== modelProvider);
      return {
        gateway: props.gateway,
        sessionKey: key,
        agentId: props.agentId,
        sessionId,
        model: activeModel && !activeModelProvider ? activeModel : model,
        provider: modelProvider,
        activeModel: hasAlternateRoute ? activeModel : undefined,
        activeProvider: hasAlternateRoute ? activeModelProvider : undefined,
      };
    },
    {
      equals: (a, b) =>
        a.gateway === b.gateway &&
        a.sessionKey === b.sessionKey &&
        a.agentId === b.agentId &&
        a.sessionId === b.sessionId &&
        a.model === b.model &&
        a.provider === b.provider &&
        a.activeModel === b.activeModel &&
        a.activeProvider === b.activeProvider,
    },
  );
  return (
    <Show when={binding()} keyed>
      {(identity) => {
        const owner = {};
        const reports = sessionContextReportsForGateway(identity.gateway);
        const target = () => ({
          ...identity,
          used: props.used,
          updatedAt: props.session.updatedAt,
        });
        const view = projectOwner(reports, (store) => store.get(target()));
        const result = view.read;
        let retained = true;
        onSettled(() => () => {
          retained = false;
          reports.unwatch(owner);
        });
        const presented = () => props.presented !== false;
        const refresh = async () => {
          const outcome = await reports.refresh(target());
          if (retained && presented() && (outcome === "failed" || outcome === "offline")) {
            showToast({
              message: t(
                outcome === "offline"
                  ? "chat.sessionDetails.contextOffline"
                  : "chat.sessionDetails.contextError",
              ),
              severity: "warning",
            });
          }
        };
        return (
          <>
            {}
            <Show when={`${props.used} ${props.session.updatedAt ?? ""} ${presented()}`} keyed>
              {(_key) => {
                onSettled(() => reports.watch(owner, target(), presented()));
                return null;
              }}
            </Show>
            {props.children(result, refresh)}
          </>
        );
      }}
    </Show>
  );
}
