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
import { cropExcerpt, findExcerptMatches } from "./command-palette-excerpt.ts";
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

function closeCutLink(text: string) {
  return text.replace(/\]\(((?:[^()\s]|\([^()\s]*\))*(?:\([^()\s]*)?)(?: …)?$/u, "](<$1>)");
}

function renderSnippet(
  text: string,
  query: string,
  showsAddress = (address: string, labelMatched: boolean) =>
    !labelMatched && matchQuery(address, query) !== null,
) {
  function renderTokens(tokens: IterableIterator<Token>): {
    parts: JSX.Element[];
    plain: string;
    matched: boolean;
  } {
    const parts: JSX.Element[] = [];
    let plain = "";
    let matched = false;
    for (const token of tokens) {
      if (token.nesting === -1) {
        break;
      }
      if (token.nesting === 1 || token.type === "image") {
        const content = renderTokens(
          token.type === "image" ? (token.children ?? []).values() : tokens,
        );
        plain += content.plain;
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
            const suffix =
              destination && showsAddress(destination, content.matched) ? ` (${destination})` : "";
            parts.push(...content.parts, highlightMatch(suffix, query));
            plain += suffix;
            matched ||= suffix.length > 0;
            break;
          }
          default:
            parts.push(...content.parts);
        }
      } else if (token.type === "code_inline") {
        parts.push(<code>{highlightMatch(token.content, query)}</code>);
        plain += token.content;
        matched ||= matchQuery(token.content, query) !== null;
      } else if (token.type === "softbreak" || token.type === "hardbreak") {
        parts.push(" ");
        plain += " ";
      } else {
        parts.push(highlightMatch(token.content, query));
        plain += token.content;
        matched ||= matchQuery(token.content, query) !== null;
      }
    }
    return { parts, plain, matched };
  }
  return renderTokens((snippetParser.parseInline(text, {})[0]?.children ?? []).values());
}

function renderMessage(text: string, query: string, recovered?: boolean) {
  let addresses = 0;
  const render = (shows: (address: number) => boolean) => {
    addresses = 0;
    return renderSnippet(text, query, () => shows(addresses++));
  };
  const countMissing = ({ plain }: { plain: string }) =>
    findExcerptMatches(plain, query, recovered).missing;
  const labels = render(() => false);
  const missing = countMissing(labels);
  if (!addresses || !missing) {
    return labels;
  }
  let shown = render(() => true);
  let fewest = countMissing(shown);
  const hidden = new Set<number>();
  for (let address = addresses - 1; address >= 0; address--) {
    const without = render((index) => index !== address && !hidden.has(index));
    const left = countMissing(without);
    if (left <= fewest) {
      fewest = left;
      hidden.add(address);
      shown = without;
    }
  }
  return fewest < missing ? shown : labels;
}

function showsMatch(element: HTMLElement, query: string, recovered = false, missing = 0) {
  const found = findExcerptMatches(element.textContent ?? "", query, recovered);
  if (found.missing > missing) {
    return false;
  }
  const nodes: { node: Node; end: number }[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let length = 0;
  while (walker.nextNode()) {
    length += walker.currentNode.nodeValue?.length ?? 0;
    nodes.push({ node: walker.currentNode, end: length });
  }
  const point = (offset: number, atEnd: boolean) => {
    const { node, end } = nodes.find((entry) =>
      atEnd ? offset <= entry.end : offset < entry.end,
    )!;
    return [node, offset - end + node.nodeValue!.length] as const;
  };
  const box = element.getBoundingClientRect();
  const { fontSize, lineHeight } = getComputedStyle(element);
  const lastLine = box.bottom - Number.parseFloat(lineHeight);
  const clipped = element.scrollHeight > element.clientHeight;
  return found.matches.some(({ start, end }) => {
    const range = document.createRange();
    range.setStart(...point(start, false));
    range.setEnd(...point(end, true));
    return [...range.getClientRects()].every(
      ({ top, bottom, right }) =>
        bottom <= box.bottom + 1 &&
        (!clipped ||
          (top + bottom) / 2 < lastLine ||
          right <= box.right - Number.parseFloat(fontSize)),
    );
  });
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
  const description = createMemo(() =>
    props.item.description
      ? session()
        ? (props.item.messageHit
            ? renderMessage(props.item.description, props.query, props.item.messageRecovered)
            : renderSnippet(props.item.description, props.query)
          ).parts
        : highlightMatch(props.item.description, props.query)
      : undefined,
  );
  const excerpt = createMemo(() => {
    const hit = props.item.messageHit;
    return hit
      ? cropExcerpt(
          renderMessage(
            closeCutLink(hit.snippet.replace(/\s+/gu, " ").trim()),
            props.query,
            props.item.messageRecovered,
          ).plain,
          props.query,
          props.item.messageRecovered,
        )
      : null;
  });
  let openingElement: HTMLElement | undefined;
  const [openingHidesMatch, setOpeningHidesMatch] = createSignal(false);
  const cropped = () => (openingHidesMatch() ? excerpt() : null);
  createLayoutMeasurement(
    () => [description(), excerpt()],
    () => {
      const crop = excerpt();
      const hidesMatch = Boolean(
        crop &&
        openingElement?.clientWidth &&
        !showsMatch(openingElement, props.query, props.item.messageRecovered, crop.missing),
      );
      return () => setOpeningHidesMatch(hidesMatch);
    },
    {
      targets: () => (openingElement && excerpt() ? [openingElement] : []),
      fonts: true,
      changeTiming: "sync",
    },
  );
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
          <span
            ref={(element) => (openingElement = element)}
            class={[
              "cmd-palette__item-desc",
              { "cmd-palette__item-desc--measured": cropped() !== null },
            ]}
          >
            {description()}
          </span>
        </Show>
        <Show when={cropped()}>
          {(crop) => (
            <span class="cmd-palette__item-desc">{highlightMatch(crop().text, props.query)}</span>
          )}
        </Show>
      </span>
    </>
  );
}
