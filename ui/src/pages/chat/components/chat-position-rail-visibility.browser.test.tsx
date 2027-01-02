import { For, createMemo, createSignal } from "solid-js";
import { expect, it, onTestFinished } from "vitest";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import "../../../styles.css";
import "../../../styles/chat.ts";
import { renderReadyRows } from "../test-helpers/chat-transcript-native.tsx";
import { ChatPositionRail } from "./chat-position-rail-solid.tsx";
import { ChatTranscriptHost } from "./chat-transcript-host.ts";

it("seeds the native observer's zero-area, edge-touching, and horizontal clipping answers", async () => {
  const cases = [
    { id: "inside", left: 20, top: 20, width: 20, height: 20, visible: true },
    { id: "zero-inside", left: 40, top: 40, width: 0, height: 0, visible: true },
    { id: "zero-edge", left: 1200.5, top: 40, width: 0, height: 0, visible: true },
    { id: "touch-edge", left: 20, top: 400.5, width: 20, height: 20, visible: false },
    { id: "clipped", left: 1200.75, top: 100, width: 20, height: 20, visible: false },
    { id: "partial", left: 1200.25, top: 150, width: 20, height: 20, visible: true },
  ];
  const session = new ChatTranscriptHost(() => {});
  const positions = {
    markers: cases.map(({ id }) => ({ id, anchorId: id, role: "user" as const, message: {} })),
    markerIdsByMessageId: new Map(cases.map(({ id }) => [id, id])),
  };
  const view = mountSolid(() => (
    <div
      class="chat-thread"
      data-position-rail-gutter
      style={{
        position: "relative",
        width: "1200.5px",
        height: "400.5px",
        padding: "0",
        "--chat-position-rail-viewport-height": "400.5px",
        "--chat-thread-padding-top": "0px",
        "--chat-thread-padding-bottom": "0px",
      }}
    >
      <div style={{ height: "1000px" }} />
      <For each={cases}>
        {(item) => (
          <div
            ref={session.messageElements.forKey(item.id)}
            data-entry-id={item.id}
            style={{
              position: "absolute",
              left: `${item.left}px`,
              top: `${item.top}px`,
              width: `${item.width}px`,
              height: `${item.height}px`,
            }}
          />
        )}
      </For>
      <ChatPositionRail positions={positions} transcript={session} />
    </div>
  ));
  onTestFinished(() => {
    view.unmount();
    session.dispose();
  });
  flush();
  await Promise.resolve();
  session.messageElements.applyInitialLayout();
  const seeded = [
    ...view.container.querySelectorAll<HTMLElement>("[data-position-marker-id][data-visible]"),
  ].map((marker) => marker.dataset.positionMarkerId);
  const root = view.container.querySelector<HTMLElement>(".chat-thread")!;
  const observed = await new Promise<string[]>((resolve) => {
    const observer = new IntersectionObserver(
      (entries) => {
        observer.disconnect();
        resolve(
          entries
            .filter((entry) => entry.isIntersecting && entry.intersectionRatio > 0)
            .map((entry) => (entry.target as HTMLElement).dataset.entryId!),
        );
      },
      { root, threshold: [0, Number.EPSILON, 1] },
    );
    for (const element of session.messageElements.elements.values()) {
      observer.observe(element);
    }
  });
  const expected = cases.filter((item) => item.visible).map((item) => item.id);
  for (const actual of [observed, seeded]) {
    expect(actual).toEqual(expect.arrayContaining(expected));
    expect(actual).toHaveLength(expected.length);
  }
});

it("reveals the transcript when its rail mounts during a pending session update", async () => {
  const session = new ChatTranscriptHost(() => {});
  session.connect();
  const details = Promise.withResolvers<string>();
  const [messageId, setMessageId] = createSignal("first");
  const [revealed, setRevealed] = createSignal(false);
  const view = mountSolid(() => {
    const title = createMemo(() =>
      messageId() === "first" ? "First conversation" : details.promise,
    );
    const positions = () => {
      const id = messageId();
      return {
        markers: [{ id, anchorId: id, role: "user" as const, message: {} }],
        markerIdsByMessageId: new Map([[id, id]]),
      };
    };
    return (
      <div class="chat-thread">
        <span>{title()}</span>
        {revealed() ? (
          <>
            {renderReadyRows(session, [
              { kind: "content", key: "message", content: <p>Transcript message</p> },
            ])}
            <ChatPositionRail positions={positions()} transcript={session} />
          </>
        ) : (
          <p>Loading conversation</p>
        )}
      </div>
    );
  });
  onTestFinished(() => {
    view.unmount();
    session.dispose();
  });

  setMessageId("second");
  flush();
  setRevealed(true);
  flush();
  await Promise.resolve();
  details.resolve("Second conversation");

  await waitForSolid(() => {
    expect(view.queryByText("Loading conversation")).toBeNull();
    expect(view.getByText("Transcript message")).toBeTruthy();
    expect(getComputedStyle(view.getByText("Transcript message")).visibility).toBe("visible");
    expect(view.container.querySelector('[data-position-marker-id="second"]')).not.toBeNull();
  });
});
