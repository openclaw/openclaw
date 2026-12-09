/* @vitest-environment jsdom */
import { IDBFactory } from "fake-indexeddb";
import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { OpeningOutboxView } from "./chat-opening-outbox-view.tsx";
import {
  readOpeningEntry,
  stageOpeningEntry,
  type OpeningAuthority,
} from "./chat-opening-outbox.ts";

registerChatSessionEnglish();

it("shows a durable pre-hello message and requires a click after identity arrives", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, _options: object, callback: (lock: object) => unknown) =>
        callback({}),
    },
  });
  onTestFinished(() => vi.unstubAllGlobals());
  const [authority, setAuthority] = createSignal<OpeningAuthority | undefined>(undefined);
  const key = "[gateway,session]";
  const view = mountSolid(() => (
    <OpeningOutboxView outbox={{ key, authority: authority(), readAuthority: authority }} />
  ));
  onTestFinished(view.unmount);
  expect(await stageOpeningEntry(key, "Draft sent from the shell")).toBe(true);
  await vi.waitFor(() => expect(view.container.textContent).toContain("Message queued"));
  expect(view.container.textContent).toContain("Draft sent from the shell");
  const send = vi.fn(async () => {});
  setAuthority({
    binding: { account: "owner", sessionId: "physical", agentId: "main" },
    canDispatch: true,
    send,
  });
  await vi.waitFor(() => expect(view.container.textContent).toContain("Review the conversation"));
  const entry = await readOpeningEntry(key);
  expect(entry?.state).toBe("review");
  expect(send).not.toHaveBeenCalled();
  const confirm = [...view.container.querySelectorAll("button")].find((button) =>
    button.textContent.includes("Send queued message"),
  );
  expect(confirm).toBeDefined();
  confirm?.click();
  await vi.waitFor(() =>
    expect(view.container.textContent).not.toContain("Draft sent from the shell"),
  );
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: entry?.id }));
});
