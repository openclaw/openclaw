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
import {
  cropExcerpt,
  type ExcerptSegment,
  findExcerptMatches,
  missingClauses,
  type TextRange,
} from "./command-palette-excerpt.ts";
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

const HIDDEN_WORD_BREAK = "\n";
const snippetParser = new MarkdownIt({ html: false, linkify: false });
snippetParser.normalizeLink = (url) => url;
snippetParser.normalizeLinkText = (url) => url;

function hasCutOpeningLink(tokens: readonly Token[]) {
  for (const token of tokens) {
    if (token.type === "code_inline") {
      continue;
    }
    if (token.type === "text") {
      if (token.content.includes("[")) {
        return false;
      }
      const close = token.content.indexOf("](");
      if (close >= 0) {
        return !token.content.slice(0, close).includes("]");
      }
    }
  }
  return false;
}

function closeCutLinks(text: string) {
  let result = text;
  if (result.endsWith("…")) {
    const tokens = snippetParser.parseInline(result, {})[0]?.children ?? [];
    const last = tokens.at(-1);
    if (last?.type === "text") {
      const suffix = /\]\((<[^>\n]*?|(?:[^()\s]|\([^()\s]*\))*(?:\([^()\s]*)?)(?: …)?$/u.exec(
        last.content,
      );
      if (suffix && result.endsWith(suffix[0])) {
        const destination = suffix[1]!;
        const closed = destination.startsWith("<") ? `](${destination}>)` : `](<${destination}>)`;
        result = result.slice(0, result.length - suffix[0].length) + closed;
      }
    }
  }
  if (result.startsWith("…")) {
    const tokens = snippetParser.parseInline(result, {})[0]?.children ?? [];
    if (
      tokens[0]?.type === "text" &&
      /^… ?/u.test(tokens[0].content) &&
      hasCutOpeningLink(tokens)
    ) {
      result = result.replace(/^(… ?)/u, "$1[");
    }
  }
  return result;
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
  const addPlain = (value: string) => {
    if (/[^\p{P}\s]$/u.test(plain) && /^[^\p{P}\s]/u.test(value)) {
      plain += HIDDEN_WORD_BREAK;
    }
    plain += value.replaceAll(HIDDEN_WORD_BREAK, " ");
  };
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
              destination &&
              token.info !== "auto" &&
              showsAddress(destination, content.matched, start, plain.length)
                ? ` (${destination})`
                : "";
            parts.push(...content.parts, highlightMatch(suffix, query));
            addPlain(suffix);
            matched ||= suffix.length > 0;
            break;
          }
          default:
            parts.push(...content.parts);
        }
      } else if (token.type === "code_inline") {
        parts.push(<code>{highlightMatch(token.content, query)}</code>);
        addPlain(token.content);
        matched ||= matchQuery(token.content, query) !== null;
      } else if (token.type === "softbreak" || token.type === "hardbreak") {
        parts.push(" ");
        addPlain(" ");
      } else {
        parts.push(highlightMatch(token.content, query));
        addPlain(token.content);
        matched ||= matchQuery(token.content, query) !== null;
      }
    }
    return { parts, matched };
  }
  const { parts } = renderTokens((snippetParser.parseInline(text, {})[0]?.children ?? []).values());
  return { parts, plain };
}

function cutWordAfter(opening: string, snippet: string) {
  const shown = opening.slice(0, -1);
  return opening !== snippet && /[^\p{P}\s`~]$/u.test(shown)
    ? /^[^\p{P}\s`~]+/u.exec(snippet.slice(shown.length))?.[0]
    : undefined;
}

type AddressPlacement = "beside" | "after";

function renderMessage(snippet: string, query: string, recovered?: boolean, cutWord?: string) {
  const text = closeCutLinks(snippet);
  const addresses: { start: number; end: number; suffix: string }[] = [];
  const labels = renderSnippet(text, query, (address, _labelMatched, start, end) => {
    addresses.push({ start, end, suffix: ` (${address})` });
    return false;
  });
  const cutAddress = addresses.at(-1)?.end === labels.plain.length ? addresses.length - 1 : -1;
  const segmentsWith = (shown: ReadonlyMap<number, AddressPlacement>): ExcerptSegment[] => {
    let body = "";
    let previous = 0;
    const after: ExcerptSegment[] = [];
    for (const [address, { start, end, suffix }] of addresses.entries()) {
      const placement = shown.get(address);
      body += labels.plain.slice(previous, end) + (placement === "beside" ? suffix : "");
      previous = end;
      if (placement === "after") {
        after.push({
          text: ` … ${labels.plain.slice(start, end).trim()}`.trimEnd() + suffix,
          cutWord: address === cutAddress ? cutWord : undefined,
        });
      }
    }
    const holdsCut = cutAddress < 0 || shown.get(cutAddress) === "beside";
    return [
      { text: body + labels.plain.slice(previous), cutWord: holdsCut ? cutWord : undefined },
      ...after,
    ];
  };
  const missingWith = (shown: ReadonlyMap<number, AddressPlacement>) =>
    missingClauses(segmentsWith(shown), query, recovered);
  let shown: ReadonlyMap<number, AddressPlacement> = new Map();
  let missing = missingWith(shown);
  if (!missing.length) {
    return { parts: labels.parts, segments: segmentsWith(shown) };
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
  const segments = segmentsWith(shown);
  if (!shown.size) {
    return { parts: labels.parts, segments };
  }
  let index = 0;
  const beside = renderSnippet(text, query, () => shown.get(index++) === "beside");
  const after = segments.slice(1).map((segment) => segment.text);
  return {
    parts: [
      ...beside.parts,
      highlightMatch(after.join("").replaceAll(HIDDEN_WORD_BREAK, ""), query),
    ],
    segments,
  };
}

type ResultExcerpt = { content: JSX.Element; text: string; matches: readonly TextRange[] };

function showsMatch(element: HTMLElement, { text, matches }: ResultExcerpt) {
  const nodes: { node: Node; end: number }[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let length = 0;
  while (walker.nextNode()) {
    length += walker.currentNode.nodeValue?.length ?? 0;
    nodes.push({ node: walker.currentNode, end: length });
  }
  const point = (position: number, atEnd: boolean) => {
    const offset = text.slice(0, position).replaceAll(HIDDEN_WORD_BREAK, "").length;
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
  return matches.some(({ start, end }) => {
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

function FittingExcerpt(props: { excerpts: readonly ResultExcerpt[] }) {
  let element: HTMLElement | undefined;
  const [hidesMatch, setHidesMatch] = createSignal(false);
  const next = () => (hidesMatch() ? props.excerpts.slice(1) : []);
  createLayoutMeasurement(
    () => props.excerpts,
    () => {
      const [excerpt, ...rest] = props.excerpts;
      const hides = Boolean(rest.length && element?.clientWidth && !showsMatch(element, excerpt!));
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
        <FittingExcerpt excerpts={next()} />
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
  const excerpts = createMemo((): ResultExcerpt[] => {
    const { description = "", messageHit, messageRecovered: recovered } = props.item;
    const { query } = props;
    if (!session() || !messageHit) {
      const content = session()
        ? renderSnippet(description, query).parts
        : highlightMatch(description, query);
      return [{ content, text: description, matches: [] }];
    }
    const snippet = messageHit.snippet.replace(/\s+/gu, " ").trim();
    const opening = renderMessage(
      description,
      query,
      recovered,
      cutWordAfter(description, snippet),
    );
    const found = findExcerptMatches(opening.segments, query, recovered);
    const message = renderMessage(snippet, query, recovered).segments.map(({ text }) => ({
      text: text.replaceAll(HIDDEN_WORD_BREAK, " "),
    }));
    const crop = cropExcerpt(message, query, recovered);
    const tight = cropExcerpt(message, query, recovered, 0);
    const matchOnly =
      tight && tight.matches[0]!.end < tight.text.length
        ? { ...tight, text: tight.text.slice(0, tight.matches[0]!.end) }
        : null;
    return [
      {
        content: opening.parts,
        text: opening.segments.map((segment) => segment.text).join(""),
        matches: found.missing > (crop?.missing ?? 0) ? [] : found.matches,
      },
      ...[crop, tight?.text === crop?.text ? null : tight, matchOnly].flatMap((shorter) =>
        shorter ? [{ ...shorter, content: highlightMatch(shorter.text, query) }] : [],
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
          <FittingExcerpt excerpts={excerpts()} />
        </Show>
      </span>
    </>
  );
}
