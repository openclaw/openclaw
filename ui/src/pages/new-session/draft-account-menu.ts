import type { ChatAccountSelection, UserModelAccount } from "@openclaw/gateway-protocol";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import type {
  ModelAuthStatusProfile,
  ModelAuthStatusResult,
  ModelCatalogEntry,
} from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorAdminAccess, hasOperatorWriteAccess } from "../../app/operator-access.ts";
import { normalizeChatModelProviderId } from "../../lib/chat/model-ref.ts";
import {
  invalidateModelAuthStatusRequests,
  modelAuthEventInvalidates,
} from "../../lib/model-auth-request-state.ts";
import { isOAuthRefreshPending, loadModelAuthStatus } from "../../lib/model-auth.ts";
import {
  renderChatModelAccountControl,
  type ChatModelAccountSection,
} from "../chat/components/chat-model-account-control.ts";
import { isDraftAccountModelAvailable, type NewSessionModelMetadata } from "./model-target.ts";

type DraftSharedPin = { authProfileId: string; provider: string; model: string };

/** The draft's account menu only reacts to the shared profile facts it actually renders. */
function authStatusSignature(result: ModelAuthStatusResult | null): string {
  return JSON.stringify(
    (result?.providers ?? []).map((provider) => [
      provider.provider,
      (provider.profiles ?? []).map((profile) => [
        profile.profileId,
        profile.type,
        profile.status,
        profile.email,
        profile.displayName,
      ]),
    ]),
  );
}

/**
 * The New session draft's shared-profile facts: the agent-scoped `models.authStatus`
 * the Account menu lists from, and the `model@profile` pin the first turn carries.
 * A shared pin needs no personal preview scope, so the draft reads no scoped catalog
 * for it. The owner publishes the facts; the draft control keeps the selection intent.
 */
export class DraftSharedProfileOwner {
  private authStatus: ModelAuthStatusResult | null = null;
  /** Whether the last read confirmed the provider's profiles; unknown never retires a pin. */
  private factsKnown = false;
  private signature = "unknown:[]";
  private generation = 0;
  private menuUsed = false;
  private requestedAgentId: string | undefined;
  private pin: DraftSharedPin | undefined;
  // The menu compares selection identity, so an unchanged pin must keep its object.
  private selectionCache: { pin: DraftSharedPin; value: ChatAccountSelection } | undefined;
  private follower: { client: GatewayBrowserClient; agentId: string } | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly handlers: { notify: () => void; onChoose: () => void }) {}

  /** The auth facts the menu renders; null before a read or after one failed. */
  result() {
    return this.authStatus;
  }

  hasPin() {
    return this.pin !== undefined;
  }

  /**
   * The draft's account choice while a shared profile is pinned. The value keeps its
   * identity across renders so the account menu does not read an unchanged pin as a
   * new selection (which would collapse it).
   */
  selection(): ChatAccountSelection | undefined {
    if (!this.pin) {
      this.selectionCache = undefined;
      return undefined;
    }
    if (this.selectionCache?.pin !== this.pin) {
      this.selectionCache = {
        pin: this.pin,
        value: {
          kind: "shared",
          label: this.pin.authProfileId,
          authProfileId: this.pin.authProfileId,
          source: "user",
        },
      };
    }
    return this.selectionCache.value;
  }

  /** The model the pinned profile runs; undefined while no shared profile is pinned. */
  pinModel(): string | undefined {
    return this.pin?.model;
  }

  /** `model@profile` for the first turn while a shared profile is pinned. */
  pinSubmission(): string | undefined {
    return this.pin ? `${this.pin.model}@${this.pin.authProfileId}` : undefined;
  }

  /**
   * Follows the connection's auth facts so a menu the operator has used cannot keep rows
   * the app already retired, and re-reads them when the draft's scope changed.
   */
  syncScope(
    client: GatewayBrowserClient | null | undefined,
    agentId: string,
    subscribeEvents: ((listener: (event: GatewayEventFrame) => void) => () => void) | undefined,
  ) {
    this.follow(client, agentId, subscribeEvents);
    if (this.menuUsed && this.requestedAgentId !== agentId) {
      this.load(client, agentId, true);
    }
  }

  private follow(
    client: GatewayBrowserClient | null | undefined,
    agentId: string,
    subscribeEvents: ((listener: (event: GatewayEventFrame) => void) => () => void) | undefined,
  ) {
    if (!client || !agentId || !subscribeEvents) {
      return;
    }
    if (this.follower?.client === client && this.follower.agentId === agentId) {
      return;
    }
    this.unfollow();
    this.follower = { client, agentId };
    this.unsubscribe = subscribeEvents((event) => {
      if (this.menuUsed && modelAuthEventInvalidates(event, agentId)) {
        this.load(client, agentId, true);
      }
    });
  }

  private unfollow() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.follower = undefined;
  }

  /**
   * Retire the connection's auth facts and the pin that depends on them; an in-flight
   * read settles past its generation.
   */
  clearAuth() {
    this.unfollow();
    this.generation += 1;
    this.requestedAgentId = undefined;
    this.clearPin();
    this.publish(null);
  }

  /** Retire every fact of a finished draft. */
  reset() {
    this.clearAuth();
    this.menuUsed = false;
    this.pin = undefined;
  }

  clearPin() {
    if (!this.pin) {
      return false;
    }
    this.pin = undefined;
    return true;
  }

  /**
   * Reads the selected agent's auth status for the menu, from the same connection-owned
   * request the chat account menu uses, so a draft adds no second read of its own.
   * A scope change (new agent or identity) retires those facts and reads again; ordinary
   * reopens share the connection's read, which the app invalidates on credential changes.
   */
  load(client: GatewayBrowserClient | null | undefined, agentId: string, refresh = false) {
    if (!client || !agentId) {
      return;
    }
    this.menuUsed = true;
    this.requestedAgentId = agentId;
    if (refresh) {
      invalidateModelAuthStatusRequests(client, agentId);
      // The retired facts must not stay selectable while the replacement is in flight,
      // and until it lands they are unknown rather than absent.
      this.publish(null);
    }
    const generation = ++this.generation;
    void loadModelAuthStatus(client, { agentId }).then(
      (result) => {
        if (generation !== this.generation) {
          return;
        }
        this.publish(result);
      },
      () => {
        if (generation !== this.generation) {
          return;
        }
        this.publish(null);
      },
    );
  }

  /**
   * Publishes what the last read established. An indeterminate or unavailable result says
   * nothing about the listed profiles, so it never retires the pin; only a completed read
   * that no longer lists a usable profile does. The state itself is part of the digest, so
   * a transition between known and unknown always publishes.
   */
  private publish(result: ModelAuthStatusResult | null | undefined) {
    const known = Boolean(result) && !result?.unavailable && Array.isArray(result?.providers);
    this.authStatus = known ? (result as ModelAuthStatusResult) : null;
    this.factsKnown = known;
    // Only a completed read that no longer lists the profile retires it.
    if (known && this.pin && this.pinnedProfileState() === "missing") {
      this.clearPin();
    }
    const signature = `${known ? "known" : "unknown"}:${authStatusSignature(this.authStatus)}`;
    if (signature === this.signature) {
      return;
    }
    this.signature = signature;
    this.handlers.notify();
  }

  /**
   * True while a pin is held but its usability is not confirmed: the read itself was
   * indeterminate, or the pinned profile sits in a state a refresh claim may still settle.
   */
  pinFactsUnknown(): boolean {
    if (!this.pin) {
      return false;
    }
    return !this.factsKnown || this.pinnedProfileState() === "indeterminate";
  }

  private pinnedProfileState(): ProfileState {
    return this.profileState(this.pin?.authProfileId);
  }

  /**
   * What the draft can conclude about one listed profile. Absence from a completed read is
   * the only proof of removal: the listed payload carries no refresh-credential flag
   * (`models-auth-status.types.ts` projects `profileId|type|status|reasonCode|source`), so
   * an unhealthy status only means the auth owner could not confirm the grant. It reports
   * `missing` for an OAuth grant it cannot date while access and refresh are stored
   * (`auth-health.ts:93-107`, `resolveOAuthStatus`; `credential-state.ts:110-115`). Such a
   * profile stays pinned: the row is withheld and the send waits, instead of telling the
   * operator an account they still own is gone.
   */
  private profileState(authProfileId: string | undefined): ProfileState {
    if (!authProfileId) {
      return "missing";
    }
    const profile = this.authStatus?.providers
      .flatMap((provider) => provider.profiles)
      .find((candidate) => candidate.profileId === authProfileId);
    if (!profile) {
      return "missing";
    }
    return isConfirmedUsableProfile(profile) ? "ready" : "indeterminate";
  }

  /** The provider of a profile the menu may offer and the draft may pin. */
  private readyProfileProvider(authProfileId: string): string | undefined {
    if (this.profileState(authProfileId) !== "ready") {
      return undefined;
    }
    return this.authStatus?.providers.find((candidate) =>
      candidate.profiles.some((profile) => profile.profileId === authProfileId),
    )?.provider;
  }

  /** Records a listed shared profile as the draft's pin; false when nothing identifies it. */
  choose(authProfileId: string, model: string): boolean {
    const provider = this.readyProfileProvider(authProfileId);
    if (!provider || !model) {
      return false;
    }
    this.pin = {
      authProfileId,
      provider: normalizeChatModelProviderId(provider),
      // The menu shows the model the first turn would run; the pin carries it.
      model,
    };
    this.handlers.onChoose();
    this.handlers.notify();
    return true;
  }
}

type OperatorAuth = Parameters<typeof hasOperatorAdminAccess>[0];

/**
 * Renders the draft's Account menu with the wiring the chat already uses. Administrators
 * see the provider's shared profiles; choosing one pins `model@profile` without a
 * personal preview scope. The owner answers for the draft's live selection, so a stale
 * menu cannot claim a newer choice.
 */
export function renderDraftAccountSection(params: {
  owner: object;
  client: GatewayBrowserClient | null | undefined;
  shared: DraftSharedProfileOwner;
  auth: OperatorAuth;
  sending: boolean;
  selfUser: boolean;
  liveSelection: () => ChatAccountSelection | undefined;
  ownsMetadata: () => boolean;
  chooseAutomatic: boolean;
  onSelectAccount: (account: UserModelAccount, model: string) => Promise<boolean>;
  onChooseAutomatic: () => void;
  onLoadAuth: () => void;
  navigate?: ApplicationContext["navigate"];
}): (model: string) => ChatModelAccountSection | undefined {
  const selection = params.liveSelection();
  const admin = hasOperatorAdminAccess(params.auth);
  // Staleness is the catalog selection's, never the pin's: a fresh pin is the operator's
  // own choice, and the owner keeps an unchanged pin's selection identity stable.
  const ownsSelection = () => params.ownsMetadata() && params.liveSelection() === selection;
  return (model) =>
    renderChatModelAccountControl({
      owner: params.owner,
      client: params.client,
      modelAuthStatusResult: params.shared.result(),
      selection:
        ownsSelection() && params.selfUser ? (params.shared.selection() ?? selection) : undefined,
      model,
      disabled: params.sending || !model || !hasOperatorWriteAccess(params.auth),
      ownsSelection,
      // The menu lands the agent's shared profiles when it opens, like the chat read.
      onOpen: () => {
        if (admin && ownsSelection()) {
          params.onLoadAuth();
        }
      },
      onSelect: (account) =>
        ownsSelection() ? params.onSelectAccount(account, model) : Promise.resolve(false),
      showSharedProfiles: admin,
      onSelectShared: (authProfileId) =>
        ownsSelection()
          ? Promise.resolve(params.shared.choose(authProfileId, model))
          : Promise.resolve(false),
      onAutomatic: params.chooseAutomatic ? params.onChooseAutomatic : undefined,
      navigate: params.navigate,
    });
}

type DraftPersonalPin = { authProfileId: string; provider: string; model: string };

/** What the draft can conclude about one listed shared profile. */
type ProfileState = "ready" | "missing" | "indeterminate";

/**
 * Health that confirms the listed grant is usable now. Everything else — `expired`, a
 * pending OAuth refresh claim, a stored grant the owner cannot date — is a transition.
 */
function isConfirmedUsableProfile(profile: ModelAuthStatusProfile): boolean {
  return (
    !isOAuthRefreshPending(profile) &&
    (profile.status === "ok" || profile.status === "static" || profile.status === "expiring")
  );
}

/**
 * The draft's personal-account preview: the chosen account, its model, and the preview
 * readiness gate. A draft carries at most one of this and a shared pin.
 */
export class DraftPersonalAccount {
  private pin: DraftPersonalPin | undefined;

  hasPin() {
    return this.pin !== undefined;
  }

  model() {
    return this.pin?.model;
  }

  provider() {
    return this.pin?.provider;
  }

  authProfileId() {
    return this.pin?.authProfileId;
  }

  clear() {
    if (!this.pin) {
      return false;
    }
    this.pin = undefined;
    return true;
  }

  /** `model@profile` for the first turn while a personal preview is active. */
  submission() {
    return this.pin ? `${this.pin.model}@${this.pin.authProfileId}` : undefined;
  }

  begin(account: Pick<UserModelAccount, "authProfileId" | "provider">, model: string) {
    this.pin = { authProfileId: account.authProfileId, provider: account.provider, model };
  }

  setModel(model: string) {
    if (this.pin) {
      this.pin = { ...this.pin, model };
    }
  }

  /** The Gateway must confirm this account and an eligible model before sending. */
  ready(params: {
    metadata: NewSessionModelMetadata;
    catalog: ModelCatalogEntry[];
    agentRuntime: string | undefined;
    ownsMetadata: boolean;
    metadataPending: boolean;
  }) {
    if (!this.pin) {
      return true;
    }
    const { metadata } = params;
    const selection = metadata.accountSelection;
    if (
      !params.ownsMetadata ||
      params.metadataPending ||
      metadata.status !== "ready" ||
      selection?.kind !== "personal" ||
      selection.authProfileId !== this.pin.authProfileId
    ) {
      return false;
    }
    return isDraftAccountModelAvailable(this.pin, params.catalog, params.agentRuntime);
  }
}
