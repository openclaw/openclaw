import type { JSX } from "@solidjs/web";
import { afterEach, expect, it, vi } from "vitest";
/* @vitest-environment jsdom */
import type { SelectPicker } from "../../components/select-picker.ts";
import { createChannelCapability } from "../../lib/channels/index.ts";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { updatePickers, openPicker, choosePickerValue } from "../../test-helpers/select-picker.ts";
import { formatPairingApprovalNotice, pairingLinkLabel } from "./pairing-link.ts";
import {
  pairingAccount as personal,
  pairingRequest as request,
  pairingSnapshot,
} from "./pairing.test-support.ts";
import {
  renderChannelPairingDetail,
  renderChannelPairingPrompt,
  renderChannelPairingQueue,
} from "./view.pairing.tsx";
import {
  renderChannelView,
  disposeChannelViews,
  createChannelsViewProps,
  type ChannelsViewTestOverrides,
} from "./view.test-support.ts";
import type { ChannelsProps } from "./view.types.ts";

const createProps = (overrides: ChannelsViewTestOverrides = {}): ChannelsProps =>
  createChannelsViewProps(null, pairingSnapshot(), overrides);

afterEach(() => {
  disposeChannelViews();
  document.body.replaceChildren();
});

function renderInto(
  props: ChannelsProps = createProps(),
  component: (props: ChannelsProps) => JSX.Element = renderChannelPairingQueue,
) {
  const container = document.createElement("div");
  document.body.append(container);
  renderChannelView(component, props, container);
  return container;
}

it("counts only requests in the selected channel and account", () => {
  const work = { ...personal, accountId: "work" };
  const other = { ...personal, channel: "telegram" };
  const snapshot = pairingSnapshot({
    accounts: [personal, work, other],
    requests: [request, { ...request, ...other, requestId: "other" }],
  });
  for (const [account, expected] of [
    [personal.accountId, "1"],
    [work.accountId, undefined],
  ] as const) {
    const view = renderInto(
      createChannelsViewProps(null, snapshot, {
        pairingChannelFilter: personal.channel,
        pairingAccountFilter: account,
      }),
    );
    expect(view.querySelectorAll(".channels-pairing-request")).toHaveLength(Number(expected ?? 0));
    expect(view.querySelector(".settings-count")?.textContent).toBe(expected);
  }
});

it("renders pending senders and keeps their actions current across refresh", () => {
  const onApprove = vi.fn();
  const onDismiss = vi.fn();
  const props = createProps({ onPairingApprove: onApprove, onPairingDismiss: onDismiss });
  const container = renderInto(props);

  expect(container.textContent).toContain("+15551234567");
  expect(container.textContent).toContain("Alice");
  const buttons = Array.from(container.querySelectorAll("button"));
  const approve = buttons.find((button) => button.textContent?.trim() === "Approve")!;
  const dismiss = buttons.find((button) => button.textContent?.trim() === "Dismiss")!;
  approve.click();
  dismiss.click();
  expect(onApprove).toHaveBeenCalledWith(request);
  expect(onDismiss).toHaveBeenCalledWith(request);

  const details = container.querySelector<HTMLDetailsElement>(
    ".channels-pairing-request__details",
  )!;
  details.open = true;
  const refreshed = { ...request, metadata: { name: "Alice Updated" } };
  props.channels.pairingSnapshot = {
    ...props.channels.pairingSnapshot!,
    requests: [refreshed],
  };
  renderChannelView(renderChannelPairingQueue, props, container);
  expect(container.querySelector(".channels-pairing-request__details")).toBe(details);
  expect(details.open).toBe(true);
  expect(details.textContent).toContain("Alice Updated");
  expect(container.contains(approve)).toBe(true);
  expect(container.contains(dismiss)).toBe(true);
  approve.click();
  dismiss.click();
  expect(onApprove).toHaveBeenLastCalledWith(refreshed);
  expect(onDismiss).toHaveBeenLastCalledWith(refreshed);
});

it("hides cached sender data without pairing access", () => {
  const container = renderInto(createProps({ canManagePairing: false }));

  expect(container.textContent).toContain(
    "You don’t have permission to review DM access requests.",
  );
  expect(container.querySelector(".settings-status--warn")?.textContent).toContain(
    "You don’t have permission to review DM access requests.",
  );
  expect(container.querySelector(".callout")).toBeNull();
  expect(container.textContent).not.toContain("+15551234567");
  expect(container.textContent).not.toContain("Alice");
});

it("renders acknowledged changes as status rows without nested callouts", () => {
  const noticeProps = createProps({ pairingNotice: "Request approved" });
  const noticeContainer = renderInto(noticeProps);
  const noticeSelector = '.channels-pairing-feedback[role="status"]';
  const notice = noticeContainer.querySelector(noticeSelector);

  expect(notice?.textContent).toContain("Request approved");
  expect(noticeContainer.querySelector(".callout")).toBeNull();
  noticeProps.pairingNotice = "Request dismissed";
  renderChannelView(renderChannelPairingQueue, noticeProps, noticeContainer);
  expect(noticeContainer.querySelector(noticeSelector)).toBe(notice);
  expect(notice?.textContent).toContain("Request dismissed");
  noticeProps.pairingNotice = null;
  renderChannelView(renderChannelPairingQueue, noticeProps, noticeContainer);
  expect(noticeContainer.querySelector(noticeSelector)).toBeNull();
});

it("uses the channel picker and clears the account filter when the channel changes", async () => {
  const onPairingFilterChange = vi.fn();
  const props = createProps({
    pairingChannelFilter: "whatsapp",
    pairingAccountFilter: "personal",
    onPairingFilterChange,
  });
  props.channels.pairingSnapshot!.accounts.push({
    ...personal,
    channel: "telegram",
    channelLabel: "Telegram",
    accountId: "work",
    accountLabel: "Work",
  });
  const container = renderInto(props);
  await updatePickers(container);
  const selects = container.querySelectorAll<SelectPicker>("openclaw-select-picker");
  const channel = selects.item(0);
  const account = selects.item(1);
  expect(selects).toHaveLength(2);
  expect(container.querySelectorAll("select.settings-select")).toHaveLength(0);
  await openPicker(account);
  expect(
    account.querySelector('[role="option"][aria-selected="true"]')?.getAttribute("data-value"),
  ).toBe("personal");
  await choosePickerValue(channel, "telegram");
  expect(onPairingFilterChange).toHaveBeenCalledWith("telegram", null);
});

it("distinguishes identical account names within the selected channel before filtering", async () => {
  const onPairingFilterChange = vi.fn();
  const props = createProps({ pairingChannelFilter: "whatsapp", onPairingFilterChange });
  props.channels.pairingSnapshot = pairingSnapshot({
    accounts: [
      personal,
      { ...personal, accountId: "west", accountLabel: "Support" },
      { ...personal, accountId: "east", accountLabel: "Support" },
      { ...personal, channel: "telegram", channelLabel: "Telegram" },
    ],
  });
  const container = renderInto(props);
  await updatePickers(container);
  const account = container.querySelectorAll<SelectPicker>("openclaw-select-picker").item(1);
  await openPicker(account);
  const choices = [...account.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(choices.map((option) => option.textContent?.trim())).toEqual([
    "All accounts",
    "Personal",
    "Support (west)",
    "Support (east)",
  ]);
  choices.find((option) => option.textContent?.trim() === "Support (east)")!.click();
  expect(onPairingFilterChange).toHaveBeenCalledWith("whatsapp", "east");
});

it("disables every request action while one mutation is active", () => {
  const props = createProps({
    channels: { pairingBusy: { requestId: request.requestId, action: "approve" } },
  });
  props.channels.pairingSnapshot!.requests.push({
    ...request,
    requestId: "other-request",
    senderId: "987654321",
  });
  const container = renderInto(props);
  const actionButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
    (button) => /^(Approve|Dismiss) /u.test(button.getAttribute("aria-label") ?? ""),
  );

  expect(actionButtons).toHaveLength(4);
  expect(actionButtons.every((button) => button.disabled)).toBe(true);
});

it.each(["approve", "dismiss"] as const)(
  "shows progress only for the pending %s action and restores it on failure",
  async (kind) => {
    const held = Promise.withResolvers<unknown>();
    const client = createTestGatewayClient(() => held.promise);
    const { gateway } = createApplicationGateway(
      createApplicationGatewaySnapshot({ client, phase: "connected" }),
    );
    const channels = createChannelCapability(gateway);
    const props = createProps({
      pairingPrompt: {
        kind,
        request,
        notify: false,
        bootstrapCommandOwner: false,
        linkProfileId: null,
      },
    });
    props.channels = channels.state;
    channels.state.pairingSnapshot = pairingSnapshot();
    let mutation: Promise<unknown> = Promise.resolve();
    props.onPairingPromptConfirm = () => {
      mutation =
        kind === "approve"
          ? channels.approvePairing({ ...request, notify: false, bootstrapCommandOwner: false })
          : channels.dismissPairing(request);
    };
    const view = (current: ChannelsProps) => (
      <>
        {renderChannelPairingQueue(current)}
        {renderChannelPairingPrompt(current)}
      </>
    );
    const container = renderInto(props, view);
    const confirm = container.querySelector<HTMLButtonElement>(
      "openclaw-modal-actions button:last-child",
    )!;
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".channels-pairing-request__actions button"),
    );
    try {
      confirm.click();
      renderChannelView(view, props, container);
      expect(confirm.textContent?.trim()).toBe("Loading…");
      expect(buttons.map((button) => button.textContent?.trim())).toEqual(
        kind === "approve" ? ["Loading…", "Dismiss"] : ["Approve", "Loading…"],
      );
      expect(buttons.every((button) => button.disabled)).toBe(true);
      held.reject(new Error("Request failed"));
      await expect(mutation).rejects.toThrow("Request failed");
      renderChannelView(view, props, container);
      expect(confirm.textContent?.trim()).toBe(kind === "approve" ? "Approve" : "Dismiss");
      expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Approve", "Dismiss"]);
      expect(buttons.every((button) => !button.disabled)).toBe(true);
    } finally {
      held.resolve({});
      await mutation.catch(() => undefined);
      channels.dispose();
    }
  },
);

it("shows explicit notification and first-owner choices for an admin", () => {
  const container = renderInto(
    createProps({
      pairingPrompt: {
        kind: "approve",
        request,
        notify: false,
        bootstrapCommandOwner: false,
        linkProfileId: null,
      },
    }),
    renderChannelPairingPrompt,
  );

  expect(container.textContent).toContain("Notify the requester after approval");
  expect(container.textContent).toContain("Also make this sender the first command owner");
  expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
});

it("keeps Reef approval separate from owner access and limits who can block", () => {
  const props = createProps({
    canAdmin: true,
    pairingPrompt: {
      kind: "approve",
      request: {
        ...request,
        channel: "reef",
        senderId: "mira",
        metadata: { fingerprint: "ae31 4df2", reefApproval: "private-marker" },
      },
      notify: false,
      bootstrapCommandOwner: false,
      linkProfileId: null,
    },
  });
  const container = renderInto(props, renderChannelPairingPrompt);
  expect(container.textContent).toContain("Connect with @mira?");
  expect(container.textContent).toContain("ae31 4df2");
  expect(container.textContent).not.toContain("private-marker");
  expect(container.textContent).not.toContain("command owner");
  const local = createProps({
    pairingPrompt: { ...props.pairingPrompt!, kind: "dismiss" },
  });
  renderChannelView(renderChannelPairingPrompt, local, container);
  expect(container.textContent).toContain("does not block the sender");
  local.channels.canDeclineReef = true;
  renderChannelView(renderChannelPairingPrompt, local, container);
  expect(container.textContent).toContain("Decline @mira?");
});

it("links a channel account detail back to the filtered request queue", () => {
  const review = vi.fn();
  const props = createProps({ onPairingReviewAccount: review });
  const detail = (current: ChannelsProps) => renderChannelPairingDetail("whatsapp", current);
  const container = renderInto(props, detail);

  expect(container.textContent).toContain("1 pending");
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === "Review requests",
  );
  button?.click();
  expect(review).toHaveBeenCalledWith("whatsapp", "personal");

  props.channels.pairingSnapshot = {
    ...props.channels.pairingSnapshot!,
    accounts: structuredClone(props.channels.pairingSnapshot!.accounts),
    requests: [],
  };
  renderChannelView(detail, props, container);
  expect(container.querySelector("button")).toBe(button);
  expect(container.textContent).toContain("No pending requests");
  expect(container.textContent).not.toContain("1 pending");
});

it("counts channel requests without rescanning for each listed account", () => {
  const props = createProps();
  let visits = 0;
  props.channels.pairingSnapshot = pairingSnapshot({
    accounts: [personal, { ...personal, accountId: "work", accountLabel: "Work" }],
    requests: [
      { ...request, channel: "telegram" },
      {
        ...request,
        requestId: "unlisted",
        accountId: "unlisted",
        get channel() {
          visits++;
          return personal.channel;
        },
      },
    ],
  });
  const panel = renderInto(props, (current) =>
    renderChannelPairingDetail(personal.channel, current),
  );
  expect(panel.querySelector("details")?.open).toBe(true);
  expect(panel.textContent?.match(/No pending requests/g)).toHaveLength(2);
  expect(visits).toBeLessThanOrEqual(2);
});

it("lets an admin link the approved sender to themselves or another person", async () => {
  const onPairingPromptChange = vi.fn();
  const container = renderInto(
    createProps({
      pairingPrompt: {
        kind: "approve",
        request,
        notify: false,
        bootstrapCommandOwner: false,
        linkProfileId: null,
      },
      pairingLinkTargets: {
        selfProfileId: "ada",
        people: [
          { id: "grace", label: "Grace" },
          { id: "ada", label: "Ada" },
        ],
      },
      onPairingPromptChange,
    }),
    renderChannelPairingPrompt,
  );
  await updatePickers(container);
  const picker = container.querySelector<SelectPicker>("openclaw-select-picker")!;
  await openPicker(picker);
  expect(
    [...picker.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => [
      option.dataset.value,
      option.textContent?.trim(),
    ]),
  ).toEqual([
    ["", "Don’t link"],
    ["ada", "This is me (Ada)"],
    ["grace", "Grace"],
  ]);
  await choosePickerValue(picker, "grace");
  expect(onPairingPromptChange).toHaveBeenCalledWith({ linkProfileId: "grace" });
});

it("names the linked person and keeps approval visible when the link fails", () => {
  const profiles = [
    { id: "ada", displayName: "Ada", githubIdentity: null, emails: [], mergedInto: null },
  ] as never;
  const approved = {
    requestId: request.requestId,
    senderId: request.senderId,
    notification: "not-requested",
    commandOwnerBootstrap: "not-requested",
  } as const;
  expect(
    formatPairingApprovalNotice(
      { ...approved, identityLink: "linked" },
      pairingLinkLabel(profiles, "ada"),
    ),
  ).toBe("DM access approved. Linked to Ada.");
  expect(formatPairingApprovalNotice({ ...approved, identityLink: "linked-elsewhere" }, "")).toBe(
    "DM access approved. This sender is already linked to another person. Unlink it from that person first.",
  );
});
