/* @vitest-environment jsdom */
import { createMemo, createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { compactCronJobFixture, createCronJob } from "../../../test-helpers/cron.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { SessionAutomationMobileList } from "./chat-automation-mobile.tsx";
import type {
  AutomationReadError,
  SessionAutomationInventory,
} from "./session-automation-inventory.tsx";

it.each([false, true])("explains offline inventory with retained rows: %s", async (retained) => {
  const [connected, setConnected] = createSignal(false);
  const job = compactCronJobFixture(createCronJob("digest", "Weekly digest", { enabled: false }));
  const refresh = vi.fn(async () => {});
  const view = mountSolid(() => {
    const inventory: SessionAutomationInventory = {
      lifecycle: null,
      jobs: () => (retained ? [job] : []),
      total: () => (retained ? 1 : 0),
      hasMore: () => false,
      loading: () => false,
      loaded: () => retained,
      connected,
      available: () => true,
      readable: () => true,
      denied: () => false,
      error: () => false,
      read: createMemo<AutomationReadError | undefined>(() => Promise.resolve(undefined)),
      refresh,
      loadMore: async () => {},
    };
    return (
      <SessionAutomationMobileList inventory={inventory} basePath="" onOpenAutomation={vi.fn()} />
    );
  });
  const notice =
    "You’re disconnected from the Gateway. Any automations shown are from an earlier connection.";
  await waitForSolid(() => expect(view.getByRole("status").textContent).toBe(notice));
  expect(view.queryAllByRole("link", { name: /Weekly digest/ })).toHaveLength(retained ? 1 : 0);
  expect(view.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
  setConnected(true);
  flush();
  expect(view.queryByText(notice)).toBeNull();
});
