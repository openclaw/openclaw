/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { LifecycleOperations } from "./chat-message-bubble-tools.tsx";

it("keeps live launch and stop summaries current while grouped details download", async () => {
  const details = Promise.withResolvers<void>();
  // mock-isolation: hold only the grouped lifecycle renderer.
  vi.doMock(import("./chat-message-activity-operation.tsx"), async (original) => {
    await details.promise;
    return original();
  });
  onTestFinished(() => {
    details.resolve();
    vi.doUnmock("./chat-message-activity-operation.tsx");
  });
  const operation = (card: ToolCard) => ({
    group: { card, children: [] },
    options: { runActive: true },
    contexts: new Map([[card, { disclosureId: card.id, messageKey: card.id }]]),
  });
  const launch = (id: string, completed: boolean) =>
    operation({
      id,
      name: "sessions_spawn",
      args: { label: id },
      live: true,
      completed,
      ...(completed
        ? {
            outputText: JSON.stringify({
              status: "accepted",
              childSessionKey: "agent:main:subagent:" + id,
            }),
          }
        : {}),
    });
  const stop = operation({
    id: "cancel",
    name: "sessions",
    args: { action: "stop", sessionKey: "agent:main:subagent:charlie" },
    live: true,
    recordedStopName: "Charlie",
  });
  const [completed, finish] = createSignal(false);
  const view = mountSolid(() => (
    <>
      <LifecycleOperations
        operations={[launch("Alpha", true), launch("Bravo", completed())]}
        kind="launch"
        position={1}
        errorContent={null}
      />
      <LifecycleOperations operations={[stop]} kind="stop" position={3} errorContent={null} />
    </>
  ));
  onTestFinished(view.unmount);
  flush();
  const rows = () => [...view.container.querySelectorAll(".chat-tool-row")];
  const [launchRow, stopRow] = rows();
  expect(launchRow?.textContent).toContain("Launching Bravo");
  expect(stopRow?.textContent).toContain("Stopping Charlie");
  expect(view.container.querySelectorAll(".chat-tool-row--running")).toHaveLength(2);
  finish(true);
  flush();
  expect(rows()[0]).toBe(launchRow);
  expect(launchRow?.textContent).toContain("Launched Bravo");
  expect(launchRow?.classList.contains("chat-tool-row--running")).toBe(false);
  details.resolve();
  await waitForSolid(() =>
    expect(view.container.querySelectorAll(".chat-tool-row--subagent")).toHaveLength(2),
  );
  expect(rows()[0]?.textContent).toContain("Alpha");
  expect(rows()[0]?.textContent).toContain("Bravo");
  expect(rows()[1]?.textContent).toContain("Charlie");
});
