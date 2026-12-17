import type { UsersPrefsGetResult } from "../../../../packages/gateway-protocol/src/schema/users.ts";
import { openClawIdEmailDisplayName } from "../../../../src/shared/openclaw-id-email-display-name.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { hasEmbedderTransport } from "../../app/remote-ingress.ts";
import type { AuthenticatedUser } from "../../app/user-profile.ts";
import { getSafeLocalStorage } from "../../local-storage.ts";
import type { OpenClawIdStatusResult } from "./types.ts";

const MEMBER_WELCOME_ANSWERED_PREFERENCE_KEY = "ui.openclawId.memberWelcomeAnswered";
const ANSWERED_KEY_PREFIX = "openclaw.openclawId.memberWelcome.v1:";
const SETTLED_KEY = "openclaw.openclawId.memberWelcome.settled.v1";

type MemberWelcome = {
  accountId: string;
  email: string | null;
  currentName: string | null;
  inviter: string | null;
  hostname: string | null;
};

export type MemberWelcomeState =
  | { kind: "none" }
  | { kind: "pending" }
  | { kind: "due"; client: GatewayBrowserClient; self: AuthenticatedUser; welcome: MemberWelcome };

function memberWelcomeFor(status: OpenClawIdStatusResult): MemberWelcome | null {
  const member = status.connection;
  if (member?.kind !== "member") {
    return null;
  }
  const currentName = member.displayName?.trim() || null;
  if (
    currentName &&
    currentName !== openClawIdEmailDisplayName(member.email) &&
    currentName.toLowerCase() !== member.email?.trim().toLowerCase()
  ) {
    return null;
  }
  return {
    accountId: member.accountId,
    email: member.email,
    currentName,
    inviter: member.invitedBy?.name || member.invitedBy?.email || null,
    hostname: status.link.hostname ?? null,
  };
}

const owners = new WeakMap<ApplicationGateway, ReturnType<typeof createMemberWelcomeOwner>>();

export function memberWelcomeOwner(gateway: ApplicationGateway) {
  let owner = owners.get(gateway);
  if (!owner) {
    owner = createMemberWelcomeOwner(gateway);
    owners.set(gateway, owner);
  }
  return owner;
}

function remember(write: (storage: Storage) => void): void {
  try {
    const storage = getSafeLocalStorage();
    if (storage) {
      write(storage);
    }
  } catch {}
}

async function answeredInProfile(client: GatewayBrowserClient): Promise<boolean> {
  try {
    const result = await client.request<UsersPrefsGetResult>("users.prefs.get", {
      keys: [MEMBER_WELCOME_ANSWERED_PREFERENCE_KEY],
    });
    return (
      result.status === "ok" && result.entries[MEMBER_WELCOME_ANSWERED_PREFERENCE_KEY] === true
    );
  } catch {
    return false;
  }
}

function createMemberWelcomeOwner(gateway: ApplicationGateway) {
  const storage = getSafeLocalStorage();
  const listeners = new Set<() => void>();
  let client: GatewayBrowserClient | null = null;
  let stop: (() => void) | undefined;
  let state: MemberWelcomeState =
    hasEmbedderTransport() && !storage?.getItem(SETTLED_KEY)
      ? { kind: "pending" }
      : { kind: "none" };
  const publish = (next: MemberWelcomeState) => {
    state = next;
    remember((store) =>
      next.kind === "due" ? store.removeItem(SETTLED_KEY) : store.setItem(SETTLED_KEY, "1"),
    );
    listeners.forEach((listener) => listener());
  };
  const resolveSelf = async (): Promise<AuthenticatedUser | null> => {
    if (!gateway.snapshot.selfUser) {
      await gateway.loadSelfProfile();
    }
    return gateway.snapshot.selfUser ?? null;
  };
  const reconcile = () => {
    const snapshot = gateway.snapshot;
    const next = snapshot.phase === "connected" ? snapshot.client : null;
    if (!next) {
      if (state.kind !== "due") {
        client = null;
      }
      return;
    }
    if (next === client) {
      return;
    }
    client = next;
    void next
      .request<OpenClawIdStatusResult>("openclawId.status", {})
      .then(async (status) => {
        const welcome = memberWelcomeFor(status);
        const pending =
          welcome !== null &&
          !storage?.getItem(ANSWERED_KEY_PREFIX + welcome.accountId) &&
          !(await answeredInProfile(next));
        const self = pending ? await resolveSelf() : null;
        if (client === next) {
          publish(
            pending && self ? { kind: "due", client: next, self, welcome } : { kind: "none" },
          );
        }
      })
      .catch(() => {
        if (client === next) {
          state = { kind: "none" };
          listeners.forEach((listener) => listener());
        }
      });
  };
  return {
    get state() {
      return state;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stop = gateway.subscribe(reconcile);
        reconcile();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stop?.();
          stop = undefined;
        }
      };
    },
    answer() {
      if (state.kind === "due") {
        const { client: answering, welcome } = state;
        publish({ kind: "none" });
        remember((store) => store.setItem(ANSWERED_KEY_PREFIX + welcome.accountId, "1"));
        void answering
          .request("users.prefs.set", {
            entries: { [MEMBER_WELCOME_ANSWERED_PREFERENCE_KEY]: true },
          })
          .catch(() => {});
      }
    },
  };
}

export function landDueMemberOnNewSession(
  gateway: ApplicationGateway,
  options: { isDefaultLanding: () => Promise<boolean>; openNewSession: () => void },
) {
  const owner = memberWelcomeOwner(gateway);
  let landed = false;
  const land = () => {
    if (landed || owner.state.kind !== "due") {
      return;
    }
    landed = true;
    void options
      .isDefaultLanding()
      .then((isDefault) => {
        if (isDefault && owner.state.kind === "due") {
          options.openNewSession();
        }
      })
      .catch(() => {});
  };
  const stop = owner.subscribe(land);
  land();
  return stop;
}
