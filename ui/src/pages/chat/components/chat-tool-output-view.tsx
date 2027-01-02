import { createMemo, createSignal, Errored, For, Loading, Show } from "solid-js";
import { CHAT_MESSAGE_MAX_CHARS } from "../../../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
import { CopyButton } from "../../../components/solid/copy-button.tsx";
import { registerChatToolContentEnglish } from "../../../i18n/locales/en-chat-tool-content.ts";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import { extractToolCardsCached } from "../../../lib/chat/tool-cards.ts";
import { isLegacyToolOutputUnavailable } from "../../../lib/chat/tool-output-text.ts";
import { toolOutputSourceLabel, formatToolOutput } from "../../../lib/chat/tool-output.ts";
import { downloadHref } from "../../../lib/download.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { JSX } from "../../../types/solid-elements.d.ts";
import type {
  SidebarFullMessageLoader,
  ToolOutputSidebarContent,
} from "./chat-sidebar-content-types.ts";
import { RawOutputToggle } from "./chat-tool-content.solid.tsx";

registerEnglishCatalog(registerChatToolContentEnglish);

type OutputLoadState = "idle" | "loading" | "loaded" | "unavailable" | "error";
type OutputResult = { state: OutputLoadState; card: ToolCard | null };
type Props = {
  content?: ToolOutputSidebarContent | null;
  loadFullMessage?: SidebarFullMessageLoader | null;
  connectionEpoch?: number;
  class?: JSX.HTMLAttributes<HTMLElement>["class"];
};

const TOOL_OUTPUT_CHUNK_CHARS = 8_192;
const TOOL_OUTPUT_LINE_HEIGHT_PX = 18;

type ToolOutputChunk = { text: string; lines: number };

function countChunkLines(text: string): number {
  let lines = 1;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lines += 1;
  }
  return lines;
}

function splitToolOutputChunks(text: string): ToolOutputChunk[] | null {
  if (text.length <= TOOL_OUTPUT_CHUNK_CHARS * 2) {
    return null;
  }
  const chunks: ToolOutputChunk[] = [];
  let start = 0;
  while (start < text.length) {
    const target = Math.min(text.length, start + TOOL_OUTPUT_CHUNK_CHARS);
    if (target >= text.length) {
      const slice = text.slice(start);
      chunks.push({ text: slice, lines: countChunkLines(slice) });
      break;
    }
    const newline = text.indexOf("\n", target);
    const end = newline !== -1 && newline - start <= TOOL_OUTPUT_CHUNK_CHARS * 2 ? newline : target;
    const slice = text.slice(start, end);
    chunks.push({ text: slice, lines: countChunkLines(slice) });
    start = end;
    if (text[start] === "\n") {
      chunks.push({ text: "\n", lines: 0 });
      start += 1;
    }
  }
  return chunks.length > 1 ? chunks : null;
}

export function ChatToolOutput(props: Props) {
  const [retry, setRetry] = createSignal(0);
  const target = createMemo(
    () => [props.content, props.connectionEpoch, props.loadFullMessage, retry()] as const,
    { equals: (a, b) => a.every((value, index) => value === b[index]) },
  );
  const lifetime = createMemo(
    () => {
      const [content, epoch, loader, attempt] = target();
      return [content?.sessionKey, content?.agentId, content?.card.id, epoch, loader, attempt];
    },
    { equals: (a, b) => a.every((value, index) => value === b[index]) },
  );
  const [downloadFailed, setDownloadFailed] = createSignal(() => {
    target();
    return false;
  });
  function downloadOutput(card: ToolCard) {
    setDownloadFailed(false);
    let url: string | undefined;
    try {
      url = URL.createObjectURL(
        new Blob([card.outputText ?? ""], { type: "text/plain;charset=utf-8" }),
      );
      downloadHref(url, "tool-output.txt");
    } catch {
      setDownloadFailed(true);
    } finally {
      if (url) {
        URL.revokeObjectURL(url);
      }
    }
  }
  function Output(view: { result: OutputResult }) {
    const card = () => view.result.card ?? props.content?.card;
    const text = () => card()?.outputText ?? "";
    const displayText = createMemo(() => {
      const current = card();
      return current ? (formatToolOutput(current) ?? "") : "";
    });
    const displayChunks = createMemo(() => splitToolOutputChunks(displayText()));
    return (
      <Show when={card()}>
        <section
          class="chat-tool-output"
          aria-busy={view.result.state === "loading" ? "true" : "false"}
        >
          <div class="sidebar-header">
            <div class="sidebar-title">{toolOutputSourceLabel(card()!)}</div>
          </div>
          <Show when={view.result.state === "loading"}>
            <p role="status">{t("common.loading")}</p>
          </Show>
          <Show when={view.result.state === "unavailable"}>
            <p role="status">{t("chat.toolCards.fullOutputUnavailable")}</p>
          </Show>
          <Show when={view.result.state === "error"}>
            <p role="alert">
              {t("chat.toolCards.outputLoadFailed")}{" "}
              <button class="btn btn--sm" onClick={() => setRetry((value) => value + 1)}>
                {t("common.retry")}
              </button>
            </p>
          </Show>
          <Show when={card()!.inputText !== undefined}>
            <details>
              <summary>{t("chat.toolCards.toolInput")}</summary>
              <pre>{card()!.inputText}</pre>
            </details>
          </Show>
          <Show when={view.result.state !== "loading" && text().length > 0}>
            <div class="chat-tool-output__actions">
              <CopyButton text={text()} idleLabel={t("chat.toolCards.copyOutput")} />
              <button class="btn btn--sm" type="button" onClick={() => downloadOutput(card()!)}>
                {t("chat.toolCards.downloadOutput")}
              </button>
            </div>
          </Show>
          <Show when={downloadFailed()}>
            <p role="alert">{t("chat.toolCards.outputDownloadFailed")}</p>
          </Show>
          <pre class="chat-tool-output__text">
            <code>
              <Show when={displayChunks()} fallback={displayText()}>
                {(chunks) => (
                  <For each={chunks()}>
                    {(chunk) =>
                      chunk.lines === 0 ? (
                        <span class="chat-tool-output__chunk-break">{chunk.text}</span>
                      ) : (
                        <span
                          class="chat-tool-output__chunk"
                          style={{
                            "contain-intrinsic-block-size": `auto ${chunk.lines * TOOL_OUTPUT_LINE_HEIGHT_PX}px`,
                          }}
                        >
                          {chunk.text}
                        </span>
                      )
                    }
                  </For>
                )}
              </Show>
            </code>
          </pre>
          <Show when={card()!.catalogTruncated}>
            <p role="status">{t("chat.catalogOutputTruncated")}</p>
          </Show>
          <Show when={displayText() !== text()}>
            <RawOutputToggle text={text()} />
          </Show>
        </section>
      </Show>
    );
  }
  function Read(resource: { target: ReturnType<typeof target> }) {
    const output = createMemo(async (): Promise<OutputResult> => {
      const [content, , loader] = resource.target;
      if (!content) {
        return { state: "idle", card: null };
      }
      const { card, sessionKey, agentId } = content;
      if (isLegacyToolOutputUnavailable(card)) {
        return { state: "unavailable", card: null };
      }
      const messageId = card.resultMessageId;
      if (!sessionKey || !messageId || !card.callId || !loader) {
        return { state: card.outputTruncated ? "unavailable" : "idle", card: null };
      }
      const result = await loader({
        sessionKey,
        agentId,
        messageId,
        maxChars: card.outputTruncated ? CHAT_MESSAGE_MAX_CHARS : 2_000_000,
      });
      const matches =
        result?.ok && result.message
          ? extractToolCardsCached(result.message).filter(
              (item) => item.callId === card.callId && item.completed,
            )
          : [];
      const loadedCard = matches.length === 1 ? matches[0] : undefined;
      if (!loadedCard) {
        return { state: "unavailable", card: null };
      }
      return {
        card: { ...card, ...loadedCard },
        state:
          loadedCard.outputTruncated || isLegacyToolOutputUnavailable(loadedCard)
            ? "unavailable"
            : "loaded",
      };
    });
    return (
      <Errored fallback={() => <Output result={{ state: "error", card: null }} />}>
        <Loading
          on={resource.target}
          fallback={<Output result={{ state: "loading", card: null }} />}
        >
          <Output result={output()} />
        </Loading>
      </Errored>
    );
  }
  return (
    <openclaw-chat-tool-output class={props.class}>
      <Show when={lifetime()} keyed>
        {(_current) => <Read target={target()} />}
      </Show>
    </openclaw-chat-tool-output>
  );
}
