import "../../pages/access/access-page.css";
import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { createMemo, createSignal, latest, onSettled, Show } from "solid-js";
import type { MemberRole } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { registerChatMentionInviteEnglish } from "../../i18n/locales/en-chat-mention-invite.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import { canInviteNewFromMentions } from "../../lib/openclaw-id/mention-invite-availability.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { nativeListener } from "../../lib/solid-native-listener.ts";
import { createAccessHost } from "../../pages/access/access-host.ts";
import { roleText } from "../../pages/access/access-text.ts";
import { createInviteLinkState } from "../../pages/access/invite-link.ts";
import {
  createInvite,
  matchesInviteTarget,
  retryInvitePublication,
  RoleClassificationChangedError,
  type CreatedInvite,
} from "../../pages/access/invites.ts";
import { thisOwnerDevice } from "../../pages/access/owner-signing.ts";
import {
  inviteGuidance,
  isUnconfirmedInviteError,
  peopleError,
  peopleErrorCode,
  type PeopleError,
} from "../../pages/access/people-error.ts";
import { formatDay } from "../../pages/access/people-format.ts";
import { OperationError } from "../../pages/access/people-operation-error.tsx";
import { observePeople } from "../../pages/access/people-refresh.ts";
import { administratorWarning, grantableRoles } from "../../pages/access/people-roles.ts";
import { RolePicker } from "../../pages/access/role-picker.tsx";
import type { Link, Role } from "../../pages/access/types.ts";
import type { MentionEngineOwner } from "../../pages/chat/components/chat-composer-mention-menu-engine.ts";
import type { HumanMentionDirectory } from "../../pages/chat/components/chat-composer-mention-menu-state.ts";
import { withPromiseModalHost } from "../promise-modal-host.ts";
import { CopyButton } from "../solid/copy-button.tsx";

registerEnglishCatalog(registerChatMentionInviteEnglish);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type MentionPerson = UsersMentionableResult["users"][number];
type MentionInviteSelection = { person: MentionPerson; source: HumanMentionDirectory };

const sessionRoles = (roles: readonly Role[]) =>
  grantableRoles([...roles]).filter((role) => role.defined && role.sessions !== "none");

export function showMentionInviteDialog(params: {
  source: HumanMentionDirectory;
  menu: Pick<MentionEngineOwner, "directory" | "matchesDirectory">;
  email: string;
  requestPeople: (email: string, source: HumanMentionDirectory) => Promise<UsersMentionableResult>;
}): Promise<MentionInviteSelection | undefined> {
  const { source, menu } = params;
  const context = source.inviteContext;
  if (!context) {
    return Promise.resolve(undefined);
  }
  const { gateway } = context;
  const scope = gatewayPresentationScope(gateway);
  const owner = scope.displayUser?.identity;
  if (gateway.snapshot.client !== source.client || owner?.type !== "profile") {
    return Promise.resolve(undefined);
  }
  const lifetime = { signal: openClawIdFeatureSignal(), value: undefined };
  let resolvedBy = source;
  const resolvePerson = async (email: string, profileId: string) => {
    const current = menu.directory;
    if (
      !current ||
      current.client !== gateway.snapshot.client ||
      !menu.matchesDirectory({
        ...source,
        client: current.client,
        ownerKey: "sessionKey" in source.params ? current.ownerKey : source.ownerKey,
      })
    ) {
      return undefined;
    }
    resolvedBy = current;
    const result = await params.requestPeople(email, current);
    return result.users.find((user) => user.profileId === profileId);
  };
  return withPromiseModalHost<MentionInviteSelection | undefined>(lifetime, (modal) => {
    modal.render(() => {
      const [link, setLink] = createSignal<Link | null>(null);
      const [ownerBrowser, setOwnerBrowser] = createSignal<boolean | null>(null);
      const [email, setEmail] = createSignal(EMAIL.test(params.email) ? params.email : "");
      const [selected, setSelected] = createSignal<MemberRole>();
      const [confirmAdmin, setConfirmAdmin] = createSignal(false);
      const [confirmMember, setConfirmMember] = createSignal(false);
      const [busy, setBusy] = createSignal(false);
      const [error, setError] = createSignal<(PeopleError & { retryUnsupported?: true }) | null>(
        null,
      );
      const [created, setCreated] = createSignal<{
        invite: CreatedInvite;
        person?: MentionPerson;
        lookup?: PeopleError | "refreshing";
      }>();
      const [peopleState, setPeopleState] = createSignal<PeopleError | "refreshing" | null>(null);
      const readState = () => peopleState() ?? created()?.lookup;
      const readError = () => {
        const state = readState();
        return state === "refreshing" ? null : state;
      };
      const showUpdate = createMemo<boolean>((visible = false) => {
        const state = readState();
        return state === "refreshing" ? visible : Boolean(state);
      });
      let heading: HTMLHeadingElement | undefined;
      let emailInput: HTMLInputElement | undefined;
      let updateButton: HTMLButtonElement | undefined;
      let closeButton: HTMLButtonElement | undefined;
      let retryButton: HTMLButtonElement | undefined;
      let mentionButton: HTMLButtonElement | undefined;
      const completionButton = () => (mentionButton?.isConnected ? mentionButton : closeButton);
      const restoreFocusOnRemoval = (element: HTMLElement) => () => {
        if (!modal.settled && element.contains(document.activeElement)) {
          completionButton()?.focus();
        }
      };
      const inviteLink = createInviteLinkState(
        () => created()?.invite,
        error,
        completionButton,
        () => link()?.invites,
      );
      let peopleCurrent: (() => boolean) | undefined;
      let personLookup: (() => boolean) | undefined;
      const canManage = () => ownerBrowser() && !peopleState();
      const ready = () => ownerBrowser() === true && created()?.invite.publication === "ready";
      const shareable = () => ready() && !peopleState() && peopleCurrent?.() && !inviteLink.ended();
      const guardCopy = nativeListener(
        "click",
        (event) => {
          if (!latest(shareable) || !inviteLink.canUse()) {
            event.stopImmediatePropagation();
          }
        },
        true,
      );
      const roles = () => sessionRoles(link()?.roles ?? []);
      const role = () =>
        roles().find((entry) => entry.name === selected()) ??
        roles().find((entry) => entry.defined && entry.sessions === "invited") ??
        roles()[0];
      const host = createAccessHost(context, lifetime.signal);
      let observer: ReturnType<typeof observePeople>;
      const connected = () => {
        const { client, phase, selfUser } = gateway.snapshot;
        if (
          !client ||
          phase === "stopped" ||
          client.offlineRecoveryRetired ||
          gatewayPresentationScope(gateway) !== scope ||
          client.gatewayUrl !== source.client.gatewayUrl ||
          (phase === "connected" &&
            (!canInviteNewFromMentions(context) ||
              (selfUser !== undefined &&
                (selfUser?.identity?.type !== "profile" || selfUser.identity.id !== owner.id))))
        ) {
          modal.finish(undefined);
          return false;
        }
        if (phase !== "connected" || !selfUser || !client.recoveryScopeReady) {
          setOwnerBrowser(null);
          if (phase !== "connected" && latest(error)?.retryUnsupported) {
            const publication = latest(created)?.invite.publication;
            if (publication && publication !== "ready") {
              setError(inviteGuidance(publication, host.redact));
            }
          }
          return false;
        }
        return true;
      };
      const read = async (isCurrent: () => boolean) => {
        const inviteAtStart = latest(created)?.invite;
        if (latest(readState)) {
          peopleCurrent = undefined;
          setPeopleState("refreshing");
        }
        try {
          const { link: next } = await host.request<{ link: Link }>("openclawId.people");
          let ownerError: PeopleError | undefined;
          const own = await thisOwnerDevice(next).catch((failure: unknown) => {
            ownerError = peopleError(failure, "refresh", host.redact);
          });
          if (!isCurrent()) {
            return;
          }
          const made = latest(created);
          const invite = made?.invite;
          if (
            invite &&
            ((!own && !ownerError) || !matchesInviteTarget(invite, next, source.client.gatewayUrl))
          ) {
            modal.finish(undefined);
            return;
          }
          const resume = latest(ownerBrowser) === null;
          setLink(next);
          setPeopleState(ownerError ?? null);
          setOwnerBrowser(ownerError ? null : Boolean(own));
          if (ownerError) {
            return;
          }
          peopleCurrent = isCurrent;
          if (invite?.publication === "ready") {
            if (
              invite === inviteAtStart &&
              next.invites?.every((row) => row.inviteId !== invite.registration.inviteId) &&
              inviteLink.canUse()
            ) {
              setError({
                message: t("chat.mentions.inviteUnavailable"),
                diagnostic: "",
                inviteEnded: true,
              });
            }
            if (resume || made?.lookup) {
              void retainInvite(invite, resume);
            }
          } else if (resume && !invite) {
            emailInput?.focus();
          }
        } catch (failure) {
          if (isCurrent()) {
            if (latest(created) && !isUnconfirmedInviteError(peopleErrorCode(failure))) {
              modal.finish(undefined);
              return;
            }
            setPeopleState(peopleError(failure, latest(link) ? "refresh" : "load", host.redact));
          }
        }
      };
      onSettled(() => {
        observer = observePeople(
          host,
          read,
          connected,
          () => setPeopleState("refreshing"),
          "ignore",
        );
        return () => observer.dispose();
      });
      const existingMember = () => {
        const address = email().trim().toLowerCase();
        return link()?.members?.find((member) => member.email?.trim().toLowerCase() === address);
      };
      const retainInvite = async (invite: CreatedInvite, resume = false) => {
        if (modal.settled) {
          return;
        }
        if (invite.publication !== "ready") {
          setError(inviteGuidance(invite.publication, (text) => text));
          setCreated({ invite });
          return;
        }
        if (!invite.profileId) {
          throw new Error("This Gateway cannot mention invitees yet. Update it and try again.");
        }
        setCreated({ invite, lookup: "refreshing" });
        if (latest(busy)) {
          onSettled(() => {
            if (!modal.settled && document.activeElement === document.body) {
              heading?.focus();
            }
          });
        }
        if (!peopleCurrent?.() || (personLookup && !resume)) {
          return;
        }
        await refreshPerson(invite, invite.profileId, peopleCurrent);
      };
      const refreshPerson = async (
        invite: CreatedInvite,
        profileId: string,
        isCurrent: () => boolean,
      ) => {
        personLookup = isCurrent;
        let person: MentionPerson | undefined;
        let lookup: PeopleError | undefined;
        try {
          person = await resolvePerson(invite.email, profileId);
        } catch (failure) {
          if (isUnconfirmedInviteError(peopleErrorCode(failure))) {
            lookup = peopleError(failure, "refresh", host.redact);
          }
        }
        if (isCurrent()) {
          setCreated({ invite, person, lookup });
          onSettled(() => {
            if (isCurrent() && document.activeElement === heading) {
              (lookup ? updateButton : completionButton())?.focus();
            }
          });
        }
        if (personLookup !== isCurrent) {
          return;
        }
        personLookup = undefined;
        if (peopleCurrent !== isCurrent && peopleCurrent?.()) {
          void refreshPerson(invite, profileId, peopleCurrent);
        }
      };
      const finishAttempt = () => {
        if (modal.settled) {
          return;
        }
        setBusy(false);
        onSettled(() => {
          if (
            !ready() &&
            document.activeElement === document.body &&
            (retryButton || inviteLink.ended())
          ) {
            (retryButton?.isConnected ? retryButton : completionButton())?.focus();
          }
        });
      };
      const retry = async (invite: CreatedInvite) => {
        const isCurrent = peopleCurrent;
        const canContinue = () => !modal.settled && isCurrent?.() === true && inviteLink.canUse();
        if (busy() || !canContinue() || !latest(canManage)) {
          return;
        }
        setBusy(true);
        try {
          const request = host.bindRequest();
          const { link: current } = await request<{ link: Link }>("openclawId.people");
          if (!canContinue()) {
            return;
          }
          setLink(current);
          const row = current.invites?.find(
            (entry) => entry.inviteId === invite.registration.inviteId,
          );
          if (row && row.status !== "open") {
            return;
          }
          setError(null);
          await retainInvite(
            await retryInvitePublication(
              request,
              { ...current, roles: sessionRoles(current.roles ?? []) },
              source.client.gatewayUrl,
              invite,
              canContinue,
            ),
          );
        } catch (failure) {
          if (!modal.settled) {
            const code = peopleErrorCode(failure);
            if (
              invite.publication === "unconfirmed" &&
              (failure instanceof RoleClassificationChangedError || code === "role_undefined")
            ) {
              setError({
                message: t("chat.mentions.inviteRoleUnavailable"),
                diagnostic: "",
                inviteEnded: true,
              });
              return;
            }
            const issue = peopleError(failure, { retryInvite: invite.publication }, host.redact);
            if (
              invite.publication === "pending" &&
              failure instanceof Error &&
              "code" in failure &&
              failure.code === "invite_unknown"
            ) {
              setError({ ...issue, message: t("chat.mentions.inviteUnavailable") });
            } else if (
              code === "malformed" &&
              failure instanceof Error &&
              failure.message.startsWith("action must be ") &&
              failure.message.includes("register_invite") &&
              !failure.message.includes("retry_invite_publication")
            ) {
              setError({
                ...issue,
                message: t("chat.mentions.inviteRecoveryUnsupported"),
                retryUnsupported: true,
              });
            } else {
              setError(issue);
            }
          }
        } finally {
          finishAttempt();
        }
      };
      const submit = async (confirmedAdmin: boolean) => {
        const address = email().trim().toLowerCase();
        const chosen = role();
        if (busy() || !latest(canManage) || !chosen || !EMAIL.test(address)) {
          return;
        }
        if (existingMember() && !confirmMember()) {
          setConfirmMember(true);
          return;
        }
        if (chosen.defined && chosen.admin && !confirmedAdmin) {
          setConfirmAdmin(true);
          return;
        }
        setBusy(true);
        setError(null);
        try {
          const request = host.bindRequest();
          const { link: current } = await request<{ link: Link }>("openclawId.people");
          setLink(current);
          await retainInvite(
            await createInvite(
              request,
              current,
              address,
              chosen.name,
              confirmedAdmin,
              { placeholder: true },
              source.client.gatewayUrl,
            ),
          );
        } catch (failure) {
          if (failure instanceof RoleClassificationChangedError) {
            setConfirmAdmin(true);
          }
          if (!modal.settled) {
            setError(peopleError(failure, "update", (text) => text));
          }
        } finally {
          finishAttempt();
        }
      };
      return (
        <openclaw-modal-dialog
          class="openclaw-id-owner-dialog chat-mention-invite"
          label={t("chat.mentions.inviteTitle")}
          description={t("chat.mentions.inviteBody")}
          onModal-cancel={() => modal.finish(undefined)}
        >
          <div class="exec-approval-card chat-mention-invite__card">
            <h2
              class="exec-approval-title"
              ref={(element) => (heading = element)}
              tabindex={-1}
              style={{ width: "fit-content" }}
            >
              {t("chat.mentions.inviteTitle")}
            </h2>
            <OperationError error={readError()} page />
            <Show when={link() && showUpdate()}>
              <button
                type="button"
                class="btn btn--sm"
                style={{ "align-self": "flex-start", "margin-block": "var(--space-2)" }}
                ref={[(element) => (updateButton = element), elementRef(restoreFocusOnRemoval)]}
                aria-disabled={readError() ? undefined : "true"}
                onClick={() => latest(readError) && void observer.refresh()}
              >
                {roleText("updateList")}
              </button>
            </Show>
            <Show
              when={created()}
              fallback={
                <form
                  class="ocid-access__form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submit(confirmAdmin());
                  }}
                >
                  <p class="ocid-access__hint">{t("chat.mentions.inviteBody")}</p>
                  <Show when={ownerBrowser() === false}>
                    <p class="ocid-access__role-notice" role="alert">
                      {t("chat.mentions.inviteOwnerOnly")}
                    </p>
                  </Show>
                  <input
                    ref={(element) => (emailInput = element)}
                    class="settings-input"
                    type="email"
                    aria-label={t("chat.mentions.inviteEmail")}
                    placeholder={t("chat.mentions.inviteEmailPlaceholder")}
                    autocomplete="off"
                    spellcheck="false"
                    value={email()}
                    disabled={!ownerBrowser() || busy()}
                    onInput={(event) => {
                      setEmail(event.currentTarget.value);
                      setConfirmAdmin(false);
                      setConfirmMember(false);
                    }}
                  />
                  <RolePicker
                    role={role()?.name ?? ""}
                    roles={roles()}
                    disabled={!ownerBrowser() || busy() || roles().length === 0}
                    onSelect={(next) => {
                      setSelected(next);
                      setConfirmAdmin(false);
                    }}
                  />
                  <Show when={confirmMember() && existingMember()}>
                    {(member) => (
                      <p class="ocid-access__role-notice" role="note">
                        {t("chat.mentions.inviteExistingMember", {
                          name: member().displayName || member().email || "",
                        })}
                      </p>
                    )}
                  </Show>
                  <Show when={confirmAdmin()}>
                    <p class="ocid-access__role-notice" role="note">
                      {administratorWarning(role()?.name)}
                    </p>
                  </Show>
                  <OperationError error={error()} page />
                  <openclaw-modal-actions>
                    <button type="button" class="btn" onClick={() => modal.finish(undefined)}>
                      {t("common.cancel")}
                    </button>
                    <button
                      type="submit"
                      class="btn primary"
                      disabled={!canManage() || busy() || !role() || !EMAIL.test(email().trim())}
                      aria-busy={latest(busy) ? "true" : undefined}
                    >
                      {confirmAdmin()
                        ? t("chat.mentions.inviteConfirmAdmin")
                        : confirmMember()
                          ? t("chat.mentions.inviteAnyway")
                          : t("chat.mentions.inviteCreate")}
                    </button>
                  </openclaw-modal-actions>
                </form>
              }
            >
              {(made) => (
                <div class="ocid-access__link">
                  <p
                    class={[
                      "ocid-access__hint",
                      { "ocid-access__link-refresh": !canManage() && !readError() },
                    ]}
                    role="status"
                  >
                    {canManage()
                      ? t("chat.mentions.inviteCreated", { email: made().invite.email })
                      : readError()
                        ? null
                        : t("common.refreshing")}
                  </p>
                  <Show when={shareable()}>
                    <div class="ocid-access__link-copy" ref={elementRef(restoreFocusOnRemoval)}>
                      <code class="ocid-access__url" title={made().invite.url}>
                        {made().invite.url}
                      </code>
                      <CopyButton
                        ref={guardCopy}
                        text={made().invite.url}
                        idleLabel={t("chat.mentions.inviteCopy")}
                      />
                    </div>
                    <p class="ocid-access__hint">
                      {t("chat.mentions.inviteShare", { date: formatDay(made().invite.expiresAt) })}
                    </p>
                    <Show when={!made().person && !made().lookup}>
                      <p class="ocid-access__role-notice" role="alert">
                        {t("chat.mentions.inviteNotMentionable")}
                      </p>
                    </Show>
                  </Show>
                  <OperationError
                    error={ownerBrowser() ? (inviteLink.ended() ?? error()) : null}
                    page
                  />
                  <openclaw-modal-actions>
                    <Show
                      when={
                        !ready() ||
                        !made().person ||
                        peopleState() ||
                        inviteLink.ended() ||
                        document.activeElement === updateButton ||
                        document.activeElement === closeButton
                      }
                    >
                      <button
                        type="button"
                        class={["btn", { primary: ready() && !made().person }]}
                        ref={(element) => (closeButton = element)}
                        onClick={() => modal.finish(undefined)}
                      >
                        {t("common.close")}
                      </button>
                    </Show>
                    <Show
                      when={
                        ownerBrowser() &&
                        made().invite.publication !== "ready" &&
                        !error()?.retryUnsupported &&
                        !inviteLink.ended()
                      }
                    >
                      <button
                        type="button"
                        class="btn primary"
                        ref={[
                          (element) => (retryButton = element),
                          elementRef(inviteLink.restoreOnRemoval),
                        ]}
                        aria-label={t("chat.mentions.inviteRetry", { email: made().invite.email })}
                        disabled={!canManage() || busy()}
                        aria-busy={latest(busy) ? "true" : undefined}
                        onClick={() => void retry(made().invite)}
                      >
                        {t("common.retry")}
                      </button>
                    </Show>
                    <Show when={ready() && made().person}>
                      <button
                        type="button"
                        class="btn primary"
                        ref={(element) => (mentionButton = element)}
                        onClick={() => {
                          const person = made().person;
                          modal.finish(person ? { person, source: resolvedBy } : undefined);
                        }}
                      >
                        {t("chat.mentions.inviteMention")}
                      </button>
                    </Show>
                  </openclaw-modal-actions>
                </div>
              )}
            </Show>
          </div>
        </openclaw-modal-dialog>
      );
    });
  });
}
