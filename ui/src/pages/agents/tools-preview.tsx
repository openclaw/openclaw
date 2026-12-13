import { Dynamic } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import { normalizeToolPolicyName } from "../../../../src/agents/tool-policy-shared.js";
import type { ToolsEffectiveResult } from "../../api/types.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  SettingsSection,
  SettingsEmpty,
  SettingsLoadingSkeleton,
} from "../../components/solid/settings-ui.tsx";
import type { AgentToolEntry, AgentToolSection } from "../../lib/agents/tool-catalog.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveToolAvailability, renderToolPolicyDetails } from "./tool-access-diagnostics.tsx";

export function renderToolMetaBadges(labels: string[]) {
  if (labels.length === 0) {
    return undefined;
  }
  return (
    <div class="agent-tool-badges">
      <For each={labels}>{(label) => <span class="settings-row__value">{label}</span>}</For>
    </div>
  );
}

export function buildToolPresentation(section: AgentToolSection, tool: AgentToolEntry) {
  const source = tool.source ?? section.source;
  const pluginId = tool.pluginId ?? section.pluginId;
  const sourceLabel =
    source === "plugin" && pluginId
      ? t("agentTools.plugin", { id: pluginId })
      : t("agentTools.builtIn");
  return { sourceLabel };
}

export function toToolAnchorId(toolId: string) {
  const safe = normalizeToolPolicyName(toolId).replace(/[^a-z0-9_-]+/g, "-");
  return `agent-tool-${safe}`;
}

const MAX_RUNTIME_TOOL_CHIPS = 12;

function renderEffectiveToolBadge(tool: {
  source: "core" | "plugin" | "channel" | "mcp";
  pluginId?: string;
  channelId?: string;
}) {
  if (tool.source === "plugin") {
    return tool.pluginId
      ? t("agentTools.plugin", { id: tool.pluginId })
      : t("agentTools.pluginSource");
  }
  if (tool.source === "channel") {
    return tool.channelId
      ? t("agentTools.channelSource", { id: tool.channelId })
      : t("agentTools.channel");
  }
  if (tool.source === "mcp") {
    return "MCP";
  }
  return t("agentTools.builtIn");
}

export function resolvePreviewTools(result: ToolsEffectiveResult | null) {
  const tools = (result?.groups ?? []).flatMap((group) => group.tools);
  return {
    active: new Map(tools.map((tool) => [normalizeToolPolicyName(tool.id), tool] as const)),
    available: new Map(
      tools
        .filter((tool) => !tool.deniedBySession)
        .map((tool) => [normalizeToolPolicyName(tool.id), tool] as const),
    ),
    diagnostics: new Map(
      result?.toolAccess?.tools.map((tool) => [normalizeToolPolicyName(tool.id), tool] as const),
    ),
  };
}

export type EffectivePreview = {
  status: "otherAgent" | "previewLoading" | "previewUnavailable" | "previewNotLoaded" | null;
  empty: "switchAgent" | "loadingPreview" | "previewError" | "previewNotLoaded" | null;
  result: ToolsEffectiveResult | null;
  facts?: ReturnType<typeof resolvePreviewTools>;
};

function previewStatus(preview: EffectivePreview) {
  return preview.status ? t(`agentTools.${preview.status}`) : null;
}

export function ToolRuntime(props: {
  preview: EffectivePreview;
  sessionKey: string;
  sessionTitle?: string;
  resolveJump: (anchorId: string) => ((anchorId: string) => void) | undefined;
}) {
  const uniqueEffectiveTools = () => [...(props.preview.facts?.available.values() ?? [])];
  const visibleEffectiveTools = () => uniqueEffectiveTools().slice(0, MAX_RUNTIME_TOOL_CHIPS);
  const hiddenEffectiveToolCount = () =>
    uniqueEffectiveTools().length - visibleEffectiveTools().length;
  return (
    <SettingsSection
      title={t("agentTools.previewTitle")}
      actions={
        <Show when={props.preview.result && props.preview.status}>
          <span class="muted" role="status">
            {previewStatus(props.preview)}
          </span>
        </Show>
      }
      description={
        <>
          {t("agentTools.previewSubtitle")}
          <Show when={props.preview.status !== "otherAgent"}>
            <span
              class="agent-tools-preview-session"
              title={props.sessionTitle || props.sessionKey}
            >
              <Show when={props.sessionKey} fallback={t("agentTools.noSession")}>
                {t(
                  props.sessionTitle ? "agentTools.previewSession" : "agentTools.previewSessionKey",
                )}{" "}
                <bdi class={{ mono: !props.sessionTitle }} translate="no">
                  {props.sessionTitle || props.sessionKey}
                </bdi>
              </Show>
            </span>
          </Show>
        </>
      }
    >
      <Show when={!props.preview.status && props.preview.result?.notices?.length}>
        <div class="agent-tools-notices">
          <For each={props.preview.result?.notices}>
            {(notice) => (
              <InlineAlert
                tone={notice.severity === "warning" ? "warning" : "info"}
                style={{ "margin-top": "12px" }}
              >
                {formatUiExternalText(notice.message)}
              </InlineAlert>
            )}
          </For>
        </div>
      </Show>
      <Show
        when={!props.preview.result && props.preview.status}
        fallback={
          <Show
            when={uniqueEffectiveTools().length > 0}
            fallback={<SettingsEmpty message={t("agentTools.emptyPreview")} />}
          >
            <div
              class="agents-panel-body"
              aria-busy={props.preview.status === "previewLoading" ? "true" : "false"}
            >
              <div class="agent-tools-runtime">
                <For each={visibleEffectiveTools()} keyed={(tool) => tool.id}>
                  {(tool) => {
                    const anchorId = () => toToolAnchorId(tool().id);
                    const jump = createMemo(() => props.resolveJump(anchorId()));
                    return (
                      <Dynamic
                        component={jump() ? "a" : "span"}
                        class="agent-tools-runtime-chip"
                        href={jump() ? `#${anchorId()}` : undefined}
                        onClick={(event: Event) => {
                          const reveal = jump();
                          if (!reveal) {
                            return;
                          }
                          event.preventDefault();
                          const id = anchorId();
                          reveal(id);
                          const url = new URL(window.location.href);
                          url.hash = id;
                          window.history.replaceState(null, "", url);
                        }}
                      >
                        <span class="mono" translate="no">
                          {tool().label}
                        </span>
                        <span class="agent-tools-runtime-chip__meta">
                          {renderEffectiveToolBadge(tool())}
                        </span>
                      </Dynamic>
                    );
                  }}
                </For>
                {hiddenEffectiveToolCount() > 0 ? (
                  <span class="agent-tools-runtime-chip agent-tools-runtime-chip--more">
                    {t("agentTools.morePreview", {
                      count: String(hiddenEffectiveToolCount()),
                    })}
                  </span>
                ) : undefined}
              </div>
            </div>
          </Show>
        }
      >
        <Show
          when={props.preview.status === "previewLoading"}
          fallback={<SettingsEmpty message={t(`agentTools.${props.preview.empty}`)} />}
        >
          <SettingsLoadingSkeleton label={t(`agentTools.${props.preview.empty}`)} rows={2} />
        </Show>
      </Show>
    </SettingsSection>
  );
}

export function ToolListed(props: { preview: EffectivePreview }) {
  return <code>{previewStatus(props.preview) ?? props.preview.facts?.available.size ?? 0}</code>;
}

export function ToolPreview(props: {
  preview: EffectivePreview;
  tool: AgentToolEntry;
  part: "details" | "policy";
  configDirty: boolean;
}) {
  const status = () => previewStatus(props.preview);
  const unverifiedReason = () =>
    status() ?? (props.configDirty ? t("agentTools.unsavedAvailability") : null);
  const toolAccess = () => (unverifiedReason() ? null : (props.preview.result?.toolAccess ?? null));
  const activeEntry = () =>
    props.preview.facts?.active.get(normalizeToolPolicyName(props.tool.id)) ?? null;
  const diagnostic = () =>
    unverifiedReason()
      ? null
      : (props.preview.facts?.diagnostics.get(normalizeToolPolicyName(props.tool.id)) ?? null);
  const availability = createMemo(
    () => resolveToolAvailability(diagnostic(), activeEntry(), unverifiedReason(), status()),
    { lazy: true },
  );
  const label = () => {
    const reason = unverifiedReason();
    if (reason) {
      return reason;
    }
    const entry = activeEntry();
    return entry?.deniedBySession
      ? t("agentTools.sessionRestricted")
      : entry
        ? t("agentTools.previewVia", { source: renderEffectiveToolBadge(entry) })
        : availability().reason || availability().summary;
  };
  return (
    <>{props.part === "details" ? label() : renderToolPolicyDetails(diagnostic(), toolAccess())}</>
  );
}
