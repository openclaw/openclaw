import { createComponent } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import "../../lib/toast-host.tsx";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createContext, createGateway, sources } from "./channels-page.test-support.ts";
import { ChannelsPage } from "./channels-page.tsx";
import { pairingSnapshot } from "./pairing.test-support.ts";

it.each([
  { dialogState: "reopened", reader: "page", outcome: "returns" },
  { dialogState: "reopened", reader: "page", outcome: "fails" },
  { dialogState: "open", reader: "sidebar", outcome: "returns" },
  { dialogState: "open", reader: "sidebar", outcome: "fails" },
])(
  "keeps the $dialogState dialog locked until the list read by the $reader $outcome",
  async ({ dialogState, reader, outcome }) => {
    const answer = createDeferred<unknown>();
    const list = createDeferred<unknown>();
    let reads = 0;
    let approvals = 0;
    const gateway = createGateway(["operator.admin", "operator.pairing", "operator.read"], {
      "channels.pairing.list": () => (++reads === 1 ? pairingSnapshot() : list.promise),
      "channels.pairing.approve": () => (++approvals === 1 ? answer.promise : {}),
    });
    const source = createContext(gateway);
    if (reader === "sidebar") {
      onTestFinished(
        gateway.subscribe((snapshot) => {
          if (snapshot.phase === "connected") {
            void source.channels.refreshPairing({ background: true });
          }
        }),
      );
    }
    const host = document.createElement("openclaw-toast-host");
    document.body.append(host);
    const mounted = mountSolid(() => createComponent(ChannelsPage, {}), {
      wrapper: (props) =>
        createComponent(ApplicationProvider, {
          value: source.context,
          get children() {
            return props.children;
          },
        }),
    });
    onTestFinished(() => {
      mounted.unmount();
      for (const entry of sources.splice(0)) {
        entry.runtimeConfig.dispose();
        entry.channels.dispose();
      }
      document.body.replaceChildren();
    });
    const action = (root: string, label: string) => {
      const button = Array.from(
        document.querySelectorAll<HTMLButtonElement>(`${root} button`),
      ).find((entry) => entry.textContent?.trim().startsWith(label));
      expect(button, `${root} ${label}`).toBeDefined();
      return button!;
    };
    const dialog = ".channels-pairing-dialog openclaw-modal-actions";
    await source.channels.refreshPairing();
    flush();
    action(".channels-pairing-request", "Approve").click();
    flush();
    action(dialog, "Approve").click();
    await waitForSolid(() => expect(source.channels.state.pairingBusy).not.toBeNull());
    gateway.emit({ phase: "reconnecting" } as Partial<ApplicationGatewaySnapshot>);
    answer.reject(new Error("socket closed"));
    await waitForSolid(() => expect(action(dialog, "Cancel").disabled).toBe(false));
    gateway.emit({ phase: "connected" } as Partial<ApplicationGatewaySnapshot>);
    await waitForSolid(() => expect(reads).toBe(2));
    if (dialogState === "reopened") {
      action(dialog, "Cancel").click();
      flush();
      action(".channels-pairing-request", "Dismiss").click();
      flush();
    }
    const confirm = () => document.querySelector<HTMLButtonElement>(`${dialog} button:last-child`)!;
    expect(confirm().disabled).toBe(true);
    expect(action(dialog, "Cancel").disabled).toBe(false);
    if (outcome === "returns") {
      list.resolve(pairingSnapshot());
    } else {
      list.reject(new Error("list unavailable"));
    }
    await waitForSolid(() => expect(confirm().disabled).toBe(false));
    await host.updateComplete;
    await vi.dynamicImportSettled();
    flush();
    const reported = dialogState === "open" && outcome === "returns";
    expect(host.textContent?.split("Couldn’t confirm")).toHaveLength(reported ? 2 : 1);
    if (dialogState === "reopened") {
      expect(confirm().textContent?.trim()).toBe("Dismiss");
    } else {
      confirm().click();
      await waitForSolid(() => expect(approvals).toBe(2));
    }
  },
);
