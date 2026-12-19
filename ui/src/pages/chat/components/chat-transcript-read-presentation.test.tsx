/* @vitest-environment jsdom */
import { useContext } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { ChatTranscriptRenderer } from "./chat-transcript-layout-solid.tsx";
import { footprintLayout, mountedVirtualizer } from "./chat-transcript-layout.test-support.ts";
import type { TranscriptLayoutProps } from "./chat-transcript-layout.ts";
import { createTranscriptMessageElements } from "./chat-transcript-message-elements.ts";
import { TranscriptReadPresentation } from "./chat-transcript-read-presentation.ts";
import { GuardedTranscriptItem } from "./chat-transcript-render-guard.ts";
import { nativeRows } from "./chat-transcript-rows.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(resetTranscriptTestDom);

it("exposes read presentation only for settled active rows", () => {
  const renderer = new ChatTranscriptRenderer();
  const { layout } = footprintLayout();
  const virtual = mountedVirtualizer(layout);
  let pending = true;
  using _ = vi.spyOn(nativeRows, "status").mockImplementation(() => {
    const isReadPresented = useContext(TranscriptReadPresentation);
    return <div data-read-presented={String(isReadPresented())}>Done</div>;
  });
  const row = new GuardedTranscriptItem([], { kind: "status", reason: "message" });
  const initial: TranscriptLayoutProps = {
    messageElements: createTranscriptMessageElements(() => undefined),
    rows: [{ kind: "item", key: "row", item: null }],
    getContent: () => row,
    activeRowKeys: new Set(["row"]),
    virtualizer: virtual.instance,
    header: null,
    scrollElementRef: () => {},
    captureInteractionResize: () => {},
    measureRowRefFor: () => () => {},
    initialPositionPending: () => pending,
    layout,
    headerHeight: 0,
    presented: true,
    onCommit: () => {},
  };
  const view = mountSolid(() => renderer.render(initial));
  renderer.connect();
  try {
    flush();
    flush();
    expect(
      view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
    ).toBe("false");
    pending = false;
    renderer.syncInitialPosition();
    flush();
    flush();
    expect(
      view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
    ).toBe("true");
    for (const preparing of [{ preparingRowKey: "row" }, { forecastRowKeys: new Set(["row"]) }]) {
      renderer.render({ ...initial, ...preparing, activeRowKeys: new Set() });
      flush();
      expect(
        view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
      ).toBe("false");
      flush();
      flush();
      expect(
        view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
      ).toBe("false");
    }
    renderer.render(initial);
    flush();
    flush();
    expect(
      view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
    ).toBe("true");
    pending = true;
    renderer.syncInitialPosition();
    flush();
    expect(
      view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
    ).toBe("false");
    pending = false;
    flush();
    expect(
      view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
    ).toBe("false");
    renderer.syncInitialPosition();
    flush();
    flush();
    expect(
      view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
    ).toBe("true");
    renderer.render({ ...initial, presented: false });
    flush();
    expect(
      view.container.querySelector("[data-read-presented]")?.getAttribute("data-read-presented"),
    ).toBe("false");
  } finally {
    renderer.dispose();
    view.unmount();
    virtual.dispose();
    layout.disconnect();
  }
});
