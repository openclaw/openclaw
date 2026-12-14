import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { vi } from "vitest";
import { formatEd25519PublicKey } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { AccessHost } from "./access-host.ts";
import type { AccessParams } from "./access-location.ts";
import { PeoplePage } from "./people-page.tsx";
import type { Invite, MemberRecoveryUse, StatusResult } from "./types.ts";

export const disposers: Array<() => void> = [];

export function disposePages() {
  disposers
    .splice(0)
    .toReversed()
    .forEach((dispose) => dispose());
  document.body.replaceChildren();
}

export const pendingInvite: Invite = {
  inviteId: "inv-1",
  label: "member@example.test",
  role: "operator",
  audience: { kind: "email", value: "member@example.test" },
  createdAt: 1_800_000_000,
  expiresAt: 1_800_600_000,
  status: "pending",
  pending: {
    accountId: "acct-member",
    devicePub: formatEd25519PublicKey(new Uint8Array(32).fill(7)),
    peerKey: "iroh:member",
    requestedAt: 1_800_000_100,
    decideBy: 1_800_086_400,
    reported: { email: "member@example.test", displayName: "Mia", locationHint: "Falkenstein, DE" },
  },
};

export const recoveryUse: MemberRecoveryUse = {
  seq: 8,
  accountId: "acct-mira",
  memberName: "Mira <Example>",
  deviceLabel: "Firefox <Linux>",
  peerKey: `iroh:${"1".repeat(64)}`,
  peerFp: `fp:${"1".repeat(64)}`,
  usedAt: 1_800_000_000,
};

export function linked(overrides: Partial<StatusResult["link"]> = {}): StatusResult {
  return {
    status: { state: "on" },
    channel: "tunnel",
    owner: true,
    link: {
      linked: true,
      clawId: "claw-1",
      hostname: "studio-e61zr.crabd.xyz",
      rootPub: formatEd25519PublicKey(new Uint8Array(32).fill(9)),
      seq: 4,
      ownerDevices: [
        { devicePub: "ed25519:mine", label: "This browser", peerKeys: ["iroh:a"], cert: {} },
        { devicePub: "ed25519:old-laptop", label: "Old laptop", peerKeys: ["iroh:b"], cert: {} },
      ],
      roles: [
        {
          name: "operator",
          defined: true,
          sessions: "write",
          requiresSandbox: false,
          admin: false,
        },
        { name: "viewer", defined: true, sessions: "view", requiresSandbox: false, admin: false },
      ],
      members: [],
      invites: [pendingInvite],
      ...overrides,
    },
  };
}

export const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);

export function hostFor(statuses: StatusResult[], submitResult: unknown = {}) {
  let last: StatusResult | undefined;
  const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    if (method === "openclawId.status") {
      last = statuses.length > 1 ? statuses.shift() : statuses[0];
      return { ...last, link: { linked: last!.link.linked, hostname: last!.link.hostname } };
    }
    if (method === "openclawId.people") {
      return { link: last!.link };
    }
    return submitResult;
  });
  const subscribers = new Set<() => void>();
  const events = new Map<string, Set<(payload: unknown) => void>>();
  const controller = new AbortController();
  const connection = { connected: true, canAdmin: true, gatewayUrl: "wss://gateway.example.test" };
  const host = {
    redact: (text: string) => text.replace(/Bearer \S+/g, "Bearer [redacted]"),
    signal: controller.signal,
    connection,
    request,
    bindRequest: () => request,
    pageHref: (params: AccessParams = {}) =>
      `/console/access${Object.keys(params).length ? `?${new URLSearchParams(params)}` : ""}`,
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    onEvent: (event: string, listener: (payload: unknown) => void) => {
      const listeners = events.get(event) ?? new Set();
      events.set(event, listeners);
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sessions: {
      rows: [{ key: "agent:main:trip", derivedTitle: "Trip ideas" }],
      normalizeKey: (key: string) => key,
    },
  } as unknown as AccessHost;
  return {
    host,
    request,
    controller,
    subscribers,
    events,
    emit: (payload: unknown = {}) =>
      events.get("openclawId.people.changed")?.forEach((listener) => listener(payload)),
    connect: (connected: boolean) => {
      connection.connected = connected;
      subscribers.forEach((listener) => listener());
    },
  };
}

export const rolePicker = (container: HTMLElement) =>
  container.querySelector<HTMLSelectElement>('select[aria-label="Role"]');
export async function mountPage(
  statuses: StatusResult[],
  submitResult?: unknown,
  params: AccessParams = {},
) {
  const harness = hostFor(statuses, submitResult);
  const container = document.createElement("div");
  document.body.append(container);
  const [current, setCurrent] = createSignal(params);
  const dispose = render(() => <PeoplePage host={harness.host} params={current()} />, container);
  disposers.push(dispose);
  return {
    ...harness,
    container,
    dispose,
    update: (next: AccessParams) => {
      setCurrent(next);
      flush();
    },
  };
}
