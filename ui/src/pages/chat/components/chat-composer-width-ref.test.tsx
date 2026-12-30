import { createSignal } from "solid-js";
import { expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { ComposerWidthEdge, type ComposerWidthOptions } from "./chat-composer-width-ref.tsx";

it("measures the transcript again only when the transcript changes", async () => {
  const shell = document.body.appendChild(document.createElement("div"));
  const element = () => {
    const transcript = document.body.appendChild(document.createElement("div"));
    const width = vi.fn(() => 900);
    Object.defineProperty(transcript, "clientWidth", { get: width });
    return { transcript, width };
  };
  const first = element();
  const second = element();
  // The composer passes a new options object on every commit.
  const options = (transcript: HTMLElement): ComposerWidthOptions => ({
    chatMessageMaxWidth: "60rem",
    onComposerWidthChange: () => undefined,
    getTranscriptElement: () => transcript,
  });
  const [current, setCurrent] = createSignal(options(first.transcript));
  const { unmount } = mountSolid(() => <ComposerWidthEdge options={current} shell={() => shell} />);
  try {
    flush();
    expect(first.width).toHaveBeenCalledOnce();
    await new Promise(requestAnimationFrame);
    flush();
    expect(first.width).toHaveBeenCalledOnce();
    setCurrent(options(first.transcript));
    flush();
    expect(first.width).toHaveBeenCalledOnce();
    setCurrent(options(second.transcript));
    flush();
    expect(second.width).toHaveBeenCalledOnce();
    window.dispatchEvent(new Event("resize"));
    expect(second.width).toHaveBeenCalledTimes(2);
  } finally {
    unmount();
    for (const node of [shell, first.transcript, second.transcript]) {
      node.remove();
    }
  }
});
