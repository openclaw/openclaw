import type { JSX } from "@solidjs/web";
import MarkdownIt, { type Token } from "markdown-it";
import { createMemo, createSignal, Match, Show, Switch } from "solid-js";
import type { AgentIdentityResult, GatewayAgentRow } from "../api/types.ts";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../lib/avatar.ts";
import { formatRelativeTimestamp } from "../lib/format.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../lib/reactive/layout-measurement.ts";
import { matchQuery } from "../lib/text-match.ts";
import { PluginArtTile } from "../pages/plugins/presentation.tsx";
import type { CommandPaletteItem } from "./command-palette-catalog-search.ts";
import { findSnippetMatchRange } from "./command-palette-session-search.ts";
import { Icon } from "./solid/icon.tsx";
import { AgentIdentityAvatar } from "./solid/identity-avatar.tsx";
import { renderSessionOwnerAvatar } from "./solid/session-presentation.tsx";
import { ThemeBrandingIcon } from "./theme-brand-icon.tsx";

function highlightMatch(text: string, query: string) {
  const match = matchQuery(text, query);
  const index = match?.index ?? -1;
  return !match ? (
    text
  ) : (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + match[0].length)}</mark>
      {text.slice(index + match[0].length)}
    </>
  );
}

const snippetParser = new MarkdownIt({ html: false, linkify: false });
snippetParser.normalizeLink = (url) => url;
snippetParser.normalizeLinkText = (url) => url;

function renderSnippet(text: string, query: string) {
  function destinationSuffix(destination: string, labelMatched: boolean): string {
    return destination && matchQuery(destination, query) && !labelMatched
      ? ` (${destination})`
      : "";
  }

  function renderTokens(tokens: IterableIterator<Token>): {
    parts: JSX.Element[];
    matched: boolean;
  } {
    const parts: JSX.Element[] = [];
    let matched = false;
    for (const token of tokens) {
      if (token.nesting === -1) {
        break;
      }
      if (token.nesting === 1 || token.type === "image") {
        const content = renderTokens(
          token.type === "image" ? (token.children ?? []).values() : tokens,
        );
        matched ||= content.matched;
        switch (token.type) {
          case "strong_open":
            parts.push(<strong>{content.parts}</strong>);
            break;
          case "em_open":
            parts.push(<em>{content.parts}</em>);
            break;
          case "s_open":
            parts.push(<s>{content.parts}</s>);
            break;
          case "image":
          case "link_open": {
            const destination = String(
              token.attrGet(token.type === "image" ? "src" : "href") ?? "",
            );
            const suffix = destinationSuffix(destination, content.matched);
            parts.push(...content.parts, highlightMatch(suffix, query));
            matched ||= suffix.length > 0;
            break;
          }
          default:
            parts.push(...content.parts);
        }
      } else if (token.type === "code_inline") {
        parts.push(<code>{highlightMatch(token.content, query)}</code>);
        matched ||= matchQuery(token.content, query) !== null;
      } else if (token.type === "softbreak" || token.type === "hardbreak") {
        parts.push(" ");
      } else {
        parts.push(highlightMatch(token.content, query));
        matched ||= matchQuery(token.content, query) !== null;
      }
    }
    return { parts, matched };
  }
  return renderTokens((snippetParser.parseInline(text, {})[0]?.children ?? []).values()).parts;
}

function isSnippetMatchVisible(element: HTMLElement, query: string, recovered?: boolean) {
  const match = findSnippetMatchRange(element.textContent ?? "", query, recovered);
  if (!match) {
    return true;
  }
  const range = document.createRange();
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node.nodeValue?.length ?? 0);
    if (match.start >= offset && match.start < next) {
      range.setStart(node, match.start - offset);
    }
    if (match.end > offset && match.end <= next) {
      range.setEnd(node, match.end - offset);
    }
    offset = next;
  }
  const box = element.getBoundingClientRect();
  const clipped = element.scrollHeight > element.clientHeight;
  const ellipsisWidth = Number.parseFloat(getComputedStyle(element).fontSize);
  return [...range.getClientRects()].every(
    (rect) =>
      rect.bottom <= box.bottom + 1 &&
      (!clipped ||
        rect.bottom <= box.bottom - rect.height ||
        rect.right <= box.right - ellipsisWidth),
  );
}

export function CommandPaletteResult(props: {
  item: CommandPaletteItem;
  query: string;
  agent?: GatewayAgentRow;
  identity?: AgentIdentityResult | null;
  pluginIconUrls?: Readonly<Record<string, string>>;
  onPluginIconError?: (pluginId: string) => void;
  registerPluginIcon?: (readId: () => string) => () => void;
}) {
  const session = () => props.item.session;
  const archived = () => props.item.category === "archived" || session()?.archived;
  const owner = () => session()?.owner?.actor;
  const agentName = () =>
    props.agent ? normalizeAgentLabel(props.agent, props.identity) : undefined;
  let descriptionElement: HTMLSpanElement | undefined;
  const snippetKey = () => JSON.stringify([props.item.description, props.query]);
  const [croppedAt, setCroppedAt] = createSignal<{ key: string; width: number }>();
  const cropped = () => croppedAt()?.key === snippetKey();
  createLayoutMeasurement(
    () => [snippetKey(), props.item.matchDescription, cropped()],
    () => {
      const width = descriptionElement?.clientWidth;
      if (!descriptionElement || !width || !props.item.matchDescription) {
        return;
      }
      if (cropped()) {
        if (croppedAt()?.width !== width) {
          setCroppedAt(undefined);
        }
      } else if (
        !isSnippetMatchVisible(descriptionElement, props.query, props.item.matchRecovered)
      ) {
        setCroppedAt({ key: snippetKey(), width });
      }
    },
    {
      targets: () => (descriptionElement ? [descriptionElement] : []),
      fonts: true,
      changeTiming: "sync",
    },
  );
  const description = createMemo(() => {
    const text = (cropped() && props.item.matchDescription) || props.item.description;
    return text
      ? session()
        ? renderSnippet(text, props.query)
        : highlightMatch(text, props.query)
      : undefined;
  });
  return (
    <>
      <Switch
        fallback={
          <span class="nav-item__icon" aria-hidden="true">
            <Show
              when={props.item.id === "panel-custodian"}
              fallback={<Icon name={props.item.icon} />}
            >
              <span class="lit-content" style={{ display: "contents" }}>
                <ThemeBrandingIcon />
              </span>
            </Show>
          </span>
        }
      >
        <Match when={props.agent}>
          {(agent) => (
            <span
              class={["cmd-palette__avatar", { "cmd-palette__avatar--archived": archived() }]}
              aria-hidden="true"
            >
              <AgentIdentityAvatar
                agent={{
                  id: agent().id,
                  avatar: resolveAgentAvatarUrl(agent(), props.identity),
                  textAvatar: resolveAgentTextAvatar(agent(), props.identity),
                }}
              />
              <Show when={owner()?.id}>
                <span class="cmd-palette__owner">
                  {renderSessionOwnerAvatar({ ...owner()!, id: owner()!.id! })}
                </span>
              </Show>
            </span>
          )}
        </Match>
        <Match when={props.item.pluginId} keyed>
          {(pluginId) => (
            <PluginArtTile
              registerIcon={props.registerPluginIcon}
              slug={pluginId}
              name={props.item.label}
              iconUrl={props.pluginIconUrls?.[pluginId]}
              onIconError={() => props.onPluginIconError?.(pluginId)}
              class="cmd-palette__plugin-icon"
            />
          )}
        </Match>
      </Switch>
      <span class="cmd-palette__item-copy">
        <span class="cmd-palette__item-heading">
          <span
            class={["cmd-palette__item-title", { "cmd-palette__item-title--archived": archived() }]}
          >
            {highlightMatch(props.item.label, props.query)}
          </span>
          <Show when={session()?.updatedAt}>
            {(updatedAt) => (
              <span class="cmd-palette__item-time">
                {formatRelativeTimestamp(updatedAt(), { fallback: "" })}
              </span>
            )}
          </Show>
        </span>{" "}
        <Show when={session()}>
          <span class="cmd-palette__item-meta">
            {agentName()}
            <Show when={archived() && props.item.messageHit}> · {t("palette.archived")}</Show>
            <Show when={owner()?.id}>
              <span aria-hidden="true"> · </span>
              {t("sessionsView.ownedBy", { name: owner()!.label || owner()!.id! })}
            </Show>
          </span>
        </Show>{" "}
        <Show when={props.item.description}>
          <span ref={(element) => (descriptionElement = element)} class="cmd-palette__item-desc">
            {description()}
          </span>
        </Show>
      </span>
    </>
  );
}
