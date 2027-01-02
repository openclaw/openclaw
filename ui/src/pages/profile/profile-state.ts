import type {
  UserProfile,
  UsersSelfProfile,
  UsersSetAvatarResult,
  UsersSetDisplayNameResult,
} from "../../../../packages/gateway-protocol/src/index.ts";
import {
  GATEWAY_OWNER_PROFILE_ID,
  GIT_COAUTHOR_PREFERENCE_KEY,
  PR_ATTRIBUTION_PREFERENCE_KEY,
  isGitCoauthorCreditEnabled,
} from "../../../../packages/gateway-protocol/src/index.ts";
import {
  normalizeGitCoauthorOrganizationIdentity,
  GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY,
  type GitCoauthorOrganizationIdentity,
} from "../../../../packages/gateway-protocol/src/schema/git-coauthor-identity.ts";
import { userProfileDisplayName } from "../../../../src/shared/user-profile-display-name.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context-types.ts";
import {
  claimControlUiAppOpen,
  claimControlUiSettingsOpen,
  classifyControlUiErrorOutcome,
  type ControlUiInteractionHandle,
} from "../../app/interaction-timing.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import {
  invalidateUserPreferences,
  readCachedUserPreferences,
  saveUserPreferences,
} from "../../app/user-prefs-cache.ts";
import type { AuthenticatedUser } from "../../app/user-profile.ts";
import { resolveCurrentSelfUser } from "../../app/user-profile.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { assertUploadsEnabled } from "../../lib/uploads.ts";
import { processProfileAvatar, ProfileAvatarError } from "./avatar-processing.ts";
import type { ModelAccountsTargetSource } from "./model-accounts-state.ts";
import { userProfileAvatarUrl } from "./profile-avatar-url.ts";

export type IdentityChange =
  | { kind: "display-name" }
  | { kind: "avatar"; file: File }
  | { kind: "git-coauthor" | "pr-attribution"; enabled: boolean };

export class ProfileState {
  private publishTarget?: () => void;
  private refreshAccounts?: () => void;
  readonly modelAccountsTarget: ModelAccountsTargetSource = {
    read: () => ({
      gateway: this.context.gateway.snapshot,
      identityId: this.selfUser?.id ?? null,
      profileId: this.ownProfile?.id ?? null,
      reconnect: new URLSearchParams(this.context.router.getState().location.search).get(
        "reconnect",
      ),
    }),
    subscribe: (listener) => {
      this.publishTarget = listener;
      return () => {
        this.publishTarget = undefined;
      };
    },
    subscribeRefresh: (listener) => {
      this.refreshAccounts = listener;
      return () => {
        this.refreshAccounts = undefined;
      };
    },
  };
  selfUser: AuthenticatedUser | null = null;
  ownProfile: UsersSelfProfile | null = null;
  displayName = "";
  gitCoauthorEnabled = true;
  gitCoauthorOrganization: GitCoauthorOrganizationIdentity | undefined;
  prAttributionEnabled = false;
  identityLoading = false;
  private identityRefreshPending = false;
  identityBusy: IdentityChange["kind"] | null = null;
  avatarPreview: string | null = null;
  identityError: string | null = null;
  attributionError: string | null = null;
  private identityReadError: string | null = null;
  private attributionReadError: string | null = null;

  get identityFeedback() {
    return [this.identityError, this.identityReadError].filter(Boolean).join(" ") || null;
  }
  get attributionFeedback() {
    return [this.attributionError, this.attributionReadError].filter(Boolean).join(" ") || null;
  }

  client: GatewayBrowserClient | null = null;
  connected = false;
  identityReady = false;
  connecting = false;
  canRead = false;
  canWrite = false;
  connectionScopes: readonly string[] | null = null;
  identityRequestId = 0;
  identityScope = {};
  presentationLifetime = Promise.withResolvers<void>();
  private pendingAppOpenTiming: ControlUiInteractionHandle | null = null;
  identityReceipt: { result: Promise<void> | undefined } = { result: Promise.resolve() };
  hello: ApplicationGatewaySnapshot["hello"] | undefined;

  constructor(
    readonly context: ApplicationContext,
    private readonly invalidate: () => void,
  ) {}
  publish() {
    this.invalidate();
    this.publishTarget?.();
  }
  retirePresentation() {
    this.presentationLifetime.resolve();
    this.presentationLifetime = Promise.withResolvers<void>();
  }
  private cancelPendingAppOpen() {
    this.pendingAppOpenTiming?.cancel();
    this.pendingAppOpenTiming = null;
  }
  private finishPendingAppOpen(outcome: "ok" | "error" | "timeout") {
    const timing = this.pendingAppOpenTiming;
    this.pendingAppOpenTiming = null;
    timing?.finish(outcome);
  }
  private finishSettledOpenTimings() {
    const settingsTiming = claimControlUiSettingsOpen();
    if (settingsTiming) {
      settingsTiming.finish("ok");
    } else if (this.pendingAppOpenTiming) {
      this.finishPendingAppOpen("ok");
    } else {
      claimControlUiAppOpen()?.finish("ok");
    }
  }
  dispose() {
    this.publishTarget = undefined;
    this.cancelPendingAppOpen();
    this.retirePresentation();
    this.identityRequestId += 1;
    this.client = null;
    this.connected = false;
    this.identityReady = false;
  }
  applyGatewaySnapshot(snapshot: ApplicationGatewaySnapshot) {
    const clientChanged = snapshot.client !== this.client;
    const nextConnected = snapshot.phase === "connected";
    const identityReady = nextConnected && snapshot.selfUser !== undefined;
    const nextCanRead = hasOperatorSelfReadAccess(snapshot.hello?.auth ?? null);
    const nextCanWrite = nextConnected && nextCanRead;
    const connectionChanged =
      nextConnected !== this.connected ||
      identityReady !== this.identityReady ||
      (nextConnected && this.hello !== snapshot.hello);
    const nextSelfUser = identityReady
      ? resolveCurrentSelfUser({ snapshotUser: snapshot.selfUser })
      : clientChanged
        ? null
        : this.selfUser;
    const selfProfileChanged =
      nextSelfUser?.id !== this.selfUser?.id ||
      nextSelfUser?.identity?.id !== this.selfUser?.identity?.id;
    const readAccessLost = nextConnected && this.canRead && !nextCanRead;
    const identitySourceChanged = clientChanged || selfProfileChanged || readAccessLost;
    this.client = snapshot.client;
    this.connected = nextConnected;
    this.identityReady = identityReady;
    this.hello = snapshot.hello;
    this.connecting = snapshot.phase === "connecting" || snapshot.phase === "reconnecting";
    this.canRead = nextConnected ? nextCanRead : clientChanged ? false : this.canRead;
    this.canWrite = nextCanWrite && identityReady;
    this.connectionScopes =
      nextConnected || clientChanged
        ? (snapshot.hello?.auth?.scopes ?? null)
        : this.connectionScopes;
    this.selfUser = nextSelfUser;
    if (identitySourceChanged || connectionChanged) {
      this.cancelPendingAppOpen();
      this.retirePresentation();
      this.identityRequestId += 1;
      this.identityScope = {};
      this.identityReceipt = { result: this.ownProfile ? undefined : Promise.resolve() };
      this.identityLoading = false;
      this.identityBusy = null;
      this.avatarPreview = null;
      this.identityError = null;
      this.attributionError = null;
      this.identityReadError = null;
      this.attributionReadError = null;
    }
    let hydratedFromCache = false;
    if (identitySourceChanged) {
      const cachedProfile =
        identityReady && snapshot.client && this.canRead
          ? (this.context.gateway.readSelfProfile?.() ?? null)
          : null;
      this.ownProfile = cachedProfile;
      this.displayName = cachedProfile?.displayName ?? "";
      this.gitCoauthorEnabled = true;
      this.gitCoauthorOrganization = undefined;
      this.prAttributionEnabled = false;
      if (cachedProfile && snapshot.client) {
        const cachedPrefs = readCachedUserPreferences(
          snapshot.client,
          cachedProfile.id,
          this.preferenceKeysForProfile(cachedProfile.id),
        );
        if (cachedPrefs) {
          this.applyLoadedPreferences(cachedProfile, cachedPrefs);
          hydratedFromCache = true;
        }
      }
    } else if (connectionChanged && this.ownProfile?.ssoEmail) {
      this.ownProfile = { ...this.ownProfile, ssoEmail: undefined };
    }
    this.publish();
    if (!identityReady || !snapshot.client) {
      return;
    }
    if (hydratedFromCache) {
      this.finishSettledOpenTimings();
    } else if (identitySourceChanged || connectionChanged) {
      this.loadIdentity();
    }
    void this.context.agents.ensureList().then((list) => {
      if (list) {
        void this.context.agentIdentity.ensure([list.defaultId]);
      }
    });
  }

  refreshPublishedIdentity() {
    if (this.client) {
      invalidateUserPreferences(this.client);
    }
    if (this.identityBusy) {
      this.identityRefreshPending = true;
      return;
    }
    this.identityRequestId += 1;
    this.identityLoading = false;
    this.loadIdentity();
  }

  loadIdentity() {
    const client = this.client;
    if (!client || !this.identityReady || !this.canRead || this.identityLoading) {
      if (this.connected && (!this.canRead || this.ownProfile !== null)) {
        this.finishSettledOpenTimings();
      }
      return;
    }
    this.identityRefreshPending = false;
    const requestId = ++this.identityRequestId;
    const currentProfile = this.ownProfile;
    const displayNameDraft = this.displayName;
    const hasUnsavedDisplayName =
      currentProfile !== null && displayNameDraft.trim() !== (currentProfile.displayName ?? "");
    this.identityLoading = true;
    this.identityReadError = null;
    this.attributionReadError = null;
    const result = this.readIdentity(client, requestId, hasUnsavedDisplayName, displayNameDraft);
    this.identityReceipt = { result };
    this.publish();
  }

  private async readIdentity(
    client: GatewayBrowserClient,
    requestId: number,
    hasUnsavedDisplayName: boolean,
    displayNameDraft: string,
  ) {
    let profileLoaded = false;
    let settingsOutcome: "ok" | "error" | "timeout" = "ok";
    const settingsTiming = claimControlUiSettingsOpen();
    if (!settingsTiming && !this.pendingAppOpenTiming) {
      this.pendingAppOpenTiming = claimControlUiAppOpen();
    }
    try {
      const profile = await this.context.gateway.loadSelfProfile();
      if (requestId !== this.identityRequestId) {
        return;
      }
      this.ownProfile = profile;
      if (!profile) {
        return;
      }
      profileLoaded = true;
      this.displayName = hasUnsavedDisplayName ? displayNameDraft : (profile.displayName ?? "");
      this.gitCoauthorEnabled = true;
      this.prAttributionEnabled = false;
      this.publish();
      this.finishPendingAppOpen("ok");
      const { loadUserPreferences } = await import("../../app/user-prefs-request.ts");
      if (requestId !== this.identityRequestId) {
        return;
      }
      const preferences = await loadUserPreferences(client, profile.id, {
        keys: this.preferenceKeysForProfile(profile.id),
      });
      if (requestId !== this.identityRequestId) {
        return;
      }
      this.applyLoadedPreferences(profile, preferences);
    } catch (error) {
      if (requestId === this.identityRequestId) {
        settingsOutcome = classifyControlUiErrorOutcome(error) ?? "error";
        const message = formatUiError(error, t("profilePage.identity.profileUnavailable"));
        if (profileLoaded) {
          this.attributionReadError = message;
        } else {
          this.identityReadError = message;
        }
      }
    } finally {
      if (requestId === this.identityRequestId) {
        this.identityLoading = false;
        this.publish();
        settingsTiming?.finish(settingsOutcome);
        this.finishPendingAppOpen(settingsOutcome);
      } else {
        settingsTiming?.cancel();
      }
    }
  }

  private preferenceKeysForProfile(profileId: string): string[] {
    return profileId === GATEWAY_OWNER_PROFILE_ID
      ? [PR_ATTRIBUTION_PREFERENCE_KEY]
      : [
          GIT_COAUTHOR_PREFERENCE_KEY,
          PR_ATTRIBUTION_PREFERENCE_KEY,
          GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY,
        ];
  }

  private applyLoadedPreferences(
    profile: UsersSelfProfile,
    preferences: { status: string; entries?: Record<string, unknown> },
  ) {
    const entries = preferences.status === "ok" && preferences.entries ? preferences.entries : {};
    this.gitCoauthorOrganization = normalizeGitCoauthorOrganizationIdentity(
      entries[GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY],
    );
    const consent = entries[GIT_COAUTHOR_PREFERENCE_KEY];
    this.gitCoauthorEnabled =
      profile.id !== GATEWAY_OWNER_PROFILE_ID &&
      preferences.status === "ok" &&
      this.gitCoauthorAvailable &&
      (this.gitCoauthorOrganization ? consent === true : isGitCoauthorCreditEnabled(consent));
    this.prAttributionEnabled =
      preferences.status === "ok" && entries[PR_ATTRIBUTION_PREFERENCE_KEY] === true;
  }

  get gitCoauthorIdentity() {
    return this.gitCoauthorOrganization ?? this.ownProfile?.gitCoauthorIdentity;
  }

  get gitCoauthorAvailable() {
    return Boolean(this.gitCoauthorOrganization || this.ownProfile?.gitCoauthorAvailable !== false);
  }

  private retainSelfProfileDetails(profile: UserProfile): UsersSelfProfile {
    return this.ownProfile?.id === profile.id
      ? {
          ...profile,
          gitCoauthorAvailable:
            profile.gitCoauthorAvailable ?? this.ownProfile.gitCoauthorAvailable,
          gitCoauthorIdentity: profile.gitCoauthorIdentity ?? this.ownProfile.gitCoauthorIdentity,
          ssoEmail: this.ownProfile.ssoEmail,
        }
      : profile;
  }

  async saveIdentity(change: IdentityChange) {
    const client = this.client;
    const profile = this.ownProfile;
    if (
      !client ||
      !profile ||
      !this.canWrite ||
      (change.kind === "git-coauthor" && !this.gitCoauthorAvailable) ||
      (change.kind === "git-coauthor" && profile.id === GATEWAY_OWNER_PROFILE_ID)
    ) {
      return;
    }
    if (this.identityBusy || this.identityLoading) {
      if (change.kind === "avatar") {
        this.identityError = t("profilePage.identity.avatarErrors.busy");
        this.publish();
      }
      return;
    }
    this.identityBusy = change.kind;
    this.identityError = null;
    this.attributionError = null;
    this.publish();
    const identityRequestId = this.identityRequestId;
    const isCurrent = () => client === this.client && identityRequestId === this.identityRequestId;
    try {
      switch (change.kind) {
        case "display-name": {
          const result = await client.request<UsersSetDisplayNameResult>("users.setDisplayName", {
            profileId: profile.id,
            displayName: this.displayName.trim() || null,
          });
          if (!isCurrent()) {
            return;
          }
          this.ownProfile = this.retainSelfProfileDetails(result.profile);
          this.displayName = result.profile.displayName ?? "";
          this.context.gateway.invalidateSelfProfile?.();
          this.context.gateway.updateSelfUser?.({
            name: userProfileDisplayName(
              result.profile.id,
              result.profile.displayName,
              result.profile.githubIdentity?.login,
            ),
          });
          break;
        }
        case "avatar": {
          assertUploadsEnabled(this.context.config);
          const displayNameDraft = this.displayName;
          const hasUnsavedDisplayName = displayNameDraft.trim() !== (profile.displayName ?? "");
          const selfAvatarUrlBefore =
            this.selfUser?.id === profile.id ? this.selfUser.avatarUrl : undefined;
          const avatar = await processProfileAvatar(change.file);
          if (!isCurrent()) {
            return;
          }
          assertUploadsEnabled(this.context.config);
          this.avatarPreview = `data:${avatar.mime};base64,${avatar.avatarBase64}`;
          this.publish();
          const result = await client.request<UsersSetAvatarResult>("users.setAvatar", {
            profileId: profile.id,
            mime: avatar.mime,
            avatarBase64: avatar.avatarBase64,
          });
          if (!isCurrent()) {
            return;
          }
          this.ownProfile = this.retainSelfProfileDetails(result.profile);
          this.displayName = hasUnsavedDisplayName
            ? displayNameDraft
            : (result.profile.displayName ?? "");
          this.context.gateway.invalidateSelfProfile?.();
          const avatarUrl = userProfileAvatarUrl(
            this.context.gateway.connection.gatewayUrl,
            result.profile.id,
            result.avatarRevision,
            this.context.resourceBasePath,
          );
          const presenceAvatarChanged =
            this.selfUser?.id === result.profile.id &&
            this.selfUser.avatarUrl !== selfAvatarUrlBefore;
          if (avatarUrl && !presenceAvatarChanged) {
            this.context.gateway.updateSelfUser?.({ avatarUrl });
          }
          break;
        }
        case "git-coauthor":
        case "pr-attribution": {
          const key =
            change.kind === "git-coauthor"
              ? GIT_COAUTHOR_PREFERENCE_KEY
              : PR_ATTRIBUTION_PREFERENCE_KEY;
          const result = await saveUserPreferences(client, {
            entries: { [key]: change.enabled },
            ...(change.kind === "git-coauthor" && change.enabled
              ? {
                  expectedEntries: {
                    [GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY]:
                      this.gitCoauthorOrganization ?? null,
                  },
                }
              : {}),
          });
          if (!isCurrent()) {
            return;
          }
          if (result.status === "conflict" && change.kind === "git-coauthor") {
            this.identityBusy = null;
            this.loadIdentity();
            this.attributionError = t("profilePage.identity.gitCoauthorChanged");
            this.publish();
            return;
          }
          if (result.status !== "ok") {
            throw new Error(t("profilePage.identity.profileUnavailable"));
          }
          if (change.kind === "git-coauthor") {
            this.gitCoauthorEnabled = change.enabled;
          } else {
            this.prAttributionEnabled = change.enabled;
          }
          return;
        }
      }
    } catch (error) {
      if (isCurrent() && (change.kind === "git-coauthor" || change.kind === "pr-attribution")) {
        this.attributionError = formatUiError(error, t("profilePage.identity.profileUnavailable"));
      } else if (isCurrent()) {
        this.identityError =
          change.kind === "avatar" && error instanceof ProfileAvatarError
            ? t(
                error.code === "too-large"
                  ? "profilePage.identity.avatarErrors.tooLarge"
                  : error.code === "source-too-large"
                    ? "profilePage.identity.avatarErrors.sourceTooLarge"
                    : "profilePage.identity.avatarErrors.invalid",
              )
            : formatUiError(error, t("profilePage.identity.profileUnavailable"));
      }
      return;
    } finally {
      if (isCurrent() && this.identityBusy === change.kind) {
        this.identityBusy = null;
        this.avatarPreview = null;
        this.publish();
        if (this.identityRefreshPending) {
          this.loadIdentity();
        }
      }
    }
    if (isCurrent()) {
      this.loadIdentity();
      return this.identityReceipt.result;
    }
  }

  refreshManually() {
    if (this.identityReady && !this.identityBusy && !this.identityLoading) {
      if (this.client) {
        invalidateUserPreferences(this.client);
      }
      this.context.gateway.invalidateSelfProfile?.();
      this.identityError = null;
      this.attributionError = null;
      this.loadIdentity();
      this.refreshAccounts?.();
    }
  }
}
