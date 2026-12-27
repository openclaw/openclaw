/* @vitest-environment jsdom */
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Membership } from "../../lib/openclaw-id/membership.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { DeviceRequest } from "./device-request.tsx";
import { button, hostFor } from "./people-page.test-support.tsx";

type Pending = { role: "owner" | "member"; accountId?: string; expiresAtMs: number };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(role: "owner" | "member", first: Pending | null) {
  const { host, request } = hostFor([]);
  let pending = first;
  request.mockImplementation(async (method: string) => {
    expect(method).toBe("openclawId.enrollment.pending");
    return { pending };
  });
  const reviewDevice = vi.fn(async () => {});
  Object.assign(host, { reviewDevice });
  // SAFETY: the section reads only these inventory fields.
  const inventory = () =>
    ({
      role,
      members: [{ accountId: "acct-river", displayName: "River Vale" }],
    }) as unknown as Membership;
  const [current, setCurrent] = createSignal(inventory());
  const { container } = mountSolid(() => (
    <DeviceRequest host={host} inventory={current()} disabled={false} />
  ));
  const settle = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    flush();
  };
  return {
    container,
    request,
    reviewDevice,
    settle,
    set: (next: Pending | null) => {
      pending = next;
    },
    reload: async () => {
      setCurrent(inventory());
      flush();
      await settle();
    },
  };
}

const waiting = (role: "owner" | "member", accountId?: string) => ({
  role,
  accountId,
  expiresAtMs: Date.now() + 60_000,
});

it("shows and drops an owner's requests as people change, without polling", async () => {
  const view = setup("owner", null);
  await view.settle();
  expect(view.container.textContent).toBe("");
  view.set(waiting("owner"));
  await view.reload();
  expect(view.container.textContent).toContain("A new device wants to use your account");
  view.set(waiting("member", "acct-river"));
  await view.reload();
  expect(view.container.textContent).toContain("River Vale wants to use a new device");
  view.set(null);
  await view.reload();
  expect(view.container.textContent).toBe("");
  const reads = view.request.mock.calls.length;
  await view.settle(30_000);
  expect(view.request).toHaveBeenCalledTimes(reads);
});

it("checks for a member's own requests while the page is visible", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = setup("member", null);
  await view.settle();
  view.set(waiting("member", "acct-river"));
  await view.settle(5_000);
  expect(view.container.textContent).toContain("A new device wants to use your account");
  view.set(null);
  await view.settle(5_000);
  expect(view.container.textContent).toBe("");
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  const reads = view.request.mock.calls.length;
  await view.settle(30_000);
  expect(view.request).toHaveBeenCalledTimes(reads);
});

it("drops a request when it expires", async () => {
  const view = setup("owner", waiting("owner"));
  await view.settle();
  expect(view.container.textContent).toContain("Waiting for your approval");
  await view.settle(60_000);
  expect(view.container.textContent).toBe("");
});

it("opens the code check and looks again once it closes", async () => {
  const view = setup("owner", waiting("owner"));
  await view.settle();
  view.set(null);
  button(view.container, "Review request")!.click();
  await view.settle();
  expect(view.reviewDevice).toHaveBeenCalledOnce();
  expect(view.container.textContent).toBe("");
});
