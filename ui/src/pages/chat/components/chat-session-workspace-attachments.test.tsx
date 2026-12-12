/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { TranscriptAttachmentRow } from "./chat-session-workspace-attachments.tsx";
import type { TranscriptAttachmentEntry } from "./chat-sidebar-content-types.ts";

const retries = vi.hoisted(() => [] as string[]);

vi.mock("./chat-message-images-solid.tsx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-message-images-solid.tsx")>()),
  MessageImageAction: (props: {
    image: { url: string };
    render: (action: () => { onRetry: () => void }) => unknown;
  }) => props.render(() => ({ onRetry: () => retries.push(props.image.url) })),
}));

afterEach(() => {
  document.body.replaceChildren();
  retries.length = 0;
});

it("names each repeated file's Retry action after its row", () => {
  const entry = (url: string, index: number): TranscriptAttachmentEntry => ({
    kind: "image",
    key: url,
    label: "image.png",
    image: { url, fileName: "image.png" },
    occurrence: { index, count: 2 },
    options: {},
    onOpenSidebar: () => {},
  });
  const view = mountSolid(() => (
    <>
      <TranscriptAttachmentRow entry={entry("/first.png", 1)} presentation="desktop" />
      <TranscriptAttachmentRow entry={entry("/second.png", 2)} presentation="desktop" />
    </>
  ));

  expect(view.getByRole("button", { name: "image.png (1 of 2)" })).toBeTruthy();
  view.getByRole("button", { name: "Retry image.png (2 of 2)" }).click();
  view.getByRole("button", { name: "Retry image.png (1 of 2)" }).click();
  expect(retries).toEqual(["/second.png", "/first.png"]);
});
