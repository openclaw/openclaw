import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, createSignal, onSettled } from "solid-js";
import type { McpAppMentionResult } from "../../../../../src/shared/mcp-app-extensions.js";
import { gatewayPresentationScope } from "../../../app/gateway-presentation-scope.ts";
import {
  MCP_APP_RESOURCE_MENTION_EVENT,
  type McpAppResourceMentionDetail,
} from "../../../components/mcp-app-resource-mention.ts";
import { HeaderSearch } from "../../../components/solid/header-search.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import type { MenuEntry, MenuItem } from "../../../components/solid/menu.tsx";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { createTimeout } from "../../../lib/reactive/timers.ts";
import type { ChatComposerPlusMenuView } from "../composer-capability-types.ts";
import {
  menuChevron,
  menuSection,
  renderBackRow,
  renderCapabilityMenuState,
} from "./chat-composer-menu-rows.tsx";
import type { ChatComposerPlusMenuResolvedProps } from "./chat-composer-plus-menu.types.ts";

type SearchAnswer = McpAppMentionResult & {
  error?: "mcpApp.errors.unsupportedResources" | "mcpApp.resourceSearchFailed";
};

export function createComposerResourceMenu(
  props: ChatComposerPlusMenuResolvedProps,
  changeView: (view: ChatComposerPlusMenuView) => void,
) {
  const app = useApplication();
  const gateway = projectGateway(app.gateway);
  const open = () => props.open && props.view === "resources";
  const catalog = () => props.menu.resourceCatalog;
  const servers = createMemo(
    () =>
      catalog()
        ?.snapshot()
        .servers.filter((server) => server.mentionTool) ?? [],
  );
  const [serverName, setServerName] = createSignal<string>((previous = "") =>
    servers().some((server) => server.serverName === previous)
      ? previous
      : (servers()[0]?.serverName ?? ""),
  );
  const [choosingApp, setChoosingApp] = createSignal(() => {
    open();
    return false;
  });
  const [query, setQuery] = createSignal("");
  const [revision, setRevision] = createSignal(0);
  // Retire clickable results on the input event, before Solid commits the next menu.
  let edit = 0;
  const debounce = createTimeout(() => setRevision(edit), 150);
  const scope = createMemo(() => {
    gateway.read();
    const target = catalog()?.target();
    return JSON.stringify([
      gatewayPresentationScope(app.gateway).key,
      target?.sessionKey,
      target?.agentId,
    ]);
  });
  type Search = {
    id: number;
    scope: string;
    server: string;
    revision: number;
    promise: Promise<SearchAnswer>;
  };
  let nextId = 0;
  const request = createMemo<Search | undefined>((previous) => {
    const currentScope = scope();
    const server = serverName();
    const version = revision();
    const text = query();
    const target = catalog()?.target();
    const client = gateway.read().snapshot.client;
    if (!client || !target || !server || version !== edit || !catalog()?.available()) {
      return undefined;
    }
    if (
      previous?.scope === currentScope &&
      previous.server === server &&
      previous.revision === version
    ) {
      return previous;
    }
    if (!open()) {
      return undefined;
    }
    const id = ++nextId;
    const promise = client
      .request<McpAppMentionResult>("mcp.app.mention", {
        ...target,
        serverName: server,
        query: text,
      })
      .then(
        (answer) => answer,
        (error: unknown): SearchAnswer => ({
          resources: [],
          error:
            asOptionalRecord(asOptionalRecord(error)?.details)?.code ===
            "MCP_APP_UNSUPPORTED_MENTION_RESULT"
              ? "mcpApp.errors.unsupportedResources"
              : "mcpApp.resourceSearchFailed",
        }),
      );
    return { id, scope: currentScope, server, revision: version, promise };
  });
  // Each request starts with its own loading value so a slow app cannot hold
  // the menu open, delay typing, or retain the previous app’s result rows.
  const readAnswer = createMemo(() => {
    const search = request();
    if (search) {
      const answer = createMemo<SearchAnswer | null>(() => search.promise, { loadingValue: null });
      return answer;
    }
    return undefined;
  });
  const current = () => {
    const search = request();
    const answer = readAnswer()?.();
    return search && search.revision === edit && answer ? { search, answer } : undefined;
  };
  const [attachmentError, setAttachmentError] = createSignal(() => {
    request();
    return false;
  });
  let input: HTMLInputElement | undefined;
  const searchField: MenuEntry = {
    kind: "content",
    id: "resource-search",
    content: (
      <HeaderSearch
        autofocus="menu"
        label={t("mcpApp.resourceSearch")}
        placeholder={t("mcpApp.resourceQuery")}
        query={query()}
        inputProps={{ "data-search": "" }}
        controlRef={() => props.controls.ref()}
        inputRef={(element) => {
          input = element;
        }}
        onQueryChange={(text) => {
          edit++;
          setQuery(text);
          debounce.schedule();
        }}
      />
    ),
  };
  function focusSearch() {
    onSettled(() => input?.focus({ preventScroll: true }));
  }
  const items = createMemo((): MenuEntry[] => {
    const source = servers().find((server) => server.serverName === serverName());
    if (choosingApp() && servers().length > 1) {
      return [
        renderBackRow(t("mcpApp.chooseApp")),
        ...servers().map((server): MenuItem => ({
          id: `app:${server.serverName}`,
          label: server.label,
          icon: <Icon name="plug" />,
          class: "agent-chat__capability-menu-item",
          details: server === source ? <Icon name="check" /> : undefined,
          closeOnSelect: false,
        })),
      ];
    }
    const result = current();
    const rows: MenuEntry[] = [
      renderBackRow(t("mcpApp.resources")),
      searchField,
      ...(source
        ? [
            servers().length === 1
              ? menuSection("resource-source", source.label)
              : {
                  id: "choose-app",
                  label: source.label,
                  icon: <Icon name="plug" />,
                  details: menuChevron(),
                  class: "agent-chat__capability-menu-item",
                  closeOnSelect: false,
                },
          ]
        : []),
    ];
    if (!result) {
      rows.push(renderCapabilityMenuState("loading", t("common.loading"), "status"));
    } else if (result.answer.error) {
      rows.push(renderCapabilityMenuState("error", t(result.answer.error), "alert"), {
        id: "retry",
        label: t("common.retry"),
        icon: <Icon name="refresh" />,
        closeOnSelect: false,
      });
    } else if (!result.answer.resources.length) {
      rows.push(renderCapabilityMenuState("empty", t("mcpApp.noResources"), "status"));
    } else {
      rows.push({
        kind: "group",
        id: "resource-results",
        class: "chat-plugin-menu-scroll",
        items: result.answer.resources.map((resource, index) => ({
          id: `resource:${result.search.id}:${index}`,
          label: resource.title || resource.name,
          icon: <Icon name="fileText" />,
          class: "agent-chat__capability-menu-item",
          content: resource.description ? (
            <span class="agent-chat__capability-menu-label">
              <span>{resource.title || resource.name}</span>
              <span class="agent-chat__capability-menu-note">{resource.description}</span>
            </span>
          ) : undefined,
        })),
      });
    }
    if (attachmentError()) {
      rows.push(
        renderCapabilityMenuState("attachment-error", t("mcpApp.attachmentFailed"), "alert"),
      );
    }
    return rows;
  });
  function select(item: MenuItem, event: CustomEvent<MenuItem>) {
    if (item.id === "back") {
      if (choosingApp()) {
        setChoosingApp(false);
        focusSearch();
      } else {
        changeView("root");
      }
    } else if (item.id === "choose-app") {
      setChoosingApp(true);
      onSettled(() => props.readMenu().itemElement(`app:${serverName()}`)?.focus());
    } else if (item.id.startsWith("app:")) {
      setServerName(item.id.slice(4));
      setChoosingApp(false);
      debounce.cancel();
      setRevision(++edit);
      focusSearch();
    } else if (item.id === "retry") {
      setRevision(++edit);
      focusSearch();
    } else {
      const result = current();
      const target = catalog()?.target();
      const prefix = `resource:${result?.search.id}:`;
      const resource =
        item.id.startsWith(prefix) &&
        result?.answer.resources[Number(item.id.slice(prefix.length))];
      const trigger = props.readMenu().overlay.trigger;
      if (
        !resource ||
        !result ||
        !target?.agentId ||
        !trigger?.isConnected ||
        !open() ||
        !catalog()?.available()
      ) {
        event.preventDefault();
        return;
      }
      if (
        trigger.dispatchEvent(
          new CustomEvent<McpAppResourceMentionDetail>(MCP_APP_RESOURCE_MENTION_EVENT, {
            bubbles: true,
            composed: true,
            cancelable: true,
            detail: {
              sessionKey: target.sessionKey,
              agentId: target.agentId,
              serverName: result.search.server,
              resource,
            },
          }),
        )
      ) {
        event.preventDefault();
        setAttachmentError(true);
      }
    }
  }
  return { items, select };
}
