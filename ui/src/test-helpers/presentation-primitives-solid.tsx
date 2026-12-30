import { render, type JSX } from "@solidjs/web";
import { createSignal, For } from "solid-js";
import { brandPath } from "../components/icon-data-brand.ts";
import { CloudProfileIcon } from "../components/solid/cloud-profile-icon.tsx";
import { CopyButton } from "../components/solid/copy-button.tsx";
import { BrandIcon, Icon, IconSvg } from "../components/solid/icon.tsx";
import { Kbd, KeyboardShortcut } from "../components/solid/kbd.tsx";
import { AgentStartupState, LazyViewError } from "../components/solid/lazy-view-error.tsx";
import { ConnectingSplash } from "../components/solid/loading-skeleton.tsx";
import { LoadingState } from "../components/solid/loading-state.tsx";
import { PanelEmptyState } from "../components/solid/panel-empty-state.tsx";
import { PanelIconButton } from "../components/solid/panel-icon-button.tsx";
import {
  PanelLoadingSkeleton,
  type PanelLoadingSkeletonVariant,
} from "../components/solid/panel-loading-skeleton.tsx";
import { PanelRefreshStatus } from "../components/solid/panel-refresh-status.tsx";
import { ProviderBrandIcon, ProviderFallbackIcon } from "../components/solid/provider-icon.tsx";
import type { SettingsSegmentedProps } from "../components/solid/settings-ui.tsx";
import * as settings from "../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../components/solid/settings-workspace.tsx";
import { Switch } from "../components/solid/switch.tsx";
import { finishFixture, group, recordAction, root } from "./presentation-primitives-fixture.ts";

const options = [
  { value: "fast", label: "Fast" },
  { value: "balanced", label: "Balanced" },
  { value: "disabled", label: "Unavailable", disabled: true },
];
function Button(props: { label: string; action?: string }) {
  return (
    <button class="btn" onClick={() => recordAction(props.action ?? props.label)}>
      {props.label}
    </button>
  );
}
function Card(props: { label: string; kind?: string; children: JSX.Element }) {
  return (
    <section class="presentation-fixture__card" data-example={props.label}>
      <h2>{props.label}</h2>
      <div
        class={[
          "presentation-fixture__body",
          { [`presentation-fixture__body--${props.kind}`]: Boolean(props.kind) },
        ]}
      >
        {props.children}
      </div>
    </section>
  );
}
type FixtureChoice<T> = T extends unknown ? Omit<T, "options" | "ariaLabel"> : never;
function ChoiceRow(
  props: FixtureChoice<SettingsSegmentedProps<string, JSX.Element>> & {
    title: string;
    stackedOnNarrow?: boolean;
  },
) {
  return (
    <settings.SettingsRow
      title={props.title}
      stackedOnNarrow={props.stackedOnNarrow}
      control={<settings.SettingsSegmented {...props} ariaLabel={props.title} options={options} />}
    />
  );
}
function SettingsPage() {
  return (
    <SettingsWorkspace>
      <settings.SettingsPage wide>
        <settings.SettingsPageHeader
          title="Presentation settings"
          subtitle="Shared settings layout and controls."
          actions={<Button label="Save" />}
        />
        <settings.SettingsSection
          title="General"
          description="A longer section description that wraps on narrow screens."
          count={3}
          actions={<Button label="Add" />}
          notice={<div class="callout info">Changes apply to this device.</div>}
        >
          <settings.SettingsRow
            title="Workspace"
            description="The active local workspace."
            control={<settings.SettingsValue value="Personal" mono />}
          />
          <settings.SettingsNavRow
            title="Advanced"
            description="Open additional preferences."
            onClick={() => recordAction("advanced")}
          />
          <settings.SettingsRow
            title="Wrapping control"
            description="This field moves below its description on a phone."
            stackedOnNarrow
            control={
              <input
                class="settings-input"
                aria-label="Workspace name"
                value="A long workspace name"
              />
            }
          />
        </settings.SettingsSection>
        <settings.SettingsSection title="Service status" carapace>
          <For each={["ok", "warn", "danger", "accent", "muted"] as const}>
            {(kind) => (
              <settings.SettingsRow
                title={kind}
                carapace
                control={<settings.SettingsStatus kind={kind} label={kind} carapace />}
              />
            )}
          </For>
        </settings.SettingsSection>
        <settings.SettingsSection title="Danger zone" danger>
          <settings.SettingsRow
            title="Reset preferences"
            description="Only this synthetic workspace is affected."
            control={<Button label="Reset" />}
          />
        </settings.SettingsSection>
        <settings.SettingsEmpty message="No additional settings" />
        <settings.SettingsLoadingSkeleton label="Loading settings" rows={2} carapace />
      </settings.SettingsPage>
    </SettingsWorkspace>
  );
}
function Controls() {
  const [checked, setChecked] = createSignal(false);
  const [segment, setSegment] = createSignal("balanced");
  const [visible, setVisible] = createSignal(false);
  const [secret, setSecret] = createSignal("synthetic-token");
  return (
    <settings.SettingsPage>
      <settings.SettingsSection
        title="Controlled inputs"
        description="Accepted, rejected, disabled, and keyboard-driven choices."
      >
        <settings.SettingsToggleRow
          title="Accept toggle"
          description="A whole-row activation changes this setting."
          checked={checked()}
          onChange={(next) => {
            setChecked(next);
            recordAction(`toggle:${next}`);
          }}
        />
        <settings.SettingsRow
          title="Rejected toggle"
          control={
            <Switch
              ariaLabel="Rejected toggle"
              checked={false}
              onChange={() => {
                recordAction("toggle:rejected");
                return false;
              }}
            />
          }
        />
        <settings.SettingsToggleRow
          title="Disabled toggle"
          checked
          disabled
          onChange={() => recordAction("unexpected")}
        />
        <ChoiceRow
          title="Quality"
          stackedOnNarrow
          value={segment()}
          onChange={(next) => {
            setSegment(next);
            recordAction(`quality:${next}`);
          }}
        />
        <ChoiceRow
          title="Rejected quality"
          value="balanced"
          onChange={() => {
            recordAction("quality:rejected");
            return false;
          }}
        />
        <ChoiceRow
          title="Disabled quality"
          value="balanced"
          disabled
          onChange={() => recordAction("unexpected")}
        />
        <ChoiceRow title="Button choices" value={segment()} mode="buttons" onChange={setSegment} />
        <settings.SettingsRow
          title="Secret"
          control={
            <settings.SettingsSecretInput
              ariaLabel="Secret"
              value={secret()}
              visible={visible()}
              toggleLabel="Toggle secret"
              onInput={setSecret}
              onToggle={() => setVisible(!visible())}
            />
          }
        />
      </settings.SettingsSection>
    </settings.SettingsPage>
  );
}
function Feedback() {
  return (
    <>
      <Card label="Empty with action" kind="empty">
        <PanelEmptyState
          icon={<Icon name="folder" />}
          heading="No files"
          description="Add a file to begin working in this panel."
          action={<Button label="Add file" action="add-file" />}
        />
      </Card>
      <For each={[null, "Synthetic refresh failure"]}>
        {(error) => (
          <Card label={error ? "Refresh failed" : "Refresh stale"}>
            <PanelRefreshStatus
              status={{ error, hasLoaded: true, stale: true, awaitingGateway: false }}
            />
          </Card>
        )}
      </For>
      <Card label="Lazy error">
        <LazyViewError
          error={new Error("Synthetic module failure")}
          subtitle="Files could not open."
          onRetry={() => recordAction("retry")}
          onClose={() => recordAction("close")}
        />
      </Card>
      <Card label="Stale module">
        <LazyViewError
          error={new Error("Synthetic stale module")}
          stale
          onRetry={() => recordAction("reload")}
        />
      </Card>
      <Card label="Inline error">
        <LazyViewError
          error="Synthetic inline error"
          render={() => <p>Existing panel content remains visible.</p>}
          onRetry={() => recordAction("inline-retry")}
        />
      </Card>
      <Card label="Actions and shortcuts">
        <div class="presentation-fixture__inline">
          <CopyButton text="synthetic clipboard text" idleLabel="Copy text" />
          <CopyButton text="" idleLabel="Copy unavailable text" />
          <PanelIconButton
            label="Refresh panel"
            icon={<Icon name="refresh" />}
            class="btn btn--icon"
            onClick={() => recordAction("refresh")}
          />
          <PanelIconButton
            label="Busy panel"
            icon={<Icon name="refresh" />}
            class="btn btn--icon"
            onClick={() => recordAction("unexpected")}
            disabled
            busy
          />
          <Kbd keys={["⌘", "↵"]} />
          <KeyboardShortcut combo={{ key: "k", modifiers: ["mod"] }} applePlatform={false} />
        </div>
      </Card>
    </>
  );
}
function Icons() {
  const samples = [
    ...(
      [
        "copy",
        "check",
        "info",
        "refresh",
        "alertTriangle",
        "folder",
        "mark",
        "lobster",
        "github",
      ] as const
    ).map((name) => ({ label: name, icon: <Icon name={name} /> })),
    { label: "github", icon: <BrandIcon name="github" /> },
    {
      label: "reddit",
      icon: (
        <IconSvg
          data={brandPath(
            "M12 0C5.373 0 0 5.373 0 12c0 3.314 1.343 6.314 3.515 8.485l-2.286 2.286C.775 23.225 1.097 24 1.738 24H12c6.627 0 12-5.373 12-12S18.627 0 12 0Zm4.388 3.199c1.104 0 1.999.895 1.999 1.999 0 1.105-.895 2-1.999 2-.946 0-1.739-.657-1.947-1.539v.002c-1.147.162-2.032 1.15-2.032 2.341v.007c1.776.067 3.4.567 4.686 1.363.473-.363 1.064-.58 1.707-.58 1.547 0 2.802 1.254 2.802 2.802 0 1.117-.655 2.081-1.601 2.531-.088 3.256-3.637 5.876-7.997 5.876-4.361 0-7.905-2.617-7.998-5.87-.954-.447-1.614-1.415-1.614-2.538 0-1.548 1.255-2.802 2.803-2.802.645 0 1.239.218 1.712.585 1.275-.79 2.881-1.291 4.64-1.365v-.01c0-1.663 1.263-3.034 2.88-3.207.188-.911.993-1.595 1.959-1.595Zm-8.085 8.376c-.784 0-1.459.78-1.506 1.797-.047 1.016.64 1.429 1.426 1.429.786 0 1.371-.369 1.418-1.385.047-1.017-.553-1.841-1.338-1.841Zm7.406 0c-.786 0-1.385.824-1.338 1.841.047 1.017.634 1.385 1.418 1.385.785 0 1.473-.413 1.426-1.429-.046-1.017-.721-1.797-1.506-1.797Zm-3.703 4.013c-.974 0-1.907.048-2.77.135-.147.015-.241.168-.183.305.483 1.154 1.622 1.964 2.953 1.964 1.33 0 2.47-.81 2.953-1.964.057-.137-.037-.29-.184-.305-.863-.087-1.795-.135-2.769-.135Z",
          )}
        />
      ),
    },
    { label: "discord", icon: <BrandIcon name="discord" /> },
    { label: "x", icon: <BrandIcon name="x" /> },
    ...["google", "acp-copilot", "anthropic", "unknown"].map((provider) => ({
      label: provider,
      icon: <ProviderBrandIcon provider={provider} />,
    })),
    { label: "Emoji fallback", icon: <ProviderFallbackIcon label="👨‍👩‍👧‍👦" /> },
    { label: "Cloud profile", icon: <CloudProfileIcon profile={{ providerId: "google" }} /> },
  ];
  return (
    <Card label="Icon families">
      <div class="presentation-fixture__icons">
        <For each={samples}>
          {(sample) => (
            <div>
              {sample.icon}
              <span>{sample.label}</span>
            </div>
          )}
        </For>
      </div>
    </Card>
  );
}
function Skeletons() {
  const variants: PanelLoadingSkeletonVariant[] =
    group === "skeleton-structure"
      ? ["board", "browser", "desktop"]
      : group === "skeleton-content"
        ? ["files", "file-list", "document", "review"]
        : ["chat", "discussion", "terminal"];
  return (
    <>
      <For each={variants}>
        {(variant) => (
          <Card label={variant} kind="panel">
            <PanelLoadingSkeleton variant={variant} label={`Loading ${variant}`} />
          </Card>
        )}
      </For>
      {group === "skeleton-conversation" ? (
        <>
          <Card label="compact">
            <PanelLoadingSkeleton variant="terminal" label="Loading compact terminal" compact />
          </Card>
          <Card label="overlay" kind="panel">
            <p>Retained content</p>
            <PanelLoadingSkeleton variant="files" label="Refreshing files" overlay />
          </Card>
        </>
      ) : undefined}
    </>
  );
}
function Gallery() {
  return (
    <>
      <h1>{group}</h1>
      <div class={group === "settings" || group === "controls" ? "" : "presentation-fixture__grid"}>
        {group === "settings" ? (
          <SettingsPage />
        ) : group === "controls" ? (
          <Controls />
        ) : group === "feedback" ? (
          <Feedback />
        ) : group === "icons" ? (
          <Icons />
        ) : group === "loading" ? (
          <>
            <Card label="Loading route" kind="loading">
              <LoadingState />
            </Card>
            <Card label="Connecting" kind="loading">
              <ConnectingSplash status="Connecting to Gateway" />
            </Card>
            <Card label="Starting agent">
              <AgentStartupState />
            </Card>
          </>
        ) : (
          <Skeletons />
        )}
      </div>
    </>
  );
}
const dispose = render(() => <Gallery />, root);
window.addEventListener("pagehide", dispose, { once: true });
finishFixture();
