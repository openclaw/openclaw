import "../../styles/config.css";
import type { JSX } from "@solidjs/web";
import { createMemo, Errored, lazy, Loading, Show } from "solid-js";
import { findControlUiSetting } from "../../../../src/shared/control-ui-settings/index.ts";
import { subtitleForRoute, titleForRoute } from "../../app-navigation.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import { hasNativeBrowserBridge } from "../../app/native-browser-host.ts";
import { isBrowserPanelAvailable } from "../../app/panel-availability.ts";
import { localizedHintForPath } from "../../components/config-form.shared.ts";
import {
  SettingsPage,
  SettingsPageHeader,
  LearnMoreLink,
  SettingsToggleRow,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import { configSettingSection } from "../../lib/config-setting-id.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createConfigPage } from "./config-page-state.ts";
import { defaultConfigSelection, type ConfigPageId } from "./config-sections.ts";
import { configGatewayAuth } from "./gateway-auth-draft.ts";
import { GatewayAuthSettings } from "./gateway-auth-settings.tsx";
import { mcpSettingsSchema, readMcpAppsEnabled } from "./mcp-schema.ts";
import { memorySettingsSchema } from "./memory-schema.ts";
import type { ConfigRouteData } from "./route-data.ts";
import { talkSettingsSchema } from "./talk-schema.ts";
import { preloadConfigSection } from "./view-lazy.ts";
import { ConfigReadError, ConfigReadLoading } from "./view-readiness.tsx";
import type { ConfigProps } from "./view-types.ts";
import { Config } from "./view.tsx";

registerRouteSubtitlesEnglish();
export type { ConfigPageId } from "./config-sections.ts";

const Mcp = lazy(() => import("./mcp.tsx"), { export: "Mcp" });
// Stays lazy: it pulls in the schema form, which pages without an editor never load.
const McpServerEditor = lazy(() => import("./mcp-server-editor.tsx"), {
  export: "McpServerEditor",
});
const MeetingCaptureSettings = lazy(() => import("./meeting-capture.tsx"), {
  export: "MeetingCaptureSettings",
});
const MemorySettingsPage = lazy(() => import("./memory-page.tsx"), {
  export: "MemorySettingsPage",
});
const SecurityPage = lazy(() => import("./security.tsx"), { export: "SecurityPage" });
const SessionStorageSettings = lazy(() => import("./session-storage.tsx"), {
  export: "SessionStorageSettings",
});
const TalkSettingsPage = lazy(() => import("./talk-page.tsx"), { export: "TalkSettingsPage" });
const UpdatesPage = lazy(() => import("./updates-page.tsx"), { export: "UpdatesPage" });
const ToolWorkflows = lazy(() => import("./tool-workflows.tsx"), { export: "ToolWorkflows" });

export function preloadConfigPage(
  pageId: ConfigPageId,
  section = defaultConfigSelection(pageId).activeSection,
) {
  if (pageId === "updates") {
    return UpdatesPage.preload();
  }
  if (pageId === "memory") {
    return MemorySettingsPage.preload();
  }
  if (pageId === "talk") {
    return TalkSettingsPage.preload();
  }
  return Promise.all([
    preloadConfigSection(section),
    ...(pageId === "mcp" ? [Mcp.preload()] : []),
    ...(pageId === "security" ? [SecurityPage.preload()] : []),
    ...(pageId === "communications" && section === "transcripts"
      ? [MeetingCaptureSettings.preload()]
      : []),
    ...(pageId === "ai-agents" && section === "session" ? [SessionStorageSettings.preload()] : []),
  ]);
}

function renderConfigPageSubtitle(pageId: ConfigPageId) {
  switch (pageId) {
    case "appearance":
      return (
        <>
          {t("configView.appearance.intro")}{" "}
          <LearnMoreLink url="https://docs.openclaw.ai/web/control-ui" />
        </>
      );
    case "mcp":
      return (
        <>
          {t("subtitles.mcp")} <LearnMoreLink url="https://docs.openclaw.ai/tools/mcp" />
        </>
      );
    case "security":
      return (
        <>
          {t("subtitles.security")}{" "}
          <LearnMoreLink url="https://docs.openclaw.ai/gateway/security" />
        </>
      );
    case "talk":
      return <LearnMoreLink url="https://docs.openclaw.ai/nodes/talk" />;
    default:
      return subtitleForRoute(pageId);
  }
}

function ConfigBody(props: {
  state: ReturnType<typeof createConfigPage>;
  pageId: ConfigPageId;
  routeData: ConfigRouteData | null;
  config: ConfigProps;
  configObject: Record<string, unknown>;
}) {
  const context = () => props.state.application();
  // Staged gateway.auth edits; they never ride the autosaved draft.
  const gatewayAuth = () => configGatewayAuth(context());
  const renderSection = (editor: JSX.Element) => (
    <>
      {/* Its own section above the schema form, not a row inside the form's card. */}
      <Show when={props.config.activeSection === "gateway" && props.config.formValue}>
        <SettingsPage>
          <GatewayAuthSettings
            auth={gatewayAuth().card(props.config.formValue)}
            disabled={props.state.mutationDisabled()}
            onPatch={(path, value) => gatewayAuth().stage(path, { value })}
          />
        </SettingsPage>
      </Show>
      <Show
        when={props.pageId === "communications" && props.config.activeSection === "transcripts"}
        fallback={
          <Show
            when={props.pageId === "ai-agents" && props.config.activeSection === "session"}
            fallback={editor}
          >
            <SessionStorageSettings
              mutationDisabled={props.state.mutationDisabled()}
              advancedExpanded={
                props.config.forceAdvancedSection === "session" ||
                props.routeData?.targetBlockId === "config-section-session"
              }
              buildEditor={() => editor}
            />
          </Show>
        }
      >
        <MeetingCaptureSettings
          mutationDisabled={props.state.mutationDisabled()}
          advancedExpanded={
            props.config.forceAdvancedSection === "transcripts" ||
            props.routeData?.targetBlockId === "config-section-transcripts"
          }
          buildEditor={() => editor}
        />
      </Show>
    </>
  );
  const prelude = (
    <>
      <Show when={props.pageId === "ai-agents" && props.config.activeSection === "tools"}>
        <ToolWorkflows
          config={props.config.formValue}
          disabled={props.state.mutationDisabled() || !props.config.formValue}
          onPatch={(path, value) => props.config.onFormPatch(path, value)}
        />
      </Show>
      <Show
        when={
          props.config.activeSection === "browser" &&
          isBrowserPanelAvailable(context().gateway.snapshot) &&
          !hasNativeBrowserBridge()
        }
      >
        <SettingsToggleRow
          setting="local.openLinksInControlUiBrowser"
          title={t("browserLinkPreferences.openInControlUi")}
          checked={props.config.openLinksInControlUiBrowser === true}
          onChange={(enabled) =>
            props.config.onAppearanceChange({ openLinksInControlUiBrowser: enabled })
          }
        />
      </Show>
    </>
  );
  const config = createMemo(() => ({
    ...gatewayAuth().bindForm(props.config),
    renderSection,
    sectionPrelude: prelude,
  }));
  const editor = (section: string, label: string, schema = config().schema) => (
    <Config
      {...config()}
      schema={schema}
      uiHints={
        section === "talk"
          ? {
              ...config().uiHints,
              "talk.realtime.speakerVoiceId": {
                ...config().uiHints["talk.realtime.speakerVoiceId"],
                advanced: false,
              },
            }
          : config().uiHints
      }
      activeSection={section}
      activeSubsection={null}
      showModeToggle={false}
      embeddedEditor
      navRootLabel={label}
    />
  );
  return (
    <>
      <Show when={props.pageId === "updates"}>
        <UpdatesPage
          context={context()}
          configObject={props.configObject}
          nowMs={props.state.nowMs()}
          configBusy={props.state.mutationDisabled()}
          updateBusy={props.state.updateBusy()}
          statusRead={props.state.updates.read()}
          onCheckStatus={props.state.updates.refresh}
          captureCommandPresentation={props.state.updates.captureCommandPresentation}
        />
      </Show>
      <Show when={props.pageId === "memory"}>
        <MemorySettingsPage
          configObject={props.configObject}
          mutationDisabled={props.state.mutationDisabled()}
          pluginsHref={pathForRoute("plugins", context().basePath)}
          memoryImportHref={pathForRoute("memory-import", context().basePath)}
          routeData={props.routeData}
          admittedRoute={props.state.admittedRoute}
          buildEditor={() =>
            editor("memory", t("tabs.memory"), memorySettingsSchema(config().schema))
          }
        />
      </Show>
      <Show when={props.pageId === "talk"}>
        <TalkSettingsPage
          presentationRetired={props.config.presentationRetired}
          configObject={props.configObject}
          mutationDisabled={props.state.mutationDisabled()}
          schema={config().schema}
          buildEditor={() => editor("talk", t("tabs.talk"), talkSettingsSchema(config().schema))}
        />
      </Show>
      <Show when={props.pageId === "mcp"}>
        <Mcp
          linkedSetting={props.routeData?.targetBlockId}
          editor={
            <Config
              {...config()}
              schema={mcpSettingsSchema(config().schema)}
              activeSection="mcp"
              activeSubsection={null}
              showModeToggle={false}
              showSectionDocs={false}
              embeddedEditor
              navRootLabel="MCP"
              sectionTitle={t("mcpPage.settings")}
              sectionPrelude={
                <SettingsToggleRow
                  setting="mcp.apps.enabled"
                  title={t("mcpPage.apps")}
                  description={
                    localizedHintForPath(["mcp", "apps", "enabled"], config().uiHints)?.help
                  }
                  checked={readMcpAppsEnabled(config().formValue)}
                  disabled={
                    config().loading ||
                    config().saving ||
                    config().applying ||
                    config().updating ||
                    !config().formValue ||
                    config().mutationAllowed === false
                  }
                  onChange={(enabled) => config().onFormPatch(["mcp", "apps", "enabled"], enabled)}
                />
              }
            />
          }
          renderServerEditor={(server, onRenamed) => (
            <Loading>
              <McpServerEditor
                config={config()}
                linkedSetting={props.routeData?.targetBlockId}
                server={server}
                onRenamed={onRenamed}
              />
            </Loading>
          )}
        />
      </Show>
      <Show when={props.pageId === "security"}>
        <SecurityPage
          context={context()}
          configBusy={props.state.mutationDisabled()}
          configObject={props.configObject}
          configLoaded={props.config.configLoaded}
          gatewayUrl={props.config.gatewayUrl}
          buildEditor={(curatedSections) => (
            <Config
              {...config()}
              activeSection={null}
              activeSubsection={null}
              settingsLayout="stack"
              embeddedEditor
              curatedSections={curatedSections}
            />
          )}
        />
      </Show>
      <Show when={!["updates", "memory", "talk", "mcp", "security"].includes(props.pageId)}>
        <Show
          when={
            props.pageId === "advanced" ||
            (props.pageId === "ai-agents" && props.config.activeSection === "agents")
          }
          fallback={<Config {...config()} />}
        >
          <Config {...config()} progressive={!props.routeData?.targetBlockId} />
        </Show>
      </Show>
    </>
  );
}

type ConfigPageProps = { pageId: ConfigPageId; routeData: ConfigRouteData | null };

function ConfigPage(props: ConfigPageProps) {
  const context = useApplication();
  const state = createConfigPage(context, () => ({
    pageId: props.pageId,
    routeData: props.routeData,
  }));
  return (
    <openclaw-config-page>
      <Show when={props.pageId !== "memory"}>
        <SettingsPageHeader
          title={titleForRoute(props.pageId, t)}
          subtitle={renderConfigPageSubtitle(props.pageId)}
        />
      </Show>
      <SettingsWorkspace>
        <Errored
          fallback={(error, retry) => (
            <ConfigReadError message={formatUiError(error())} onRetry={retry} />
          )}
        >
          <Loading on={props.pageId} fallback={<ConfigReadLoading message={t("common.loading")} />}>
            <ConfigBody
              state={state}
              pageId={props.pageId}
              routeData={props.routeData}
              config={state.configProps()}
              configObject={state.configObject()}
            />
          </Loading>
        </Errored>
      </SettingsWorkspace>
    </openclaw-config-page>
  );
}

export type ConfigPageRouteData = ConfigRouteData & { pageId: ConfigPageId };

// Keep renderer identity shared across subpages so route changes preserve this owner.
export function ConfigRoute(props: SolidRouteProps<ConfigPageRouteData>) {
  // A link to one setting names its section through the setting list or its config path. The
  // list stays out of the boot bundle, so the route resolves it here rather than in its loader.
  const routeData = createMemo(() => {
    const data = props.data;
    const place = data?.targetBlockId ? findControlUiSetting(data.targetBlockId) : undefined;
    const section = place?.entry.section ?? configSettingSection(data?.targetBlockId ?? null);
    return data && section !== null
      ? {
          ...data,
          section: data.section ?? section,
          // Hand-built rows sit outside the advanced group; only generic form rows need it open.
          advanced: data.advanced || !place,
        }
      : data;
  });
  return (
    <Show when={routeData()}>
      {(data) => <ConfigPage pageId={data().pageId} routeData={data()} />}
    </Show>
  );
}
