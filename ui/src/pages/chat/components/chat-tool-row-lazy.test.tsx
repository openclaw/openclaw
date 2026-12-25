/* @vitest-environment jsdom */
import { For, createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";
import { ActivityGroup } from "./chat-message-group-view.tsx";
import {
  createAssistantMessage,
  createToolCall,
  createMessageEntry,
  createToolGroup,
} from "./chat-message.test-support.ts";
import { ChatToolCard } from "./chat-tool-cards.solid.tsx";

const { retryStale } = vi.hoisted(() => ({
  retryStale: vi.fn<(options: { canReload: () => boolean }) => Promise<boolean>>(),
}));
vi.mock("../../../app/stale-chunk-reload.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../app/stale-chunk-reload.ts")>();
  const { staleImportOverrides } = await import("../../../app/stale-chunk-reload.test-support.ts");
  return { ...original, ...staleImportOverrides(original, retryStale) };
});

it("keeps card chrome through import recovery and retains the current resolved row", async () => {
  const initialLoad = createDeferred();
  const staleLoad = createDeferred();
  const readyLoad = createDeferred();
  const recovery = createDeferred<boolean>();
  let pending = initialLoad.promise;
  const load = vi.fn(() => pending);
  retryStale.mockReturnValue(recovery.promise);
  vi.doMock(import("./chat-tool-card-row.solid.tsx"), async (original) => {
    await load();
    return original();
  });
  onTestFinished(() => {
    initialLoad.resolve();
    staleLoad.resolve();
    readyLoad.resolve();
    recovery.resolve(false);
    vi.doUnmock("./chat-tool-card-row.solid.tsx");
  });
  const toggle = vi.fn();
  const initialCard: ToolCard = {
    id: "exec",
    name: "tool_call",
    args: { id: "exec", args: { command: "echo before" } },
  };
  const [card, setCard] = createSignal(initialCard);
  const [mutations, setMutations] = createSignal<ToolCard[]>([
    {
      id: "edit",
      name: "edit",
      args: { path: "/repo/src/edit.ts", oldText: "before", newText: "after" },
      live: true,
      liveDiffStat: { added: 1, removed: 1 },
    },
    {
      id: "write",
      name: "write",
      args: { path: "/repo/src/write.ts", content: "new file\n" },
      live: true,
      liveDiffStat: { added: 1, removed: 0 },
    },
  ]);
  const root = mountSolid(() => (
    <>
      <ChatToolCard
        card={card()}
        options={{ messageKey: "lazy-row", expanded: false, onToggleExpanded: toggle }}
      />
      <For each={mutations()} keyed={(item) => item.id}>
        {(item) => (
          <section data-tool-case={item().name}>
            <ChatToolCard
              card={item()}
              options={{
                messageKey: item().id,
                expanded: false,
                onToggleExpanded: toggle,
                runActive: true,
              }}
            />
          </section>
        )}
      </For>
      <GroupedMessage
        preparation={prepareChatMessageRender({ role: "toolResult", content: "Example output" })}
        messageKey="tool-message"
        options={{ isStreaming: true, showReasoning: false, isToolMessageExpanded: () => true }}
      />
      <ChatToolCard
        card={{
          id: "permission",
          name: "exec",
          details: {
            permissionMissing: {
              nodeId: "example-mac",
              nodeName: "Example Mac",
              command: "screen.capture",
              capabilities: ["screenRecording"],
              state: "denied",
            },
          },
        }}
        options={{ messageKey: "permission", expanded: false, onToggleExpanded: vi.fn() }}
      />
      <ChatToolCard
        card={{
          id: "progress",
          name: "progress_card",
          args: { plan: [{ step: "Read source", status: "completed" }] },
          completed: true,
        }}
        options={{ messageKey: "progress", expanded: false, onToggleExpanded: vi.fn() }}
      />
    </>
  ));
  flush();
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  await waitForSolid(() =>
    expect(root.container.querySelector(".chat-tool-msg-body")?.textContent).toContain(
      "Example output",
    ),
  );
  const placeholder = root.container.querySelector<HTMLButtonElement>(".chat-tool-row[aria-busy]")!;
  expect(placeholder.disabled).toBe(true);
  expect(placeholder.querySelector(".chat-tool-msg-summary__label")?.textContent).toBe(
    "Run echo before",
  );
  expect(placeholder.querySelector(".chat-tool-disclosure__content")).not.toBeNull();
  expect(placeholder.querySelector(".chat-tool-row__chevron")).not.toBeNull();
  await waitForSolid(() =>
    expect(root.container.querySelector(".chat-permission-card")).not.toBeNull(),
  );
  expect(root.container.querySelector(".chat-progress-card-receipt")).not.toBeNull();
  for (const [name, verb, removed] of [
    ["edit", "Editing", "-1"],
    ["write", "Writing", "-0"],
  ]) {
    const mutation = root.container.querySelector(`[data-tool-case="${name}"]`)!;
    expect(mutation.querySelector(".chat-tool-row[aria-busy]")).not.toBeNull();
    expect(mutation.querySelector(".chat-tool-row__verb")?.textContent).toBe(verb);
    expect(mutation.querySelector(".chat-tool-row__target")?.textContent).toBe(`${name}.ts`);
    expect(mutation.querySelector(".chat-diffstat__add")?.textContent).toBe("+1");
    expect(mutation.querySelector(".chat-diffstat__del")?.textContent).toBe(removed);
  }
  setMutations((items) =>
    items.map((item) => ({ ...item, liveDiffStat: { added: 4, removed: 2 } })),
  );
  flush();
  for (const mutation of root.container.querySelectorAll("[data-tool-case]")) {
    expect(mutation.querySelector(".chat-diffstat__add")?.textContent).toBe("+4");
    expect(mutation.querySelector(".chat-diffstat__del")?.textContent).toBe("-2");
  }
  setMutations((items) => items.map((item) => ({ ...item, live: false, completed: true })));
  flush();
  for (const [name, verb] of [
    ["edit", "Edited"],
    ["write", "Wrote"],
  ]) {
    const mutation = root.container.querySelector(`[data-tool-case="${name}"]`)!;
    expect(mutation.querySelector(".chat-tool-row__verb")?.textContent).toBe(verb);
  }
  setMutations([]);
  setCard({
    id: "undo",
    name: "knowledge_merge",
    args: { undo: true },
    completed: true,
    details: { state: "published" },
  });
  flush();
  const busyLabel = () =>
    root.container.querySelector(".chat-tool-row[aria-busy] .chat-tool-msg-summary__label")
      ?.textContent;
  expect(["", "Undid a page merge"]).toContain(busyLabel());
  await waitForSolid(() => expect(busyLabel()).toBe("Undid a page merge"));
  flush();
  initialLoad.reject(new Error("Synthetic row import failure"));
  await waitForSolid(() =>
    expect(root.container.querySelectorAll('[role="alert"]')).toHaveLength(2),
  );
  expect(root.container.querySelector('button [role="alert"]')).toBeNull();
  expect(root.container.querySelector("button button")).toBeNull();
  const initialCalls = load.mock.calls.length;
  pending = staleLoad.promise;
  root.container.querySelector<HTMLButtonElement>(".lazy-view-error__action")!.click();
  await vi.waitFor(() => expect(load.mock.calls.length).toBeGreaterThan(initialCalls));
  staleLoad.reject(new Error("Failed to fetch dynamically imported module"));
  await waitForSolid(() =>
    expect(root.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Failed to fetch",
    ),
  );
  root.container.querySelector<HTMLButtonElement>(".lazy-view-error__action")!.click();
  await waitForSolid(() => expect(retryStale).toHaveBeenCalledOnce());
  const canReload = retryStale.mock.calls[0]![0].canReload;
  expect(canReload()).toBe(true);
  setCard({ id: "current-exec", name: "exec", args: { command: "echo after" } });
  flush();
  expect(canReload()).toBe(false);
  recovery.resolve(false);
  await waitForSolid(() =>
    expect(root.container.querySelectorAll('[role="alert"]')).toHaveLength(2),
  );
  const failedCalls = load.mock.calls.length;
  pending = readyLoad.promise;
  for (const retry of root.container.querySelectorAll<HTMLButtonElement>(
    ".lazy-view-error__action",
  )) {
    retry.click();
  }
  await vi.waitFor(() => expect(load.mock.calls.length).toBeGreaterThan(failedCalls));
  readyLoad.resolve();
  await vi.dynamicImportSettled();
  await waitForSolid(() => {
    expect(root.container.querySelector(".chat-tool-row__cmd")?.textContent).toBe("echo after");
    expect(root.container.querySelector(".chat-tool-msg-summary__names")?.textContent).toBe("tool");
    expect(root.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
  });
  const row = root.container.querySelector<HTMLButtonElement>("button.chat-tool-row")!;
  expect(root.container.querySelector(".chat-tool-row[aria-busy]")).toBeNull();
  row.click();
  expect(toggle).toHaveBeenCalledWith("current-exec");
  setCard({ id: "current-exec", name: "exec", args: { command: "echo latest" } });
  flush();
  expect(root.container.querySelector("button.chat-tool-row")).toBe(row);
  expect(root.container.querySelector(".chat-tool-row[aria-busy]")).toBeNull();
  expect(row.querySelector(".chat-tool-row__cmd")?.textContent).toBe("echo latest");
});

it("keeps live file operations readable while the expanded Activity module loads", async () => {
  const pending = createDeferred();
  // mock-isolation: hold the outer import before the detailed tool card can mount.
  vi.doMock(import("./chat-message-activity-operation.tsx"), async (original) => {
    await pending.promise;
    return original();
  });
  onTestFinished(() => {
    pending.resolve();
    vi.doUnmock("./chat-message-activity-operation.tsx");
  });
  const [added, setAdded] = createSignal(1);
  const group = () =>
    createToolGroup(
      "files",
      ["edit", "write"].map((name) =>
        createMessageEntry(
          name,
          createAssistantMessage(
            [
              createToolCall(name, name, {
                path: "src/" + name + ".ts",
                oldText: "old",
                newText: "new",
                content: "new",
              }),
            ],
            {
              __openclawToolStreamLive: true,
              __openclawToolStreamDiffStat: { added: added(), removed: 1 },
            },
          ),
        ),
      ),
    );
  const view = mountSolid(() => (
    <ActivityGroup
      groups={[group()]}
      presentation="standalone"
      options={{
        runActive: true,
        showToolCalls: true,
        showReasoning: true,
        isToolMessageExpanded: () => true,
      }}
    />
  ));
  onTestFinished(view.unmount);
  await waitForSolid(() =>
    expect(view.container.querySelectorAll(".chat-tool-row[aria-busy]")).toHaveLength(2),
  );
  const rows = () =>
    Array.from(
      view.container.querySelectorAll(".chat-tool-row[aria-busy]"),
      (row) => row.textContent,
    );
  expect(rows()).toEqual([
    expect.stringMatching(/Editing.*edit\.ts.*\+1.*-1/),
    expect.stringMatching(/Writing.*write\.ts.*\+1.*-1/),
  ]);
  setAdded(4);
  await waitForSolid(() => expect(rows().filter((text) => text?.includes("+4"))).toHaveLength(2));
});
