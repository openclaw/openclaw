/* @vitest-environment jsdom */
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { button, hostFor, linked } from "./people-page.test-support.tsx";
import { PeoplePage } from "./people-page.tsx";

type Pending = {
  operationId: string;
  role: "owner" | "member";
  accountId?: string;
  expiresAtMs: number;
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup(
  role: "owner" | "member",
  first: Pending | null,
  delay = 0,
  wait = delay,
  stalledFromStart = false,
) {
  const harness = hostFor([]);
  let pending = first;
  let stalled = stalledFromStart;
  let failing = false;
  let broken = false;
  const arrived = Promise.withResolvers<void>();
  const link = { linked: true, clawId: "claw-1" };
  harness.request.mockImplementation(async (method: string) => {
    if (method === "openclawId.status") {
      return {
        ...linked(),
        link,
        owner: role === "owner",
        connection: { kind: role, accountId: "acct-river", role: "viewer" },
      };
    }
    if (method === "openclawId.enrollment.pending") {
      const answer = { pending };
      if (failing) {
        throw new Error("unavailable");
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
      return answer;
    }
    expect(method).toBe("openclawId.membership");
    if (stalled) {
      await arrived.promise;
    }
    if (broken) {
      throw new Error("unavailable");
    }
    return {
      ...link,
      revision: 5,
      digest: "head",
      role,
      accountId: role === "owner" ? "acct-owner" : "acct-river",
      roles: linked().link.roles,
      ownerDevices: [],
      nodes: [],
      invites: [],
      members: [
        {
          accountId: "acct-river",
          displayName: "River Vale",
          role: "viewer",
          grantId: "grant",
          hasKit: false,
          devices: [],
        },
      ],
    };
  });
  const reviewDevice = vi.fn(async (_operationId: string) => {});
  Object.assign(harness.host, { reviewDevice });
  const [member, setMember] = createSignal<string>();
  const { container } = mountSolid(() => (
    <PeoplePage host={harness.host} params={member() ? { member: member() } : {}} />
  ));
  const settle = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    flush();
  };
  await settle(wait);
  return {
    container,
    reviewDevice,
    settle,
    connect: harness.connect,
    openMember: setMember,
    breakInventory: (next: boolean) => {
      broken = next;
    },
    fail: (next: boolean) => {
      failing = next;
    },
    stallInventory: () => {
      stalled = true;
    },
    arriveInventory: () => {
      stalled = false;
      arrived.resolve();
    },
    reads: () =>
      harness.request.mock.calls.filter(([method]) => method === "openclawId.enrollment.pending")
        .length,
    set: (next: Pending | null) => {
      pending = next;
    },
    changed: async () => {
      harness.emit();
      await settle(250);
      await settle(delay + 1);
      await settle(delay + 1);
    },
  };
}

const waiting = (role: "owner" | "member", accountId?: string) => ({
  operationId: `request-${accountId ?? role}`,
  role,
  accountId,
  expiresAtMs: Date.now() + 60_000,
});
const title = "Waiting for you";

it("shows and drops an owner's requests when people change, without polling", async () => {
  const view = await setup("owner", null);
  expect(view.container.textContent).toContain("River Vale");
  expect(view.container.textContent).not.toContain(title);
  view.set(waiting("owner"));
  await view.changed();
  expect(view.container.textContent).toContain("A new device of yours");
  view.set(waiting("member", "acct-river"));
  await view.changed();
  expect(view.container.textContent).toContain("River Vale’s new device");
  view.set(null);
  await view.changed();
  expect(view.container.textContent).not.toContain(title);
  const reads = view.reads();
  await view.settle(60_000);
  expect(view.reads()).toBe(reads);
});

it("checks for a member's own requests while the page is visible, even over a slow connection", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = await setup("member", null, 12_000);
  view.set(waiting("member", "acct-river"));
  await view.settle(40_000);
  expect(view.container.textContent).toContain("A new device of yours");
  view.set(null);
  await view.settle(40_000);
  expect(view.container.textContent).not.toContain(title);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await view.settle(30_000);
  const reads = view.reads();
  await view.settle(60_000);
  expect(view.reads()).toBe(reads);
});

it("leaves expiry to the Gateway when this device's clock is ahead", async () => {
  const view = await setup("owner", {
    operationId: "request-owner",
    role: "owner",
    expiresAtMs: Date.now() - 60_000,
  });
  expect(view.container.textContent).toContain(title);
});

it("opens the code check and looks again once it closes", async () => {
  const view = await setup("owner", waiting("owner"));
  view.set(null);
  button(view.container, "Review")!.click();
  await view.settle();
  expect(view.reviewDevice).toHaveBeenCalledExactlyOnceWith("request-owner");
  expect(view.container.textContent).not.toContain(title);
});

it("shows the page before a slow request check answers", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = await setup("owner", waiting("owner"), 12_000, 0);
  expect(view.container.textContent).toContain("River Vale");
  expect(view.container.textContent).not.toContain(title);
  await view.settle(12_000);
  expect(view.container.textContent).toContain(title);
  visibility.mockRestore();
});

it.each(["owner", "member"] as const)(
  "shows %s requests while the inventory is still being read",
  async (role) => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const view = await setup(role, null);
    view.stallInventory();
    await view.changed();
    view.set(waiting(role, "acct-river"));
    await (role === "owner" ? view.changed() : view.settle(10_000));
    expect(view.container.textContent).toContain(title);
    visibility.mockRestore();
  },
);

it("drops an answer that belongs to an earlier connection", async () => {
  const view = await setup("owner", null, 5_000);
  view.set(waiting("owner"));
  void view.changed();
  await view.settle(1_000);
  view.set(null);
  view.connect(false);
  view.connect(true);
  for (let elapsed = 0; elapsed < 12_000; elapsed += 500) {
    await view.settle(500);
    expect(view.container.textContent).not.toContain(title);
  }
});

it("says so when the code check can't open", async () => {
  const view = await setup("owner", waiting("owner"));
  view.reviewDevice.mockRejectedValueOnce(new Error("offline"));
  button(view.container, "Review")!.click();
  await view.settle();
  expect(view.container.textContent).toContain("The code check didn’t open");
  expect(view.container.textContent).toContain(title);
  button(view.container, "Review")!.click();
  await view.settle();
  expect(view.container.textContent).not.toContain("The code check didn’t open");
});

it("opens one code check however often the button is pressed", async () => {
  const view = await setup("owner", waiting("owner"));
  const opened = Promise.withResolvers<void>();
  view.reviewDevice.mockReturnValueOnce(opened.promise);
  button(view.container, "Review")!.click();
  flush();
  button(view.container, "Review")!.click();
  flush();
  expect(view.reviewDevice).toHaveBeenCalledOnce();
  expect(button(view.container, "Review")!.disabled).toBe(false);
  expect(button(view.container, "Review")!.getAttribute("aria-disabled")).toBe("true");
  view.stallInventory();
  opened.resolve();
  await view.settle();
  expect(button(view.container, "Review")!.getAttribute("aria-disabled")).toBeNull();
});

it("keeps a request through a failed check, and finds one whose check failed", async () => {
  const view = await setup("owner", waiting("owner"));
  view.fail(true);
  await view.changed();
  expect(view.container.textContent).toContain(title);
  view.set(null);
  view.fail(false);
  await view.settle(5_000);
  expect(view.container.textContent).not.toContain(title);
  view.fail(true);
  view.set(waiting("owner"));
  await view.changed();
  expect(view.container.textContent).not.toContain(title);
  view.fail(false);
  await view.settle(5_000);
  expect(view.container.textContent).toContain(title);
});

it.each(["owner", "member"] as const)(
  "shows a request to the %s before the first inventory arrives",
  async (role) => {
    const view = await setup(role, waiting("member", "acct-river"), 0, 0, true);
    expect(view.container.textContent).toContain(title);
    expect(view.container.textContent!.includes("A new device of yours")).toBe(role === "member");
    button(view.container, "Review")!.click();
    await view.settle();
    expect(view.reviewDevice).toHaveBeenCalledExactlyOnceWith("request-acct-river");
  },
);

it("moves focus to the page when the request is gone once its check closes", async () => {
  const view = await setup("owner", waiting("owner"));
  document.body.append(view.container);
  const closed = Promise.withResolvers<void>();
  view.reviewDevice.mockReturnValueOnce(closed.promise);
  const review = button(view.container, "Review")!;
  review.focus();
  review.click();
  view.set(null);
  await view.changed();
  expect(view.container.textContent).not.toContain(title);
  closed.resolve();
  await view.settle();
  expect(document.activeElement).toBe(view.container.querySelector(".ocid-access"));
});

it("stops looking again after a failed check while the page is hidden", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = await setup("owner", null);
  view.fail(true);
  await view.changed();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  const reads = view.reads();
  await view.settle(60_000);
  expect(view.reads()).toBe(reads);
  visibility.mockRestore();
});

it("keeps one code check when the first inventory arrives while it opens", async () => {
  const view = await setup("owner", waiting("owner"), 0, 0, true);
  const opened = Promise.withResolvers<void>();
  view.reviewDevice.mockReturnValue(opened.promise);
  button(view.container, "Review")!.click();
  flush();
  view.arriveInventory();
  await view.settle();
  button(view.container, "Review")!.click();
  await view.settle();
  expect(view.reviewDevice).toHaveBeenCalledOnce();
  opened.resolve();
  await view.settle();
});

it("keeps looking for a member whose first inventory never arrives", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = await setup("member", waiting("member", "acct-river"), 0, 0, true);
  expect(view.container.textContent).toContain(title);
  view.set(null);
  await view.settle(21_000);
  expect(view.container.textContent).not.toContain(title);
  visibility.mockRestore();
});

type View = Awaited<ReturnType<typeof setup>>;
const gone = async (view: View) => {
  view.set(null);
  await view.changed();
};
it.each<[string, (view: View) => Promise<void> | void]>([
  ["answered or expired", gone],
  ["cut off by a reconnect", (view) => view.connect(false)],
])("moves keyboard focus only from a row that is %s", async (_reason, leave) => {
  for (const focused of [true, false]) {
    const view = await setup("owner", waiting("owner"));
    document.body.append(view.container);
    const elsewhere = document.body.appendChild(document.createElement("button"));
    (focused ? button(view.container, "Review")! : elsewhere).focus();
    await leave(view);
    await view.settle();
    expect(view.container.textContent).not.toContain(title);
    expect(document.activeElement).toBe(
      focused ? view.container.querySelector(".ocid-access") : elsewhere,
    );
    elsewhere.remove();
    view.container.remove();
  }
});

it("keeps the row in the list while one person is open", async () => {
  const view = await setup("owner", waiting("owner"));
  document.body.append(view.container);
  const review = button(view.container, "Review")!;
  review.focus();
  view.openMember("acct-river");
  await view.settle();
  expect(button(view.container, "Review")).toBe(review);
  view.container.remove();
});

it("moves keyboard focus to the page when the row moves into the list", async () => {
  for (const focused of [true, false]) {
    const view = await setup("owner", waiting("member", "acct-river"), 0, 0, true);
    document.body.append(view.container);
    const elsewhere = document.body.appendChild(document.createElement("button"));
    (focused ? button(view.container, "Review")! : elsewhere).focus();
    view.arriveInventory();
    await view.settle();
    expect(view.container.querySelector(".access-page__list")!.textContent).toContain(
      "River Vale’s new device",
    );
    expect(view.container.textContent!.split(title)).toHaveLength(2);
    expect(document.activeElement).toBe(
      focused ? view.container.querySelector(".ocid-access") : elsewhere,
    );
    elsewhere.remove();
    view.container.remove();
  }
});

it("keeps a request usable while the list loads, fails and is tried again", async () => {
  const view = await setup("owner", waiting("owner"), 0, 0, true);
  const list = () => view.container.querySelector(".access-page__list")!;
  expect(list().querySelector('[aria-label="Loading remote access"]')).not.toBeNull();
  view.breakInventory(true);
  view.arriveInventory();
  await view.settle();
  expect(list().querySelector('[aria-label="Loading remote access"]')).toBeNull();
  expect(list().querySelector('[role="alert"]')).not.toBeNull();
  button(view.container, "Review")!.click();
  await view.settle();
  expect(view.reviewDevice).toHaveBeenCalledExactlyOnceWith("request-owner");
  view.breakInventory(false);
  button(view.container, "Retry")!.click();
  await view.settle(1_000);
  expect(list().textContent).toContain("River Vale");
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});
