import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { vi } from "vitest";
import { formatEd25519PublicKey } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import type { AccessHost } from "./access-host.ts";
import type { AccessParams } from "./access-location.ts";
import { PeoplePage } from "./people-page.tsx";
import type { Invite, MemberRecoveryUse, StatusResult } from "./types.ts";

export const disposers: Array<() => void> = [];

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
      rootPub: "ed25519:root",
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

export const link = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll("a")].find((node) => node.textContent?.includes(name));

/** Mounts the page with links and Back working, as the route does. */
export function mountRouted(host: AccessHost, params: AccessParams = {}) {
  const [current, setCurrent] = createSignal(params);
  Object.assign(host, { navigate: (next: AccessParams) => setCurrent(next) });
  const { container } = mountSolid(() => <PeoplePage host={host} params={current()} />);
  const open = async (name: string) => {
    await waitForSolid(() => {
      if (!link(container, name)) {
        throw new Error(`No link named ${name}`);
      }
    });
    link(container, name)!.click();
    flush();
  };
  return { container, open, params: current };
}

export function hostFor(statuses: StatusResult[], submitResult: unknown = {}) {
  let last: StatusResult | undefined;
  const request = vi.fn(async (method: string) => {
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
  const connection = { connected: true, canAdmin: true };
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
    agents: { defaultId: "main", selectedId: "main", loadIdentities: () => {} },
  } as unknown as AccessHost;
  return {
    host,
    request,
    controller,
    subscribers,
    events,
    emit: () => events.get("openclawId.people.changed")?.forEach((listener) => listener({})),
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
