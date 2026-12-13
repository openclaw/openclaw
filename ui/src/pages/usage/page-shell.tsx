import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { JSX } from "@solidjs/web";
import { createMemo } from "solid-js";
import type { SessionsUsageResult } from "../../api/types.ts";
import { AgentScopeControl } from "../../components/agent-scope-control.tsx";
import type { PanelRefreshStatus } from "../../components/panel-refresh-status-state.ts";
import { FloatingHeaderActions } from "../../components/solid/floating-header-actions.tsx";
import { HubPageHeader } from "../../components/solid/hub-page-header.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { PanelEmptyState } from "../../components/solid/panel-empty-state.tsx";
import { PanelRefreshStatus as PanelRefreshStatusView } from "../../components/solid/panel-refresh-status.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { projectAgentSelection } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectAgents } from "../../lib/reactive/domain-capabilities.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createUsagePhoneLayout } from "./phone-layout.ts";

export function UsageAgentScope(props: { result: SessionsUsageResult | null }) {
  const context = useApplication();
  const agents = projectAgents(context.agents);
  const selection = projectAgentSelection(context.agentSelection);
  const additionalAgentIds = createMemo(
    () =>
      props.result?.sessions
        .map((entry) => entry.agentId)
        .filter((agentId): agentId is string => Boolean(agentId?.trim())) ?? [],
  );
  return (
    <AgentScopeControl
      agents={agents.read().agentsList?.agents ?? []}
      additionalAgentIds={additionalAgentIds()}
      selection={context.agentSelection}
      selectedId={selection.read().state.scopeId}
    />
  );
}

export function UsagePageShell(props: {
  result: SessionsUsageResult | null;
  phoneActions: JSX.Element;
  children: JSX.Element;
}) {
  const phone = createUsagePhoneLayout();
  return (
    <>
      <HubPageHeader
        active="usage"
        docsUrl="https://docs.openclaw.ai/concepts/usage-tracking"
        actions={
          phone() ? (
            <FloatingHeaderActions fallback={props.phoneActions}>
              {props.phoneActions}
            </FloatingHeaderActions>
          ) : (
            <UsageAgentScope result={props.result} />
          )
        }
      />
      <SettingsWorkspace>{props.children}</SettingsWorkspace>
    </>
  );
}

export function UsageEmptyState(props: {
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const disabled = () => props.loading || props.refreshing;
  return (
    <div class="usage-empty-state">
      <PanelEmptyState
        icon={<Icon name="usage" />}
        heading={t("usage.empty.title")}
        description={t("usage.empty.subtitle")}
        action={
          // Keep keyboard focus on the retained action while its request is pending.
          <button
            class="btn primary btn--sm"
            style={{ position: "relative" }}
            aria-disabled={disabled() ? "true" : undefined}
            aria-busy={props.refreshing ? "true" : undefined}
            onClick={() => {
              if (!disabled()) {
                props.onRefresh();
              }
            }}
          >
            {t("common.refresh")}
            {props.refreshing ? (
              <Icon
                name="refresh"
                class="usage-spin"
                style={{
                  position: "absolute",
                  "inset-inline-start": "calc(100% + 6px)",
                  width: "14px",
                  height: "14px",
                }}
              />
            ) : undefined}
          </button>
        }
      />
    </div>
  );
}

export function renderUsageRefreshStatus(
  status: PanelRefreshStatus,
  detailKey: string,
  kind: "timeline" | "interval-counts" | "context",
) {
  return (
    <PanelRefreshStatusView
      status={status}
      errorMessage={
        status.error
          ? t("usage.details.loadFailed", {
              detail: normalizeLowercaseStringOrEmpty(t(detailKey)),
              error: status.error,
            })
          : undefined
      }
      {...{ className: ["usage-callout", `usage-detail-error--${kind}`] }}
    />
  );
}
