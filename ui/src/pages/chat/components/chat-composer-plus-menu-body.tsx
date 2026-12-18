import { createMemo, createSignal, lazy, mapArray, onSettled, Show } from "solid-js";
import PluginArtwork from "../../../components/plugin-artwork.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import type { MenuEntry, MenuItem } from "../../../components/solid/menu.tsx";
import { registerChatComposerMenuEnglish } from "../../../i18n/locales/en-chat-composer-menu.ts";
import { i18nRevision, registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import {
  countSessionToolOverrides,
  nextWebSearchToolOverrides,
  resolveWebSearchToolOverrideState,
} from "../../../lib/sessions/tool-overrides.ts";
import { uploadsEnabled } from "../../../lib/uploads.ts";
import type { ChatComposerPlusMenuView } from "../composer-capability-types.ts";
import type { MicrophonePickerProps } from "../composer-microphone-picker.ts";
import "./chat-camera-capture.tsx";
import { createAudioRecordingEnabled } from "./chat-attachment-inputs.ts";
import {
  composerAttachmentMenuItems,
  handleComposerAttachmentSelection,
} from "./chat-composer-attachment-menu.tsx";
import {
  menuChevron,
  renderBackRow,
  renderCapabilityMenuState,
  renderCapabilityToggleRow,
  menuDivider,
} from "./chat-composer-menu-rows.tsx";
import type { MicrophoneMenuActions } from "./chat-composer-microphone-menu.tsx";
import { ChatComposerPlusMenuFrame } from "./chat-composer-plus-menu-frame.tsx";
import type {
  ChatComposerPlusMenuContentProps,
  ChatComposerPlusMenuResolvedProps,
} from "./chat-composer-plus-menu.types.ts";
import { createComposerResourceMenu } from "./chat-composer-resource-menu.tsx";

registerEnglishCatalog(registerChatComposerMenuEnglish);

const Subview = lazy(() => import("./chat-composer-plus-menu-subview.tsx"), {
  export: "ChatComposerPlusMenuSubview",
});

const MicrophoneMenu = lazy(() => import("./chat-composer-microphone-menu.tsx"), {
  export: "MicrophoneMenu",
});

function MobileMicrophoneOptions(
  props: ChatComposerPlusMenuResolvedProps & {
    picker: MicrophonePickerProps;
    back: () => void;
  },
) {
  const [actions, setActions] = createSignal<MicrophoneMenuActions>();
  onSettled(() => {
    const { onOpen, onClose } = props.picker;
    onOpen(false);
    return onClose;
  });
  const back = renderBackRow(t("chat.composer.microphoneOptions"));
  const items = () => [back, ...(actions()?.items() ?? [])];
  return (
    <MicrophoneMenu
      picker={props.picker}
      onReady={setActions}
      renderItems={() => (
        <ChatComposerPlusMenuFrame
          {...props}
          items={items}
          select={(item, event) => {
            if (item.id === "back") {
              event.preventDefault();
              props.back();
            } else {
              actions()?.select(item.id);
            }
          }}
        />
      )}
    />
  );
}

function rootRenderInputs(menu: ChatComposerPlusMenuContentProps) {
  const inputs: unknown[] = [i18nRevision()];
  for (const action of menu.pluginActions ?? []) {
    inputs.push(action.pluginId, action.pluginName);
  }
  inputs.push(
    menu.showCapabilities,
    Boolean(menu.capabilityMenu),
    Boolean(menu.resourceCatalog),
    Boolean(menu.microphoneOptions),
  );
  for (const toggle of menu.rootToggles ?? []) {
    inputs.push(
      toggle.value,
      toggle.label,
      toggle.icon,
      toggle.checked,
      toggle.disabled,
      toggle.title,
    );
  }
  if (menu.showCapabilities) {
    inputs.push(
      menu.basePath,
      menu.mutationBlockedReason,
      menu.webSearchBaseEnabled,
      menu.toolOverrides?.webSearch,
      countSessionToolOverrides(menu.toolOverrides),
    );
  }
  return inputs;
}

function rootItems(
  menu: ChatComposerPlusMenuContentProps,
  plugins: readonly MenuItem[],
  attachments: MenuEntry[],
): MenuEntry[] {
  const entries: MenuEntry[] = [];
  const finish = (): MenuEntry[] => {
    if (plugins.length) {
      if (entries.length) {
        entries.push(menuDivider("plugin-actions-divider"));
      }
      entries.push(...plugins);
    }
    if (menu.resourceCatalog) {
      entries.push({
        id: "open-resources",
        label: t("mcpApp.resources"),
        icon: <Icon name="link" />,
        details: menuChevron(),
        class: "agent-chat__capability-menu-item",
        closeOnSelect: false,
      });
    }
    if (menu.microphoneOptions) {
      entries.push({
        id: "open-microphone",
        label: t("chat.composer.microphoneOptions"),
        icon: <Icon name="mic" />,
        details: menuChevron(),
        class: "agent-chat__capability-menu-item",
        closeOnSelect: false,
      });
    }
    if (!entries.length) {
      return attachments;
    }
    if (attachments.length) {
      entries.push(menuDivider("attachment-divider"));
    }
    return [
      { kind: "group", id: "root-list", class: "chat-plugin-menu-scroll", items: entries },
      ...attachments,
    ];
  };
  if (menu.showCapabilities || menu.rootToggles?.length) {
    entries.push(...(menu.rootToggles ?? []).map(renderCapabilityToggleRow));
  }
  if (!menu.showCapabilities) {
    if (menu.capabilityMenu && !attachments.length && !entries.length && !plugins.length) {
      entries.push({ id: "plus-menu-loading", label: t("common.loading"), disabled: true });
    }
    return finish();
  }
  for (const view of ["skills", "connectors"] as const) {
    entries.push({
      id: `open-${view}`,
      label: t(`chat.composer.menu.${view}`),
      class: "agent-chat__capability-menu-item",
      icon: <Icon name={view === "skills" ? "book" : "plug"} />,
      details: menuChevron(),
      closeOnSelect: false,
    });
  }
  const staleWebSearchEnable = !menu.webSearchBaseEnabled && menu.toolOverrides?.webSearch === true;
  entries.push(
    renderCapabilityToggleRow({
      value: "toggle-web-search",
      label: t("chat.composer.menu.webSearch"),
      checked: resolveWebSearchToolOverrideState(
        menu.webSearchBaseEnabled,
        menu.toolOverrides?.webSearch,
      ),
      disabled:
        menu.mutationBlockedReason !== null ||
        (!menu.webSearchBaseEnabled && !staleWebSearchEnable),
      title:
        menu.mutationBlockedReason ??
        (staleWebSearchEnable
          ? t("chat.composer.menu.webSearchClearStaleEnable")
          : !menu.webSearchBaseEnabled
            ? t("chat.composer.menu.webSearchGloballyDisabled")
            : ""),
      icon: "globe",
    }),
  );
  if (menu.mutationBlockedReason === t("chat.composer.menu.offlineBlocked")) {
    entries.push(renderCapabilityMenuState("capability-blocked", menu.mutationBlockedReason));
  }
  if (countSessionToolOverrides(menu.toolOverrides) > 0) {
    entries.push(menuDivider("overrides-divider"), {
      id: "open-session-tools",
      label: t("chat.composer.menu.sessionTools"),
      class: "agent-chat__capability-menu-item",
      icon: <Icon name="slidersHorizontal" />,
      details: menuChevron(),
      closeOnSelect: false,
    });
  }
  return finish();
}

export function ChatComposerPlusMenuBody(props: ChatComposerPlusMenuResolvedProps) {
  const [searching, setSearching] = createSignal(false);
  const [query, setQuery] = createSignal("");
  const [searchHeight, setSearchHeight] = createSignal<number>();
  const [expanded, setExpanded] = createSignal<string | null>(null);
  const closeSearch = () => {
    if (!searching()) {
      return false;
    }
    setSearching(false);
    setQuery("");
    setSearchHeight(undefined);
    onSettled(() => {
      if (props.open) {
        props.readMenu().itemElement("back")?.focus({ preventScroll: true });
      }
    });
    return true;
  };
  const changeView = (view: ChatComposerPlusMenuView) => {
    const menu = props.readMenu();
    const { overlay } = menu;
    const { surface } = overlay;
    const focused = surface.ownerDocument.activeElement;
    closeSearch();
    props.menu.onViewChange(view);
    onSettled(() => {
      const active = surface.ownerDocument.activeElement;
      if (
        overlay.open &&
        props.open &&
        (active === focused || (active === surface.ownerDocument.body && !focused?.isConnected))
      ) {
        menu.focusFirst();
      }
    });
  };
  const select = ({ id: value }: MenuItem, event: CustomEvent<MenuItem>) => {
    const menu = props.menu;
    if (handleComposerAttachmentSelection(value, event, props.readMenu(), menu)) {
      return;
    }
    if (value.startsWith("plugin:")) {
      event.preventDefault();
      changeView(`plugin:${value.slice("plugin:".length)}`);
      return;
    }
    if (value === "back") {
      event.preventDefault();
      changeView("root");
      return;
    }
    const action = menu.pluginActions?.find((entry) => `action:${entry.key}` === value);
    if (action && !action.disabled) {
      action.run();
      return;
    }
    const rootToggle = menu.rootToggles?.find((toggle) => toggle.value === value);
    if (rootToggle) {
      event.preventDefault();
      if (!rootToggle.disabled) {
        rootToggle.onChange(!rootToggle.checked);
      }
      return;
    }
    if (value === "open-microphone") {
      event.preventDefault();
      changeView("microphone");
      return;
    }
    if (value === "open-resources") {
      event.preventDefault();
      resources()?.reopen();
      changeView("resources");
      return;
    }
    if (value === "open-skills" || value === "open-connectors") {
      event.preventDefault();
      changeView(value === "open-skills" ? "skills" : "connectors");
      return;
    }
    if (value === "toggle-web-search") {
      event.preventDefault();
      if (
        menu.mutationBlockedReason ||
        (!menu.webSearchBaseEnabled && menu.toolOverrides?.webSearch !== true)
      ) {
        return;
      }
      menu.onPatchToolOverrides(
        nextWebSearchToolOverrides(
          menu.toolOverrides,
          menu.webSearchBaseEnabled &&
            !resolveWebSearchToolOverrideState(
              menu.webSearchBaseEnabled,
              menu.toolOverrides?.webSearch,
            ),
          menu.webSearchBaseEnabled,
        ),
      );
      return;
    }
    if (value === "open-session-tools") {
      event.preventDefault();
      changeView("session-tools");
    }
  };
  const rootInputs = createMemo(
    () => ({ menu: props.menu, values: rootRenderInputs(props.menu) }),
    {
      lazy: true,
      equals: (previous, next) =>
        previous.values.length === next.values.length &&
        previous.values.every((value, index) => Object.is(value, next.values[index])),
    },
  );
  const audioEnabled = createAudioRecordingEnabled(() => props.menu.attachments);
  const audioDisabled = createMemo(() => props.menu.inputHandle.audioDisabled());
  const attachmentMode = createMemo(() => {
    const { attachments } = props.menu;
    return !uploadsEnabled(attachments.uploadConfig)
      ? "off"
      : attachments.imagesOnly
        ? "images"
        : "all";
  });
  const plugins = mapArray(
    () =>
      Array.from(
        new Map(
          rootInputs().menu.pluginActions?.map((action) => [action.pluginId, action.pluginName]),
        ),
      ),
    (plugin): MenuItem => ({
      id: `plugin:${plugin()[0]}`,
      get label() {
        return plugin()[1];
      },
      icon: <PluginArtwork pluginId={plugin()[0]} fallback={<Icon name="plug" />} />,
      details: menuChevron(),
      class: "agent-chat__capability-menu-item",
      closeOnSelect: false,
    }),
    { keyed: ([id]) => id },
  );
  const root = () =>
    rootItems(
      rootInputs().menu,
      plugins(),
      composerAttachmentMenuItems(attachmentMode(), audioEnabled(), audioDisabled()),
    );
  const items = createMemo(
    (): MenuEntry[] => {
      if (!props.view.startsWith("plugin:")) {
        return root();
      }
      const actions = props.menu.pluginActions?.filter(
        (entry) => entry.pluginId === props.view.slice("plugin:".length),
      );
      if (!actions?.length) {
        return root();
      }
      return [
        renderBackRow(actions[0]!.pluginName),
        menuDivider("plugin-header-divider"),
        {
          kind: "group",
          id: "plugin-options",
          class: "chat-plugin-menu-scroll",
          items: actions.map((action) => ({
            id: `action:${action.key}`,
            label: action.running ? `${t("common.cancel")}: ${action.label}` : action.label,
            disabled: action.disabled,
            icon: <Icon name={action.running ? "square" : action.icon} />,
            class: "agent-chat__capability-menu-item",
          })),
        },
      ];
    },
    { lazy: true },
  );
  onSettled(() => {
    if (props.readMenu().overlay.open) {
      props.menu.onLoadSkills();
    }
  });
  const visitedResources = createMemo((visited = false) => visited || props.view === "resources");
  const resources = createMemo(() =>
    visitedResources() ? createComposerResourceMenu(props, changeView) : undefined,
  );
  return (
    <Show
      when={props.view === "root" || props.view.startsWith("plugin:") || props.view === "resources"}
      fallback={
        <Show
          when={props.view === "microphone" && props.open && props.menu.microphoneOptions}
          fallback={
            <Subview
              {...props}
              searching={searching()}
              query={query()}
              searchHeight={searchHeight()}
              expanded={expanded()}
              onSearchingChange={setSearching}
              onQueryChange={setQuery}
              onSearchHeightChange={setSearchHeight}
              onExpandedChange={setExpanded}
              closeSearch={closeSearch}
              changeView={changeView}
            />
          }
        >
          {(picker) => (
            <MobileMicrophoneOptions {...props} picker={picker()} back={() => changeView("root")} />
          )}
        </Show>
      }
    >
      <ChatComposerPlusMenuFrame
        {...props}
        items={() => (props.view === "resources" ? resources()!.items() : items())}
        select={(item, event) => {
          if (props.view === "resources") {
            resources()?.select(item, event);
          } else {
            select(item, event);
          }
        }}
      />
    </Show>
  );
}
