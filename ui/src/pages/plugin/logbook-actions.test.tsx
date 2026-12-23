/* @vitest-environment jsdom */

import { createSignal, Show } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { showToast } from "../../lib/toast.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { LogbookStatusPayload } from "./logbook-types.ts";
import { Logbook } from "./logbook-view.tsx";
import { logbookStatus, logbookTimeline } from "./logbook.test-support.ts";
const neverRetired = new Promise<void>(() => {});

vi.mock("../../lib/toast.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/toast.ts")>()),
  showToast: vi.fn(),
}));

afterEach(() => {
  cleanupSolid();
  vi.mocked(showToast).mockClear();
});

const initialStatus = logbookStatus("2026-01-01", { todayCards: 0 });

function clientFor(
  action: (method: string) => Promise<unknown>,
  status = initialStatus,
): GatewayBrowserClient {
  // SAFETY: This view fixture exercises only the browser client request boundary.
  return {
    request: vi.fn(async (method: string, params: { day: string }) => {
      return method === "logbook.status"
        ? status
        : method === "logbook.timeline"
          ? logbookTimeline(params.day)
          : action(method);
    }),
  } as unknown as GatewayBrowserClient;
}

it.each([
  { paused: false, reject: false },
  { paused: false, reject: true },
  { paused: true, reject: false },
  { paused: true, reject: true },
])(
  "reports pending capture before acknowledgement (paused=$paused, reject=$reject)",
  async ({ paused, reject }) => {
    const status = { ...initialStatus, capturePaused: paused };
    const pending = Promise.withResolvers<LogbookStatusPayload>();
    onTestFinished(() => pending.resolve(status));
    const client = clientFor(() => pending.promise, status);
    const view = mountSolid(() => (
      <Logbook initialClient={client} getRetired={() => neverRetired} />
    ));
    const before = paused ? "Resume capture" : "Pause capture";
    const after = paused ? "Pause capture" : "Resume capture";
    await waitForSolid(() => expect(view.queryByRole("button", { name: before })).not.toBeNull());
    const button = view.getByRole("button", { name: before });
    button.click();
    await waitForSolid(() => expect(button.textContent).toBe(after));
    const chip = () => view.container.querySelector(".logbook__chip")?.textContent?.trim();
    expect.soft(chip()).toBe(paused ? "Resuming capture…" : "Pausing capture…");
    if (reject) {
      pending.reject(new Error("Capture change rejected."));
    } else {
      pending.resolve({ ...status, capturePaused: !paused });
    }
    await waitForSolid(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect(view.getByRole("button", { name: reject ? before : after })).toBe(button);
    expect(chip()).toBe((reject ? paused : !paused) ? "Capture paused" : "Capturing every 30s");
    if (reject) {
      expect(view.queryByRole("alert")).toBeNull();
      expect(showToast).toHaveBeenCalledExactlyOnceWith({
        severity: "error",
        signal: expect.any(AbortSignal),
        message: "Couldn’t confirm the capture change.",
        description: "Capture change rejected.",
      });
    }
  },
);

it.each([
  { action: "Generate", title: "Standup unavailable" },
  { action: "Analyze now", title: "Couldn’t confirm that analysis started." },
])("reports a rejected $action only through the shared toast", async ({ action, title }) => {
  const client = clientFor(async () => {
    throw new Error("Synthetic action unconfirmed.");
  });
  const view = mountSolid(() => <Logbook initialClient={client} getRetired={() => neverRetired} />);
  await waitForSolid(() =>
    expect(view.queryByRole("button", { name: "Pause capture" })).not.toBeNull(),
  );
  const button = view.getByRole("button", { name: action });
  button.click();
  await waitForSolid(() =>
    expect(showToast).toHaveBeenCalledExactlyOnceWith({
      severity: "error",
      signal: expect.any(AbortSignal),
      message: title,
      description: "Synthetic action unconfirmed.",
    }),
  );
  expect(view.queryByRole("alert")).toBeNull();
});

it("replaces a confirmed Analyze refusal when the next outcome is unconfirmed", async () => {
  const reason = "analysis already running";
  const request = vi
    .fn()
    .mockResolvedValueOnce({ started: false, reason })
    .mockRejectedValueOnce(new Error("Analysis acknowledgement unavailable."));
  const client = clientFor(request);
  const view = mountSolid(() => <Logbook initialClient={client} getRetired={() => neverRetired} />);
  await waitForSolid(() =>
    expect(view.queryByRole("button", { name: "Pause capture" })).not.toBeNull(),
  );
  const analyze = view.getByRole("button", { name: "Analyze now" });
  analyze.click();
  await waitForSolid(() => {
    expect(view.getByRole("alert").textContent).toBe(reason);
    expect(analyze.getAttribute("aria-describedby")).toBe("logbook-analysis-error");
  });
  analyze.click();
  await waitForSolid(() => expect(showToast).toHaveBeenCalledTimes(1));
  expect(view.queryByText(reason)).toBeNull();
  expect(analyze.getAttribute("aria-describedby")).toBeNull();
  expect(request.mock.calls).toEqual([["logbook.analyze.now"], ["logbook.analyze.now"]]);
});

it.each([
  { action: "Pause capture", title: "Couldn’t confirm the capture change." },
  { action: "Analyze now", title: "Couldn’t confirm that analysis started." },
  { action: "Generate" },
  { action: "Regenerate" },
  { action: "Ask" },
])(
  "scopes a late $action rejection to its owner after changing days",
  async ({ action, title }) => {
    const pending = Promise.withResolvers<unknown>();
    onTestFinished(() => pending.resolve({}));
    const request = vi.fn(() => pending.promise);
    if (action === "Regenerate") {
      request.mockResolvedValueOnce({
        day: initialStatus.today,
        text: "Retained standup",
        updatedMs: 1,
      });
    }
    const client = clientFor(request);
    const view = mountSolid(() => (
      <Logbook initialClient={client} getRetired={() => neverRetired} />
    ));
    await waitForSolid(() =>
      expect(view.queryByRole("button", { name: "Pause capture" })).not.toBeNull(),
    );
    if (action === "Regenerate") {
      view.getByRole("button", { name: "Generate" }).click();
      await waitForSolid(() => expect(view.queryByText("Retained standup")).not.toBeNull());
    } else if (action === "Ask") {
      const input = view.getByRole("textbox") as HTMLInputElement;
      input.value = "What changed today?";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
    }
    view.getByRole("button", { name: action }).click();
    view.getByRole("button", { name: "Previous day" }).click();
    await waitForSolid(() =>
      expect(view.container.querySelector(".logbook__day")?.textContent).toBe("2025-12-31"),
    );
    pending.reject(new Error("Late Logbook refusal."));
    await waitForSolid(() => {
      const name = action === "Regenerate" ? "Generate" : action;
      const button = view.getByRole("button", { name });
      expect((button as HTMLButtonElement).disabled).toBe(false);
      expect(button.getAttribute("aria-busy")).not.toBe("true");
    });
    expect(view.queryByRole("alert")).toBeNull();
    if (title) {
      expect(showToast).toHaveBeenCalledExactlyOnceWith({
        severity: "error",
        signal: expect.any(AbortSignal),
        message: title,
        description: "Late Logbook refusal.",
      });
    } else {
      expect(showToast).not.toHaveBeenCalled();
    }
    expect(request).toHaveBeenCalledTimes(action === "Regenerate" ? 2 : 1);
  },
);

it.each(["Pause capture", "Analyze now", "Generate"])(
  "retires the failed %s toast when its retry is admitted",
  async (action) => {
    const retry = Promise.withResolvers<unknown>();
    onTestFinished(() => retry.resolve({ ...initialStatus, started: true }));
    const request = vi.fn(() => retry.promise).mockRejectedValueOnce(new Error("Not confirmed."));
    const client = clientFor(request);
    const view = mountSolid(() => (
      <Logbook initialClient={client} getRetired={() => neverRetired} />
    ));
    await waitForSolid(() =>
      expect(view.queryByRole("button", { name: "Pause capture" })).not.toBeNull(),
    );
    view.getByRole("button", { name: action }).click();
    await waitForSolid(() => expect(showToast).toHaveBeenCalledTimes(1));
    const signal = vi.mocked(showToast).mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);
    await waitForSolid(() => {
      const button = view.getByRole("button", { name: action }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.getAttribute("aria-busy")).not.toBe("true");
    });
    view.getByRole("button", { name: action }).click();
    await waitForSolid(() => expect(request).toHaveBeenCalledTimes(2));
    expect(signal?.aborted).toBe(true);
    expect(showToast).toHaveBeenCalledTimes(1);
  },
);

it.each(["capture", "standup", "ask", "analyze"] as const)(
  "retires a held %s action before replacing its view",
  async (kind) => {
    const pending = Promise.withResolvers<unknown>();
    const retired = Promise.withResolvers<void>();
    onTestFinished(() => pending.resolve({}));
    let leave = () => {};
    const action = vi.fn(() => pending.promise);
    const client = clientFor(action);
    const view = mountSolid(() => {
      const [visible, setVisible] = createSignal(true);
      leave = () => {
        retired.resolve();
        setVisible(false);
      };
      return (
        <Show when={visible()} fallback={<p>Destination</p>}>
          <Logbook initialClient={client} getRetired={() => retired.promise} />
        </Show>
      );
    });
    await waitForSolid(() =>
      expect(view.queryByRole("button", { name: "Pause capture" })).not.toBeNull(),
    );
    if (kind === "ask") {
      const input = view.getByRole("textbox") as HTMLInputElement;
      input.value = "What changed today?";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
    }
    const button = view.getByRole("button", {
      name: {
        capture: "Pause capture",
        standup: "Generate",
        ask: "Ask",
        analyze: "Analyze now",
      }[kind],
    });
    if (kind === "analyze") {
      button.focus();
    }
    button.click();
    if (kind === "analyze") {
      await waitForSolid(() => expect(button.getAttribute("aria-busy")).toBe("true"));
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect((button as HTMLButtonElement).disabled).toBe(false);
      expect(document.activeElement).toBe(button);
      button.click();
      expect(action).toHaveBeenCalledExactlyOnceWith("logbook.analyze.now");
    } else {
      await waitForSolid(() => expect((button as HTMLButtonElement).disabled).toBe(true));
    }
    leave();
    await waitForSolid(() => expect(view.container.textContent).toBe("Destination"));
    pending.reject(new Error("Retired operation failed."));
    await Promise.resolve();
    expect(view.container.textContent).toBe("Destination");
    expect(showToast).not.toHaveBeenCalled();
  },
);
