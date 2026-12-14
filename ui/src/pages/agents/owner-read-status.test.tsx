/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { AgentReadOutcome } from "../../lib/agents/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createAgentViewTestProps } from "./agents-view.test-helpers.ts";
import { AgentFiles } from "./panels-files.tsx";
import { Agents } from "./view.tsx";

describe.each(["roster", "file inventory"] as const)("Agents %s native read", (kind) => {
  function mountRead(initial: Promise<AgentReadOutcome<never> | null> | null, refresh = vi.fn()) {
    const [request, setRequest] = createSignal(initial);
    const [listLoading, setListLoading] = createSignal(initial !== null);
    const fixture = createAgentViewTestProps();
    const view = mountSolid(() =>
      kind === "roster" ? (
        <Agents {...fixture} listRead={request()} onRefresh={refresh} />
      ) : (
        <AgentFiles
          {...fixture.agentFiles}
          readData={fixture.readData}
          presentationRetired={fixture.presentationRetired}
          agentId="beta"
          canWrite
          listRead={request()}
          listLoading={listLoading()}
          onLoadFiles={refresh}
        />
      ),
    );
    return { view, setListLoading, setRequest };
  }

  it("disables the initial refresh while a previously admitted read settles", async () => {
    const pending = createDeferred<AgentReadOutcome<never> | null>();
    const { view, setListLoading } = mountRead(pending.promise);
    const button = view.getByRole("button", { name: /^(Refresh|Loading.*)$/ });
    expect(button).toHaveProperty("disabled", true);
    if (kind === "file inventory") {
      expect(view.container.textContent).not.toContain("Load the agent workspace files");
    }
    pending.resolve({ result: null });
    setListLoading(false);
    await waitForSolid(() => expect(button).toHaveProperty("disabled", false));
    if (kind === "file inventory") {
      expect(view.container.textContent).toContain("Load the agent workspace files");
    }
  });

  it("shows current failures, clears them on retry and retains the refresh control", async () => {
    const first = createDeferred<AgentReadOutcome<never> | null>();
    const retry = createDeferred<AgentReadOutcome<never> | null>();
    const refresh = vi.fn();
    const { view, setListLoading, setRequest } = mountRead(null, refresh);
    for (const read of [first, retry]) {
      refresh.mockImplementationOnce(() => {
        setListLoading(true);
        return setRequest(read.promise);
      });
    }
    const button = view.getByRole("button", { name: "Refresh" });
    button.click();
    await waitForSolid(() => expect(button).toHaveProperty("disabled", true));
    expect(view.container.querySelector(".callout.danger")).toBeNull();

    setListLoading(false);
    first.resolve({ error: "Inventory unavailable" });
    await waitForSolid(() => expect(view.container.textContent).toContain("Inventory unavailable"));
    expect(button).toHaveProperty("disabled", false);
    button.click();
    await waitForSolid(() => {
      expect(button).toHaveProperty("disabled", true);
      expect(view.container.querySelector(".callout.danger")).toBeNull();
    });

    setListLoading(false);
    retry.resolve({ result: null });
    await waitForSolid(() => expect(button).toHaveProperty("disabled", false));
    expect(view.getByRole("button", { name: "Refresh" })).toBe(button);
    expect(view.container.querySelector(".callout.danger")).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
