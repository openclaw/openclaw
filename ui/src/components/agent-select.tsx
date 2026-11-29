import type { JSX } from "@solidjs/web";
import { createMemo, onSettled, Show, type Accessor } from "solid-js";
import type { AgentIdentityResult } from "../api/types.ts";
import { resolveAgentTextAvatar } from "../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../lib/avatar.ts";
import { createIdentityAvatars } from "../lib/identity-avatar-loader.ts";
import { t } from "../lib/reactive/i18n.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../lib/solid-bridge.ts";
import type { AgentSelectOption } from "./agent-select-types.ts";
import { PickerContent } from "./select-picker-view.tsx";
import { Icon } from "./solid/icon.tsx";
import { useAvatarGatewayContext } from "./solid/identity-avatar-view.ts";
import { AgentOptionAvatar } from "./solid/identity-avatar.tsx";
import "../styles/select-picker.css";
import { MenuHeading } from "./solid/menu-heading.tsx";

type AgentSelectProps = {
  options: readonly AgentSelectOption[];
  triggerAttrs?: (attrs: JSX.ButtonHTMLAttributes<HTMLButtonElement>) => typeof attrs;
  value: string;
  placeholder: string;
  accessibleLabel: string;
  menuLabel: string;
  identityById: Record<string, AgentIdentityResult>;
  disabled: boolean;
  variant: "default" | "compact";
  onSelect: (value: string) => void;
  focusTargetsRef?: (readTargets: () => readonly HTMLElement[]) => void;
  identityTargetsRef?: (readTargets: () => readonly string[]) => void;
  onIdentityTargetsChange?: () => void;
};
export type AgentSelectElement = SolidBridgeElement<AgentSelectProps>;
defineSolidBridge<AgentSelectProps>(
  "openclaw-agent-select",
  (props, host) => {
    const options = createMemo(() => {
      const targets = new Map<string, string | null | undefined>();
      for (const { label, agent } of props.options) {
        // null means distinct targets, not two routes to the same default agent.
        targets.set(
          label,
          targets.has(label) && targets.get(label) !== agent?.id ? null : agent?.id,
        );
      }
      return props.options.map((option) => {
        const { label, agent } = option;
        return targets.get(label) === null && agent && label !== agent.id
          ? { ...option, label: `${label} (${agent.id})` }
          : option;
      });
    });
    const selected = createMemo(() => options().find((option) => option.value === props.value));
    const triggerOption = createMemo<AgentSelectOption | undefined>(() => {
      const value = props.value;
      return selected() ?? (value ? { value, label: value, agent: { id: value } } : undefined);
    });
    const mountedRows = new Set<Accessor<AgentSelectOption>>();
    let active = false;
    let targetsQueued = false;
    const identityTargets = () =>
      active
        ? [
            ...new Set([
              triggerOption()?.agent?.id,
              ...[...mountedRows].map((row) => row().agent?.id),
            ]),
          ].filter((id): id is string => Boolean(id))
        : [];
    function notifyIdentityTargets() {
      if (targetsQueued) {
        return;
      }
      targetsQueued = true;
      // One settled window requests one batch, even when many rows mount together.
      queueMicrotask(() => {
        targetsQueued = false;
        if (active) {
          props.onIdentityTargetsChange?.();
        }
      });
    }
    onSettled(() => {
      active = true;
      props.identityTargetsRef?.(identityTargets);
      notifyIdentityTargets();
      return () => {
        active = false;
      };
    });
    const label = () => triggerOption()?.label ?? (props.placeholder || t("agents.noAgents"));
    const accessibleLabel = () => [label(), selected()?.badge].filter(Boolean).join(", ");
    const gateway = useAvatarGatewayContext();
    function Avatar(avatarProps: { option: AgentSelectOption }) {
      // Each mounted row owns one lease; windowing never resolves the hidden roster.
      const loader = createIdentityAvatars();
      onSettled(() => loader.connect());
      const source = projectOwner(loader, (owner) => owner);
      const avatar = createMemo(() => {
        gateway();
        const option = avatarProps.option;
        const identity = option.agent ? (props.identityById[option.agent.id] ?? null) : null;
        const url = option.agent ? resolveAgentAvatarUrl(option.agent, identity) : null;
        return source.read().withActiveRoutes(() => ({
          textAvatar: option.agent ? resolveAgentTextAvatar(option.agent, identity) : null,
          image: url ? loader.resolve(url) : null,
          onError: url ? loader.imageErrorHandler(url) : undefined,
        }));
      });
      return <AgentOptionAvatar option={avatarProps.option} avatar={avatar()} />;
    }
    function renderOption(
      attributes: Accessor<JSX.HTMLAttributes<HTMLDivElement>>,
      option: Accessor<AgentSelectOption>,
    ) {
      const isSelected = () => option().value === props.value;
      onSettled(() => {
        mountedRows.add(option);
        notifyIdentityTargets();
        return () => {
          mountedRows.delete(option);
          notifyIdentityTargets();
        };
      });
      return (
        <div
          {...attributes()}
          {...{ value: option().value }}
          class={[attributes().class, "oc-menu-item", "agent-select__option"]}
          data-agent-option=""
          data-selected={isSelected() ? "" : undefined}
          aria-label={[option().label, option().description, option().badge]
            .filter(Boolean)
            .join(", ")}
        >
          <span class="oc-menu-item__check" aria-hidden="true">
            {isSelected() ? "✓" : ""}
          </span>
          <span class="oc-menu-item__icon">
            <Avatar option={option()} />
          </span>
          <span class="oc-menu-item__label">
            <span class="agent-select__option-copy">
              <span class="agent-select__option-heading">
                <span class="agent-select__option-label">{option().label}</span>
                <Show when={option().badge}>
                  <span class="agent-select__badge">{option().badge}</span>
                </Show>
              </span>
              <Show when={option().description}>
                <span class="agent-select__option-description">{option().description}</span>
              </Show>
            </span>
          </span>
          <span class="oc-menu-item__details">
            <span class="agent-select__option-state" aria-hidden="true">
              <Show when={isSelected()}>
                <span class="agent-select__option-check">
                  <Icon name="check" />
                </span>
              </Show>
            </span>
          </span>
        </div>
      );
    }
    const renderers = {
      menuClass: "oc-menu agent-select__menu",
      header: (
        <Show when={props.menuLabel}>
          <MenuHeading label={props.menuLabel} />
        </Show>
      ),
      trigger: (attributes: Accessor<JSX.ButtonHTMLAttributes<HTMLButtonElement>>) => (
        <button
          {...(props.triggerAttrs?.(attributes()) ?? attributes())}
          class="agent-select__trigger"
          aria-label={
            props.accessibleLabel
              ? `${props.accessibleLabel}: ${accessibleLabel()}`
              : accessibleLabel()
          }
        >
          <Show when={triggerOption()}>{(option) => <Avatar option={option()} />}</Show>
          <span class="agent-select__label">{label()}</span>
          <Show when={selected()?.badge}>
            <span class="agent-select__badge">{selected()?.badge}</span>
          </Show>
          <span class="agent-select__chevron" aria-hidden="true">
            <Icon name="chevronDown" />
          </span>
        </button>
      ),
      option: renderOption,
    };
    return (
      <div class={["agent-select", { "agent-select--compact": props.variant === "compact" }]}>
        <PickerContent
          host={host}
          params={{
            get label() {
              return props.menuLabel || props.accessibleLabel || label();
            },
            get value() {
              return selected()?.value ?? null;
            },
            get options() {
              return options();
            },
            get disabled() {
              return props.disabled || props.options.length === 0;
            },
            searchable: true,
            phoneSheet: true,
            // Agent menus have a fixed width; no offscreen sizing rows are needed.
            windowed: () => "",
            showOptionTooltips: false,
            focusRef: (handle) =>
              props.focusTargetsRef?.(() =>
                handle.elements().filter((element) => element.tabIndex >= 0),
              ),
            onChange: (value) => {
              if (value !== props.value) {
                props.onSelect(value);
              }
            },
          }}
          renderers={renderers}
        />
      </div>
    );
  },
  {
    properties: {
      options: { default: [], attribute: false },
      triggerAttrs: { default: undefined, attribute: false },
      value: { default: "", attribute: false },
      placeholder: { default: "", attribute: false },
      accessibleLabel: { default: "", attribute: false },
      menuLabel: { default: "", attribute: false },
      identityById: { default: {}, attribute: false },
      disabled: { default: false, attribute: false },
      variant: { default: "default", attribute: false },
      onSelect: { default: () => {}, attribute: false },
      focusTargetsRef: { default: undefined, attribute: false },
      identityTargetsRef: { default: undefined, attribute: false },
      onIdentityTargetsChange: { default: undefined, attribute: false },
    },
  },
);
