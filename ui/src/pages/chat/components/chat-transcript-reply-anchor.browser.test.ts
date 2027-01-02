import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import "../../../styles.css";
import "../../../styles/chat.ts";
import {
  renderMarkdownCodeBlock,
  setMarkdownCodeBlockJsonRaw,
  wrapMarkdownCodeBlock,
} from "../../../components/markdown-code-blocks.ts";
import { parseMarkdownJson } from "../../../components/markdown-json.ts";
import { captureReplyAnchor, resolveReplyAnchor } from "./chat-transcript-reply-anchor.ts";

const content = document.createElement("div");
afterEach(() => {
  content.replaceChildren();
  content.remove();
});

function row(key: string) {
  const element = document.createElement("div");
  element.dataset.virtualRowKey = key;
  element.className = "chat-virtual-row";
  element.style.cssText = "position:relative; width:600px";
  content.append(element);
  document.body.append(content);
  return element;
}

function message(parent: HTMLElement, key: string, text: string) {
  const bubble = document.createElement("div");
  bubble.dataset.messageId = key;
  const body = document.createElement("div");
  body.className = "chat-text";
  body.textContent = text;
  bubble.append(body);
  parent.append(bubble);
  return body;
}

function read(target: HTMLElement) {
  return expectDefined(
    captureReplyAnchor(target, content, target.getBoundingClientRect().top),
    "reply anchor",
  );
}

it("selects the matching reply fragment within its turn and ignores previously saved copies", () => {
  const answer = "A repeated paragraph in a long response.";
  const initial = row("turn");
  message(initial, "msg:earlier", answer);
  const live = message(initial, "stream-working:one", answer);
  const anchor = read(live);
  live.parentElement?.remove();
  message(row("other-turn"), "msg:other", answer);
  message(row("turn:part:first"), "msg:first", "An introduction");
  const saved = message(row("turn:part:second"), "msg:second", answer);
  const resolved = resolveReplyAnchor(anchor, content);
  expect(resolved?.element).toBe(saved);
});

it("does not pick a random repeated fragment when there is no distinct match", () => {
  const answer = "A paragraph with no distinguishing context.";
  const initial = row("turn");
  const anchor = read(message(initial, "stream-working:one", answer));
  initial.remove();
  message(row("turn:part:a"), "msg:a", answer);
  message(row("turn:part:b"), "msg:b", answer);
  expect(resolveReplyAnchor(anchor, content)).toBeUndefined();
});

it("restores a wrapped raw JSON fence after a standalone JSON segment in the same row", () => {
  const code = '{"test":{"status":"ready","count":14}}';
  function block(container: HTMLElement, key: string, bare: boolean) {
    const body = message(container, key, "");
    const json = bare ? expectDefined(parseMarkdownJson(code), "fixture JSON") : undefined;
    body.innerHTML = renderMarkdownCodeBlock(
      code,
      "json",
      { codeBlockInteraction: "interactive" },
      { json },
    );
    return expectDefined(body.querySelector<HTMLElement>(".code-block-viewport"), "viewport");
  }
  const initial = row("turn");
  block(initial, "stream-seg:one", true);
  const live = block(initial, "stream-working:two", false);
  setMarkdownCodeBlockJsonRaw(live);
  wrapMarkdownCodeBlock(live);
  const anchor = read(expectDefined(live.querySelector<HTMLElement>("code"), "visible code"));
  initial.remove();
  const saved = row("turn");
  const standalone = block(saved, "msg:bare", true);
  const fenced = block(saved, "msg:fenced", false);
  const resolved = resolveReplyAnchor(anchor, content);
  expect(fenced.contains(resolved?.element ?? null)).toBe(true);
  expect(fenced.parentElement?.classList.contains("is-json-raw")).toBe(true);
  expect(fenced.parentElement?.classList.contains("is-wrapped")).toBe(true);
  expect(standalone.parentElement?.classList.contains("is-json-raw")).toBe(false);
});
