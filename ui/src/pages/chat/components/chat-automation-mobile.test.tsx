/* @vitest-environment jsdom */
import { createMemo, createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { compactCronJobFixture, createCronJob } from "../../../test-helpers/cron.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { SessionAutomationMobileList } from "./chat-automation-mobile.tsx";
import {
  AutomationReadError,
  type SessionAutomationInventory,
} from "./session-automation-inventory.tsx";

function mountInventory(
  connected: () => boolean,
  retained: boolean,
  failure?: AutomationReadError,
) {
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
      canChange: () => false,
      pendingAction: () => undefined,
      failedAction: () => undefined,
      changeEnabled: async () => {},
      connected,
      available: () => true,
      readable: () => true,
      denied: () => failure?.readDenied === true,
      error: () => failure !== undefined,
      read: createMemo<AutomationReadError | undefined>(() => Promise.resolve(failure)),
      refresh,
      loadMore: async () => {},
    };
    return (
      <SessionAutomationMobileList inventory={inventory} basePath="" onOpenAutomation={vi.fn()} />
    );
  });
  return { view, refresh };
}

it.each([false, true])("explains offline inventory with retained rows: %s", async (retained) => {
  const [connected, setConnected] = createSignal(false);
  const { view, refresh } = mountInventory(connected, retained);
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

it("describes a failed refresh as a list read while preserving rows and Retry", async () => {
  const failure = new AutomationReadError("Synthetic list read failure", false);
  const { view, refresh } = mountInventory(() => true, true, failure);
  const notice = "Couldn’t load the latest automation list.";
  await waitForSolid(() => expect(view.getByText(notice, { exact: true })).toBeDefined());
  expect(view.getByRole("link", { name: /Weekly digest/ })).toBeDefined();
  view.getByRole("button", { name: /^Retry$/ }).click();
  expect(refresh).toHaveBeenCalledOnce();
});
