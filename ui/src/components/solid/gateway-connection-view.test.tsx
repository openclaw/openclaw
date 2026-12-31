import { expect, it, vi } from "vitest";
import type { GatewayStatus } from "../../lib/gateway-status.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { GatewayConnectionView, GatewaySidebarSkeleton } from "./gateway-connection-view.tsx";

const reload = async () => true;

const states: Array<[GatewayStatus, string, string | null]> = [
  ["connecting", "Connecting to OpenClaw", null],
  ["starting", "OpenClaw is starting", null],
  ["restarting", "OpenClaw is restarting", null],
  ["reconnecting", "Still connecting", null],
  ["suspending", "OpenClaw is pausing", null],
  ["suspended", "OpenClaw is paused", null],
  ["restoring", "Welcome back", null],
  ["offline", "Couldn’t reach the Gateway", "Try again"],
  ["reload-required", "OpenClaw was updated", "Reload"],
];

it.each(states)("pairs %s copy with an actionable control", (kind, title, action) => {
  const onRetry = vi.fn();
  const onReload = vi.fn(async () => true);
  const view = mountSolid(() => (
    <GatewayConnectionView kind={kind} retryPending={false} onRetry={onRetry} onReload={onReload} />
  ));
  expect(view.getByRole("heading", { name: title })).toBeDefined();
  const buttons = view.queryAllByRole("button");
  expect(buttons).toHaveLength(action ? 1 : 0);
  if (action) {
    view.getByRole("button", { name: action }).click();
    expect(action === "Try again" ? onRetry : onReload).toHaveBeenCalledOnce();
    expect(view.container.textContent).not.toContain("Retrying automatically.");
  }
  expect(view.container.textContent).not.toContain("Your workspaceYour workspace");
});

function renderRetry(
  state: Omit<Parameters<typeof GatewayConnectionView>[0], "onRetry" | "onReload">,
  title: string,
) {
  const view = mountSolid(() => (
    <GatewayConnectionView {...state} onRetry={vi.fn()} onReload={reload} />
  ));
  expect(view.getByRole("heading", { name: title })).toBeDefined();
  expect(view.queryAllByRole("button")).toHaveLength(0);
  return view.container.textContent;
}

it("does not offer manual retry when an automatic retry is scheduled", () => {
  const text = renderRetry(
    { kind: "offline", retryPending: false, reconnectAt: Date.now() + 1000 },
    "Still connecting",
  );
  expect(text).toContain("The Gateway hasn’t answered yet. Retrying automatically.");
});

it("describes an active attempt instead of offering an unavailable retry", () => {
  const text = renderRetry({ kind: "offline", retryPending: true }, "Connecting to OpenClaw");
  expect(text).not.toContain("try again");
});

it("distinguishes a cold retry from the first connection attempt", () => {
  renderRetry(
    { kind: "connecting", hasFailedAttempt: true, retryPending: true },
    "Still connecting",
  );
});

it("uses a decorative sidebar skeleton rather than invented session text", () => {
  const view = mountSolid(() => <GatewaySidebarSkeleton />);
  expect(
    view.container.querySelector(".sidebar-connection-skeleton")?.getAttribute("aria-hidden"),
  ).toBe("true");
  expect(view.container.querySelectorAll(".sidebar-connection-skeleton__row")).toHaveLength(4);
  expect(view.container.textContent?.trim()).toBe("");
});
