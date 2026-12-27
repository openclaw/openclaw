/* @vitest-environment jsdom */
import { createSignal } from "solid-js";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChannelsPairingListResult, ChannelsStatusSnapshot } from "../../api/types.ts";
import { hasOperatorPairingAccess } from "../../app/operator-access.ts";
import { createChannelCapability } from "../../lib/channels/index.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { projectChannels } from "../../lib/reactive/domain-capabilities.ts";
import "../../lib/toast-host.tsx";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { pairingRequest, pairingSnapshot } from "./pairing.test-support.ts";
import { channelSnapshot, createChannelsViewProps } from "./view.test-support.ts";
import { ChannelsView } from "./view.tsx";

function mountChannels(reads: { promise: Promise<unknown> }[], pairing = false) {
  const request = vi.fn();
  for (const read of reads) {
    request.mockReturnValueOnce(read.promise);
  }
  const fixture = createApplicationGateway();
  fixture.publish({
    ...fixture.gateway.snapshot,
    client: createTestGatewayClient(request),
    phase: "connected",
    hello: gatewayHelloForMethods(
      [pairing ? "channels.pairing.list" : "channels.status"],
      [pairing ? "operator.pairing" : "operator.read"],
    ),
  });
  const channels = createChannelCapability(fixture.gateway);
  const approve = vi.fn();
  const mounted = mountSolid(() => {
    const source = projectChannels(channels);
    const connection = projectGateway(fixture.gateway);
    const [selected, setSelected] = createSignal<string | null>(null);
    return (
      <ChannelsView
        {...createChannelsViewProps(null, null)}
        channels={source.read()}
        canManagePairing={hasOperatorPairingAccess(connection.read().snapshot.hello?.auth ?? null)}
        selectedChannel={selected()}
        onShowDetail={setSelected}
        onCloseDetail={() => setSelected(null)}
        onRefresh={(probe) => void channels.refresh(probe)}
        onPairingApprove={approve}
      />
    );
  });
  onTestFinished(() => {
    mounted.unmount();
    channels.dispose();
    document.body.replaceChildren();
  });
  const container = pairing
    ? mounted.container.querySelector<HTMLElement>("#channels-pairing-requests")!
    : mounted.container;
  return { ...fixture, channels, approve, container };
}

function snapshot(label: string, partial = false): ChannelsStatusSnapshot {
  return channelSnapshot(
    { slack: { configured: true, running: true, connected: true } },
    {
      channelLabels: { slack: label },
      partial,
      warnings: partial ? ["Slack probe unavailable"] : [],
    },
  );
}

function mountPairingToastHost() {
  vi.useFakeTimers();
  const host = document.createElement("openclaw-toast-host");
  document.body.append(host);
  onTestFinished(() => {
    host.remove();
    vi.useRealTimers();
  });
  return host;
}

async function expectTransientPairingReadToast(
  host: HTMLElementTagNameMap["openclaw-toast-host"],
  title: string,
) {
  await host.updateComplete;
  await vi.dynamicImportSettled();
  flush();
  const toasts = host.querySelectorAll('.app-toast[data-active="true"]');
  expect(toasts).toHaveLength(1);
  const [toast] = toasts;
  assert(toast);
  expect(toast.getAttribute("role")).toBe("alert");
  expect(toast.querySelector(".app-toast__body")?.textContent).toBe(
    title + " Use Refresh to check for requests again.",
  );
  expect(toast.querySelector("details")).toBeNull();

  await vi.advanceTimersByTimeAsync(10_000);
  await host.updateComplete;
  flush();
  expect(host.querySelector('.app-toast[data-active="true"]')).toBeNull();
}

it.each([false, true])(
  "retains channels through failure and retry (cached: %s)",
  async (cached) => {
    const seed = createDeferred<ChannelsStatusSnapshot>();
    const failure = createDeferred<ChannelsStatusSnapshot>();
    const recovery = createDeferred<ChannelsStatusSnapshot>();
    const f = mountChannels(cached ? [seed, failure, recovery] : [failure, recovery]);
    const { container } = f;
    const find = (selector: string) => container.querySelector(selector);
    let card: HTMLButtonElement | undefined;
    let dialog: Element | null = null;
    if (cached) {
      const initial = f.channels.refresh();
      seed.resolve(snapshot("Slack", true));
      await initial;
      await waitForSolid(() => expect(container.textContent).toContain("Slack probe unavailable"));
      card = Array.from(container.querySelectorAll<HTMLButtonElement>("button.channels-item")).find(
        (button) => button.textContent?.includes("Slack"),
      )!;
      expect(card).toBeDefined();
      card.focus();
    }
    const failed = f.channels.refresh(cached);
    await waitForSolid(() => {
      expect(find(".settings-loading-skeleton")).toBeNull();
      if (cached) {
        expect(find(".channels-item__detail")).not.toBeNull();
        expect(find(".settings-control__sr-label[role='status']")).not.toBeNull();
        expect(document.activeElement).toBe(card);
      } else {
        expect(find(".lazy-view-state--loading")).not.toBeNull();
        expect(find(".channels-item__detail")).toBeNull();
      }
    });
    failure.reject(new Error("Status unavailable"));
    await failed;
    await waitForSolid(() =>
      expect(find(".callout.danger")?.textContent).toBe("Status unavailable"),
    );
    const recommended = find(".channels-item__detail");
    expect(recommended).not.toBeNull();
    if (card) {
      expect(document.activeElement).toBe(card);
      card.click();
      await waitForSolid(() => expect(find("openclaw-modal-dialog")).not.toBeNull());
      dialog = find("openclaw-modal-dialog");
    }
    const recovered = f.channels.refresh();
    await waitForSolid(() => {
      expect(find(".callout.danger")?.textContent).toBe("Status unavailable");
      if (cached) {
        const callouts = [...container.querySelectorAll(".callout")].map((el) => el.className);
        expect(callouts.slice(0, 2)).toEqual(["callout warn", "callout danger"]);
        expect(find(".settings-control__sr-label[role='status']")).not.toBeNull();
        expect(find(".callout.warn")?.textContent).toContain("Slack probe unavailable");
        expect(find("openclaw-modal-dialog")).toBe(dialog);
      } else {
        expect(find(".settings-control__sr-label[role='status']")).toBeNull();
        expect(find(".settings-loading-skeleton")).toBeNull();
        expect(find(".channels-item__detail")).toBe(recommended);
      }
    });
    recovery.resolve(snapshot("Slack recovered"));
    await recovered;
    await waitForSolid(() => {
      expect(find(".callout.danger")).toBeNull();
      expect(container.textContent).not.toContain("Slack probe unavailable");
      if (card) {
        expect(card.textContent).toContain("Slack recovered");
      }
    });
    if (card) {
      expect(container.contains(card)).toBe(true);
      expect(find("openclaw-modal-dialog")).toBe(dialog);
    } else {
      expect(find(".channels-item__detail")).toBe(recommended);
    }
  },
);

it("loads pairing feedback without replacing cached sender controls on failure or recovery", async () => {
  const first = createDeferred<ChannelsPairingListResult>();
  const failedRefresh = createDeferred<ChannelsPairingListResult>();
  const recovery = createDeferred<ChannelsPairingListResult>();
  const f = mountChannels([first, failedRefresh, recovery], true);
  const initial = f.channels.refreshPairing();
  await waitForSolid(() =>
    expect(f.container.querySelector(".settings-loading-skeleton")).not.toBeNull(),
  );
  expect(f.container.textContent).not.toContain("Alice");
  first.resolve(pairingSnapshot());
  await initial;
  await waitForSolid(() => expect(f.container.textContent).toContain("Alice"));
  const details = f.container.querySelector<HTMLDetailsElement>("details")!;
  const approve = f.container.querySelector<HTMLButtonElement>('button[aria-label^="Approve "]')!;
  details.open = true;
  approve.focus();

  const refresh = f.channels.refreshPairing();
  await waitForSolid(() => {
    expect(
      f.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.disabled,
    ).toBe(true);
    expect(f.container.querySelector(".settings-loading-skeleton")).toBeNull();
    expect(f.container.querySelector("details")).toBe(details);
  });
  const toastHost = mountPairingToastHost();
  failedRefresh.reject(new Error("Pairing refresh unavailable"));
  await refresh;
  const expectRetained = () => {
    expect(f.container.querySelector("details")).toBe(details);
    expect(details.open).toBe(true);
    expect(document.activeElement).toBe(approve);
  };
  expectRetained();
  expect(f.container.querySelector('[role="alert"]')).toBeNull();
  await expectTransientPairingReadToast(toastHost, "Couldn’t refresh DM access requests");
  expectRetained();

  const recovered = f.channels.refreshPairing();
  const updated = { ...pairingRequest, metadata: { name: "Alice Updated" } };
  recovery.resolve(pairingSnapshot({ requests: [updated] }));
  await recovered;
  await waitForSolid(() => {
    expect(details.textContent).toContain("Alice Updated");
    expect(f.container.querySelector('[role="alert"]')).toBeNull();
  });
  expectRetained();
  approve.click();
  expect(f.approve).toHaveBeenLastCalledWith(updated);
});

it("recovers an initial read failure and hides a retired retry after pairing access changes", async () => {
  const failure = createDeferred<ChannelsPairingListResult>();
  const retired = createDeferred<ChannelsPairingListResult>();
  const recovery = createDeferred<ChannelsPairingListResult>();
  const f = mountChannels([failure, retired, recovery], true);
  expect(f.container.textContent).not.toContain("No channel accounts use DM access requests yet.");
  const initial = f.channels.refreshPairing();
  const toastHost = mountPairingToastHost();
  failure.reject(new Error("First read failed"));
  await initial;
  expect(f.container.querySelector('[role="alert"]')).toBeNull();
  await expectTransientPairingReadToast(toastHost, "Couldn’t load DM access requests");
  expect(f.container.textContent).not.toContain("No channel accounts use DM access requests yet.");
  const retry = f.channels.refreshPairing();
  await waitForSolid(() => {
    expect(f.container.querySelector(".settings-loading-skeleton")).not.toBeNull();
    expect(f.container.querySelector('[role="alert"]')).toBeNull();
  });
  f.publish({
    ...f.gateway.snapshot,
    hello: gatewayHelloForMethods(["channels.pairing.list"], []),
  });
  await waitForSolid(() => {
    expect(f.container.textContent).toContain(
      "You don’t have permission to review DM access requests.",
    );
    expect(f.container.querySelector(".settings-loading-skeleton")).toBeNull();
  });
  retired.resolve(pairingSnapshot());
  await retry;
  expect(f.container.textContent).not.toContain("Alice");
  f.publish({
    ...f.gateway.snapshot,
    hello: gatewayHelloForMethods(["channels.pairing.list"], ["operator.pairing"]),
  });
  const refresh = f.channels.refreshPairing();
  recovery.resolve(pairingSnapshot());
  await refresh;
  await waitForSolid(() => {
    expect(f.container.textContent).toContain("Alice");
    expect(f.container.querySelector('[role="alert"]')).toBeNull();
  });
});
