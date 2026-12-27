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
import { cropExcerpt, findExcerptMatches, missingClauses } from "./command-palette-excerpt.ts";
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

function closeCutLinks(text: string) {
  return text
    .replace(/^(… ?)(?=[^[\]`]*\]\()/u, "$1[")
    .replace(/\]\(((?:[^()\s]|\([^()\s]*\))*(?:\([^()\s]*)?)(?: …)?$/u, "](<$1>)");
}

function renderSnippet(
  text: string,
  query: string,
  showsAddress: (address: string, labelMatched: boolean, start: number, end: number) => boolean = (
    address,
    labelMatched,
  ) => !labelMatched && matchQuery(address, query) !== null,
) {
  let plain = "";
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
        const start = plain.length;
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
            const suffix =
              destination && showsAddress(destination, content.matched, start, plain.length)
                ? ` (${destination})`
                : "";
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
    return { parts, matched };
  }
  const { parts } = renderTokens((snippetParser.parseInline(text, {})[0]?.children ?? []).values());
  return { parts, plain };
}

type AddressPlacement = "beside" | "after";

function renderWithAddresses(text: string, query: string, recovered?: boolean) {
  const addresses: { start: number; end: number; suffix: string }[] = [];
  const labels = renderSnippet(text, query, (address, _labelMatched, start, end) => {
    addresses.push({ start, end, suffix: ` (${address})` });
    return false;
  });
  const afterText = (shown: ReadonlyMap<number, AddressPlacement>) =>
    addresses
      .filter((_, address) => shown.get(address) === "after")
      .map(({ start, end, suffix }) => ` … ${labels.plain.slice(start, end)}`.trimEnd() + suffix)
      .join("");
  const missingWith = (shown: ReadonlyMap<number, AddressPlacement>) => {
    let plain = "";
    let previous = 0;
    for (const [address, { end, suffix }] of addresses.entries()) {
      plain += labels.plain.slice(previous, end) + (shown.get(address) === "beside" ? suffix : "");
      previous = end;
    }
    return missingClauses(
      plain + labels.plain.slice(previous) + afterText(shown),
      query,
      recovered,
    );
  };
  let shown: ReadonlyMap<number, AddressPlacement> = new Map();
  let missing = missingWith(shown);
  if (!missing.length) {
    return labels;
  }
  const explained = (left: number[]) => left.every((clause) => missing.includes(clause));
  const options = (["beside", "after"] as const).flatMap((placement) =>
    addresses.map((_, address) => ({
      address,
      placement,
      missing: missingWith(new Map([[address, placement]])),
    })),
  );
  const gain = (option: { missing: number[] }) =>
    missing.filter((clause) => !option.missing.includes(clause)).length;
  for (let found = true; found;) {
    found = false;
    const useful = options
      .filter((option) => !shown.has(option.address) && (shown.size || gain(option)))
      .toSorted((left, right) => gain(right) - gain(left));
    for (const { address, placement } of useful) {
      const next = new Map(shown).set(address, placement);
      const left = missingWith(next);
      if (left.length < missing.length && explained(left)) {
        shown = next;
        missing = left;
        found = true;
        break;
      }
    }
  }
  for (const address of shown.keys()) {
    const rest = new Map(shown);
    rest.delete(address);
    if (explained(missingWith(rest))) {
      shown = rest;
    }
  }
  if (!shown.size) {
    return labels;
  }
  let index = 0;
  const beside = renderSnippet(text, query, () => shown.get(index++) === "beside");
  const after = afterText(shown);
  return {
    parts: [...beside.parts, highlightMatch(after, query)],
    plain: beside.plain + after,
  };
}

function renderMessage(snippet: string, query: string, recovered?: boolean) {
  const text = closeCutLinks(snippet);
  const rendered = renderWithAddresses(text, query, recovered);
  const missing = missingClauses(rendered.plain, query, recovered).length;
  const withoutCodeEnd = text.replace(/^(… ?[^`]*[^\s`([{|])`(?!`)/u, "$1");
  if (!missing || withoutCodeEnd === text) {
    return rendered;
  }
  const repaired = renderWithAddresses(withoutCodeEnd, query, recovered);
  return missingClauses(repaired.plain, query, recovered).length < missing ? repaired : rendered;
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
  const { direction, fontSize, lineHeight } = getComputedStyle(element);
  const lastLine = box.bottom - Number.parseFloat(lineHeight);
  const ellipsis = Number.parseFloat(fontSize);
  const clipped = element.scrollHeight > element.clientHeight;
  return found.matches.some(({ start, end }) => {
    const range = document.createRange();
    range.setStart(...point(start, false));
    range.setEnd(...point(end, true));
    return [...range.getClientRects()].every(
      ({ top, bottom, left, right }) =>
        bottom <= box.bottom + 1 &&
        (!clipped ||
          (top + bottom) / 2 < lastLine ||
          (direction === "rtl" ? left >= box.left + ellipsis : right <= box.right - ellipsis)),
    );
  });
}

type ResultExcerpt = { content: JSX.Element; missing: number };

function FittingExcerpt(props: {
  excerpts: readonly ResultExcerpt[];
  query: string;
  recovered?: boolean;
}) {
  let element: HTMLElement | undefined;
  const [hidesMatch, setHidesMatch] = createSignal(false);
  const next = () => (hidesMatch() ? props.excerpts.slice(1) : []);
  createLayoutMeasurement(
    () => props.excerpts,
    () => {
      const [excerpt, ...rest] = props.excerpts;
      const hides = Boolean(
        rest.length &&
        element?.clientWidth &&
        !showsMatch(element, props.query, props.recovered, excerpt!.missing),
      );
      return () => setHidesMatch(hides);
    },
    {
      targets: () => (element && props.excerpts.length > 1 ? [element] : []),
      fonts: true,
      changeTiming: "sync",
    },
  );
  return (
    <>
      <span
        ref={(node) => (element = node)}
        class={[
          "cmd-palette__item-desc",
          { "cmd-palette__item-desc--measured": next().length > 0 },
        ]}
      >
        {props.excerpts[0]!.content}
      </span>
      <Show when={next().length > 0}>
        <FittingExcerpt excerpts={next()} query={props.query} recovered={props.recovered} />
      </Show>
    </>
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
  const excerpts = createMemo((): ResultExcerpt[] => {
    const { messageHit: hit, messageRecovered: recovered } = props.item;
    if (!hit) {
      return [{ content: description(), missing: 0 }];
    }
    const text = renderMessage(
      hit.snippet.replace(/\s+/gu, " ").trim(),
      props.query,
      recovered,
    ).plain;
    const crop = cropExcerpt(text, props.query, recovered);
    const tight = cropExcerpt(text, props.query, recovered, 0);
    return [
      { content: description(), missing: crop?.missing ?? 0 },
      ...[crop, tight?.text === crop?.text ? null : tight].flatMap((shorter) =>
        shorter
          ? [{ content: highlightMatch(shorter.text, props.query), missing: shorter.missing }]
          : [],
      ),
    ];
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
          <FittingExcerpt
            excerpts={excerpts()}
            query={props.query}
            recovered={props.item.messageRecovered}
          />
        </Show>
      </span>
    </>
  );
}
