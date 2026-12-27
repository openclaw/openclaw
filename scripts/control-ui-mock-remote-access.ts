import type { Membership } from "../ui/src/lib/openclaw-id/membership.ts";
import type {
  ControlUiMockGateway,
  ControlUiMockGatewayScenario,
} from "../ui/src/test-helpers/control-ui-e2e.ts";

type MembershipFixture = Omit<Membership, "nodes" | "invites"> & {
  nodes: { peerKey: string; nodeId: string; description: object; parentPeerKey?: string }[];
  invites: {
    inviteId: string;
    kind: "member" | "node";
    label: string;
    role?: string;
    expiresAtMs: number;
    pending?: { code: string; requestedAtMs: number; request: { peerKey: string; target: object } };
  }[];
};

export function installRemoteAccessMock(): void {
  const gateway = (window as Window & { openclawControlUiE2eGateway?: ControlUiMockGateway })
    .openclawControlUiE2eGateway;
  if (!gateway) {
    return;
  }
  const modes = {
    owner: "Owner",
    local: "Owner, on the claw’s computer",
    member: "Member",
    problems: "Owner, with problems",
    empty: "Owner, just set up",
  };
  const storageKey = "openclaw.mock.remote-access";
  const requested = new URLSearchParams(location.search).get("as");
  if (requested && requested in modes) {
    sessionStorage.setItem(storageKey, requested);
  }
  const mode = sessionStorage.getItem(storageKey) ?? "owner";
  const member = mode === "member";
  const now = Date.now();
  const hour = 3_600_000;
  const day = 24 * hour;
  const today = Math.floor(now / day) * day;
  const fail = (code: string, message: string) => ({
    __mockError: { code: "INVALID_REQUEST", message, details: { code } },
  });
  let made = 0;
  const id = (prefix: string) => `${prefix}-${++made}`;
  const riverDevices = [
    {
      peerKey: "river-laptop",
      label: "Firefox on Windows",
      enrolledAtMs: now - 40 * day,
      lastSeenAt: now - 2 * hour,
      approval: "owner" as const,
      runs: member ? [] : [{ runId: "run-1", sessionKey: "agent:main:main" }],
    },
    {
      peerKey: "river-phone",
      label: "Safari on iPhone",
      enrolledAtMs: now - 12 * day,
      lastSeenAt: now - day,
      approvedByPeerKey: "river-laptop",
    },
    {
      peerKey: "river-tablet",
      label: "Safari on iPad",
      enrolledAtMs: now - 6 * day,
      lastSeenAt: now - 5 * day,
      approvedByPeerKey: "river-phone",
    },
  ];
  const state: MembershipFixture = {
    revision: 7,
    digest: "head-7",
    hostname: "my-claw.example.com",
    clawId: "mock-claw",
    generation: "mock-generation",
    rootPin: "mock-pin",
    bindingDigest: "mock-binding",
    role: member ? "member" : "owner",
    accountId: member ? "account-river" : "account-owner",
    currentPeerKey: member ? "river-laptop" : mode === "local" ? undefined : "owner-mac",
    ownerDevices: member
      ? undefined
      : [
          {
            peerKey: "owner-mac",
            label: "Chrome on Mac",
            enrolledAtMs: now - 60 * day,
            lastSeenAt: now,
            connections: mode === "local" ? 0 : 1,
            approval: "kit" as const,
          },
          {
            peerKey: "owner-phone",
            label: "Safari on iPhone",
            enrolledAtMs: now - 30 * day,
            lastSeenAt: now - hour,
            approvedByPeerKey: "owner-mac",
          },
          {
            peerKey: "owner-old",
            label: "Edge on Windows",
            enrolledAtMs: now - 50 * day,
            lastSeenAt: now - 21 * day,
            approvedByPeerKey: "owner-phone",
          },
        ].slice(0, mode === "empty" ? 1 : 3),
    roles: member
      ? undefined
      : [
          { name: "viewer", defined: true, sessions: "view", admin: false, requiresSandbox: false },
          {
            name: "operator",
            defined: true,
            sessions: "write",
            admin: false,
            requiresSandbox: false,
          },
          {
            name: "guest",
            defined: true,
            sessions: "invited",
            maxInvitedAccess: "send",
            admin: false,
            requiresSandbox: true,
            sandbox:
              mode === "problems"
                ? {
                    ready: false,
                    reason: "image_missing",
                    backend: "docker",
                    image: "mock-sandbox",
                    doctorBuilds: true,
                  }
                : { ready: true },
            codeMode:
              mode === "problems"
                ? { ready: false, agents: [{ agentId: "main", reason: "node_executor" }] }
                : { ready: true },
          },
          { name: "admin", defined: true, sessions: "write", admin: true, requiresSandbox: false },
        ],
    existingProfiles: member ? [] : [{ id: "profile-kit", displayName: "Kit Marlow" }],
    members:
      mode === "empty"
        ? []
        : [
            {
              accountId: "account-river",
              displayName: "River Vale",
              email: "river@example.com",
              role: "operator",
              grantId: "grant-river",
              hasKit: true,
              approvedAt: Math.floor((now - 40 * day) / 1000),
              devices: riverDevices,
            },
            {
              accountId: "account-ash",
              displayName: "Ash Reed",
              email: "ash@example.com",
              role: mode === "problems" ? "contractor" : "guest",
              grantId: "grant-ash",
              hasKit: false,
              approvedAt: Math.floor((now - 9 * day) / 1000),
              devices: [
                {
                  peerKey: "ash-laptop",
                  label: "Chrome on Linux",
                  enrolledAtMs: now - 9 * day,
                  lastSeenAt: now - 3 * day,
                  approval: "owner" as const,
                },
              ],
            },
          ],
    nodes:
      member || mode === "empty"
        ? []
        : [
            {
              nodeId: "node-mac",
              peerKey: "node-mac",
              parentPeerKey: "owner-mac",
              description: { display_name: "Home Mac", platform: "macOS", commands: [], caps: [] },
            },
            {
              nodeId: "node-studio",
              peerKey: "node-studio",
              description: {
                display_name: "Studio workstation",
                platform: "Linux",
                commands: ["system.run"],
                caps: [],
              },
            },
          ],
    invites:
      member || mode === "empty"
        ? []
        : [
            {
              inviteId: "invite-wren",
              kind: "member",
              role: "viewer",
              label: "wren@example.com",
              expiresAtMs: today + 4 * day,
              pending: {
                code: "KDPA-7342",
                requestedAtMs: today,
                request: {
                  peerKey: "wren-phone",
                  target: { role: "member", accountId: "account-wren", label: "Chrome on Android" },
                },
              },
            },
            {
              inviteId: "invite-sam",
              kind: "member",
              role: "viewer",
              label: "sam@example.com",
              expiresAtMs: now + 5 * day,
            },
          ],
    recoveryUses:
      member || mode === "empty"
        ? []
        : [
            {
              seq: 1,
              accountId: "account-river",
              memberName: "River Vale",
              deviceLabel: "Safari on iPad",
              peerKey: "river-tablet",
              peerFp: "mock",
              usedAt: Math.floor((now - 6 * day) / 1000),
            },
          ],
  };
  let pendingDevice =
    mode === "owner" || member
      ? {
          operationId: "mock-device",
          role: member ? "member" : "owner",
          accountId: member ? "account-river" : "account-owner",
          code: "QMTX-4816",
          expiresAtMs: now + 9 * 60_000,
        }
      : null;
  const self = () => state.members.find((row) => row.accountId === state.accountId);
  const own = () => (member ? self()?.devices : state.ownerDevices) ?? [];
  const lists = () => [state.ownerDevices ?? [], ...state.members.map((row) => row.devices)];
  const withApproved = (
    devices: { peerKey: string; approvedByPeerKey?: string }[],
    key: string,
  ) => {
    const keys = new Set([key]);
    for (const parent of keys) {
      for (const device of devices) {
        if (device.approvedByPeerKey === parent) {
          keys.add(device.peerKey);
        }
      }
    }
    return keys;
  };
  const snapshot = () => {
    const copy = structuredClone(state);
    for (const list of [copy.ownerDevices ?? [], ...copy.members.map((row) => row.devices)]) {
      for (const device of list) {
        const removed = withApproved(list, device.peerKey);
        device.removable =
          !(copy.currentPeerKey && removed.has(copy.currentPeerKey)) &&
          !(list === copy.ownerDevices && removed.size === list.length);
      }
    }
    return copy;
  };
  const commit = () => {
    state.revision += 1;
    state.digest = `head-${state.revision}`;
  };
  const drop = <T>(rows: T[], keep: (row: T) => boolean) => {
    rows.splice(0, rows.length, ...rows.filter(keep));
  };
  gateway.setRequestHandler("openclawId.status", ({ respond }) =>
    respond({
      status: {
        state: "on",
        tunnel: { state: "connected", relayOnline: mode !== "problems" },
      },
      owner: !member,
      channel: mode === "local" || mode === "problems" ? "local_operator" : "tunnel",
      connection: member
        ? {
            kind: "member",
            accountId: "account-river",
            role: "operator",
            displayName: "River Vale",
          }
        : mode === "local" || mode === "problems"
          ? { kind: "local" }
          : { kind: "owner", ownerAccountId: "account-owner", deviceLabel: "Chrome on Mac" },
      link: { linked: true, version: 2, clawId: state.clawId, hostname: state.hostname },
      remoteAccessSetup: null,
      accountSignIn: null,
      services: { issuerUrl: null, discoveryUrl: null, loaderDomain: null },
    }),
  );
  gateway.setRequestHandler("openclawId.membership", ({ params, respond }) => {
    const input = params as Record<string, string | number | null> & { action: string };
    if (input.action === "list") {
      respond(snapshot());
      return;
    }
    if (input.revision !== state.revision || input.digest !== state.digest) {
      respond(fail("seq_conflict", "Membership changed"));
      return;
    }
    const invite = state.invites.find((row) => row.inviteId === input.inviteId);
    const target = state.members.find((row) => row.accountId === input.accountId);
    switch (input.action) {
      case "inviteMember": {
        const audience = (params as { audience: { value: string } }).audience;
        const inviteId = id("invite");
        state.invites.push({
          inviteId,
          kind: "member",
          role: String(input.role),
          label: audience.value,
          expiresAtMs: Number(input.expiresAtMs),
        });
        commit();
        respond({
          inviteId,
          url: `https://${state.hostname}/join#v=2&inviteId=${inviteId}&secret=made-up-secret`,
        });
        return;
      }
      case "inviteNode": {
        const inviteId = id("node-invite");
        state.invites.push({
          inviteId,
          kind: "node",
          label: String(input.label),
          expiresAtMs: Number(input.expiresAtMs),
        });
        commit();
        respond({
          inviteId,
          url: `openclaw-node://${state.hostname}/join#v=2&inviteId=${inviteId}`,
          version: "2026.12.18",
          discoveryUrl: null,
        });
        return;
      }
      case "approve":
        if (invite?.pending) {
          const { peerKey, target: joining } = invite.pending.request;
          const { accountId, label } = joining as { accountId: string; label: string };
          state.members.push({
            accountId,
            displayName: null,
            email: invite.label,
            role: invite.role ?? "viewer",
            grantId: id("grant"),
            hasKit: false,
            approvedAt: Math.floor(Date.now() / 1000),
            devices: [{ peerKey, label, enrolledAtMs: Date.now(), approval: "owner" }],
          });
        }
        drop(state.invites, (row) => row !== invite);
        break;
      case "deny":
      case "revokeInvite":
        drop(state.invites, (row) => row !== invite);
        break;
      case "removeMember":
        drop(state.members, (row) => row !== target);
        break;
      case "setRole":
        if (target) {
          target.role = String(input.role);
        }
        break;
      case "clearMemberKit":
        if (target) {
          target.hasKit = false;
        }
        break;
      case "setRecoveryKey": {
        const current = self();
        if (current) {
          current.hasKit = input.recoveryKey !== null;
        }
        break;
      }
      case "removeDevice":
        for (const list of lists()) {
          if (list.some((device) => device.peerKey === input.peerKey)) {
            const keys = withApproved(list, String(input.peerKey));
            drop(list, (device) => !keys.has(device.peerKey));
            drop(state.nodes, (node) => !node.parentPeerKey || !keys.has(node.parentPeerKey));
          }
        }
        break;
      case "removeNode":
        drop(state.nodes, (node) => node.peerKey !== input.peerKey);
        break;
      default:
        respond(fail("malformed", `Unknown action ${input.action}`));
        return;
    }
    commit();
    respond({ ok: true });
  });
  gateway.setRequestHandler("openclawId.enrollment.pending", ({ respond }) =>
    respond({ pending: pendingDevice }),
  );
  gateway.setRequestHandler("openclawId.enrollment.approve", ({ params, respond }) => {
    if (!(params as { deny?: boolean }).deny) {
      own().push({
        peerKey: id("new-device"),
        label: "Chrome on Android",
        enrolledAtMs: Date.now(),
        approvedByPeerKey: state.currentPeerKey,
      });
      commit();
    }
    pendingDevice = null;
    respond({ ok: true });
  });
  let resetState = "idle";
  gateway.setRequestHandler("openclawId.reset", ({ params, respond }) => {
    const approval = {
      requestId: "mock-reset",
      code: "HRWN-2095",
      approveUrl: `https://${state.hostname}/_loader/reset`,
      expiresAtMs: Date.now() + 10 * 60_000,
    };
    switch ((params as { action: string }).action) {
      case "preview":
        respond({
          impact: {
            hostname: state.hostname,
            members: state.members.length,
            ownerDevices: state.ownerDevices?.length ?? 0,
            memberDevices: state.members.reduce((sum, row) => sum + row.devices.length, 0),
            nodes: state.nodes.length,
            openInvites: state.invites.length,
            pendingApprovals: 0,
            scheduledWork: { suspended: 1, retained: 2 },
          },
        });
        return;
      case "start":
        resetState = "waiting_keys";
        respond(approval);
        return;
      case "cancel":
        resetState = "idle";
        respond({ cancelled: true });
        return;
      default:
        respond(resetState === "idle" ? { state: "idle" } : { state: resetState, ...approval });
    }
  });
  const open = window.open.bind(window);
  window.open = (url, target, features) => {
    if (!String(url).includes("member-kit")) {
      return open(url, target, features);
    }
    const frame = document.createElement("iframe");
    frame.hidden = true;
    document.body.append(frame);
    const reply = {
      type: "ocl-v2-member-kit",
      clawId: state.clawId,
      generation: state.generation,
      accountId: state.accountId,
      grantId: self()?.grantId,
      rootPin: state.rootPin,
      recoveryKey: "A".repeat(3456),
    };
    const script = frame.contentDocument!.createElement("script");
    script.textContent = `setTimeout(() => parent.postMessage(${JSON.stringify(reply)}, "*"), 700)`;
    frame.contentDocument!.body.append(script);
    return frame.contentWindow;
  };
  addEventListener("DOMContentLoaded", () => {
    const room = document.createElement("style");
    room.textContent = ".ocid-access { padding-bottom: 72px }";
    document.head.append(room);
    const control = document.createElement("label");
    control.style.cssText =
      "position:fixed;inset-inline-end:12px;bottom:12px;z-index:50;font:500 12px system-ui;padding:6px 10px;border-radius:99px;background:#20242a;color:#fff;box-shadow:0 2px 12px #0005";
    control.textContent = "Preview as ";
    const select = document.createElement("select");
    select.style.cssText = "font:inherit;color:inherit;background:#20242a;border:0;max-width:150px";
    for (const [value, label] of Object.entries(modes)) {
      select.add(new Option(label, value, value === mode, value === mode));
    }
    select.addEventListener("change", () => {
      sessionStorage.setItem(storageKey, select.value);
      location.assign("/access");
    });
    control.append(select);
    document.body.append(control);
  });
}

export function configureRemoteAccessScenario(scenario: ControlUiMockGatewayScenario): void {
  scenario.openclawIdEnabled = true;
  scenario.featureMethods = [
    ...(scenario.featureMethods ?? []),
    "openclawId.status",
    "openclawId.membership",
    "openclawId.enrollment.pending",
    "openclawId.enrollment.approve",
    "openclawId.reset",
  ];
}

export function remoteAccessMockInitScript(): string {
  return `(() => { const __name = (target) => target; (${installRemoteAccessMock.toString()})(); })();`;
}
