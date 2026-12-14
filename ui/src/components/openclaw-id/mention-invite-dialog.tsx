import "../../pages/access/access-page.css";
import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { createSignal, latest, onSettled, Show } from "solid-js";
import type { MemberRole } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { registerChatMentionInviteEnglish } from "../../i18n/locales/en-chat-mention-invite.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { nativeListener } from "../../lib/solid-native-listener.ts";
import { createAccessHost } from "../../pages/access/access-host.ts";
import { roleText } from "../../pages/access/access-text.ts";
import { createInviteLinkState } from "../../pages/access/invite-link.ts";
import {
  createInvite,
  retryInvitePublication,
  RoleClassificationChangedError,
  type CreatedInvite,
} from "../../pages/access/invites.ts";
import { thisOwnerDevice } from "../../pages/access/owner-signing.ts";
import { inviteGuidance, peopleError, type PeopleError } from "../../pages/access/people-error.ts";
import { formatDay } from "../../pages/access/people-format.ts";
import { OperationError } from "../../pages/access/people-operation-error.tsx";
import { observePeople } from "../../pages/access/people-refresh.ts";
import { administratorWarning, grantableRoles } from "../../pages/access/people-roles.ts";
import { RolePicker } from "../../pages/access/role-picker.tsx";
import type { Link, Role } from "../../pages/access/types.ts";
import { withPromiseModalHost } from "../promise-modal-host.ts";
import { CopyButton } from "../solid/copy-button.tsx";

registerEnglishCatalog(registerChatMentionInviteEnglish);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type MentionPerson = UsersMentionableResult["users"][number];

const sessionRoles = (roles: readonly Role[]) =>
  grantableRoles([...roles]).filter((role) => role.defined && role.sessions !== "none");

export function showMentionInviteDialog(params: {
  context: ApplicationContext;
  client: GatewayBrowserClient;
  email: string;
  resolvePerson: (email: string, profileId: string) => Promise<MentionPerson | undefined>;
}): Promise<MentionPerson | undefined> {
  const lifetime = { signal: openClawIdFeatureSignal(), value: undefined };
  return withPromiseModalHost<MentionPerson | undefined>(lifetime, (modal) => {
    modal.render(() => {
      const [link, setLink] = createSignal<Link | null>(null);
      const [ownerBrowser, setOwnerBrowser] = createSignal<boolean | null>(null);
      const [email, setEmail] = createSignal(EMAIL.test(params.email) ? params.email : "");
      const [selected, setSelected] = createSignal<MemberRole>();
      const [confirmAdmin, setConfirmAdmin] = createSignal(false);
      const [confirmMember, setConfirmMember] = createSignal(false);
      const [busy, setBusy] = createSignal(false);
      const [error, setError] = createSignal<PeopleError | null>(null);
      const [created, setCreated] = createSignal<{
        invite: CreatedInvite;
        person: MentionPerson | undefined;
      }>();
      let emailInput: HTMLInputElement | undefined;
      let closeButton: HTMLButtonElement | undefined;
      let retryButton: HTMLButtonElement | undefined;
      let completionButton: HTMLButtonElement | undefined;
      const inviteLink = createInviteLinkState(
        () => created()?.invite,
        error,
        () => completionButton ?? closeButton,
        () => link()?.invites,
      );
      const guardCopy = nativeListener(
        "click",
        (event) => {
          if (!inviteLink.canUse()) {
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
      const request = <T,>(method: string, body: Record<string, unknown> = {}) =>
        params.client.request<T>(method, body);
      const host = createAccessHost(params.context, lifetime.signal);
      const [readError, setReadError] = createSignal<PeopleError | null>(null);
      let observer: ReturnType<typeof observePeople>;
      onSettled(() => {
        observer = observePeople(host, async (isCurrent) => {
          if (params.context.gateway.snapshot.client !== params.client) {
            modal.finish(undefined);
            return;
          }
          try {
            const { link: next } = await request<{ link: Link }>("openclawId.people");
            if (!isCurrent()) {
              return;
            }
            if (latest(ownerBrowser) === null) {
              const own = await thisOwnerDevice(next).catch(() => undefined);
              if (!isCurrent()) {
                return;
              }
              setOwnerBrowser(Boolean(own));
              emailInput?.focus();
            }
            setLink(next);
            setReadError(null);
          } catch (failure) {
            if (isCurrent()) {
              setReadError(peopleError(failure, latest(link) ? "refresh" : "load", host.redact));
            }
          }
        });
        return () => observer.dispose();
      });
      const existingMember = () => {
        const address = email().trim().toLowerCase();
        return link()?.members?.find((member) => member.email?.trim().toLowerCase() === address);
      };
      const retainInvite = async (invite: CreatedInvite) => {
        if (modal.settled) {
          return;
        }
        let person: MentionPerson | undefined;
        if (invite.publication !== "ready") {
          setError(inviteGuidance(invite.publication, (text) => text));
        } else {
          if (!invite.profileId) {
            throw new Error("This Gateway cannot mention invitees yet. Update it and try again.");
          }
          person = await params
            .resolvePerson(invite.email, invite.profileId)
            .catch(() => undefined);
        }
        if (!modal.settled) {
          setCreated({ invite, person });
        }
      };
      const finishAttempt = () => {
        if (modal.settled) {
          return;
        }
        setBusy(false);
        onSettled(() => {
          if (document.activeElement === document.body && (retryButton || inviteLink.ended())) {
            (completionButton ?? (retryButton?.isConnected ? retryButton : closeButton))?.focus();
          }
        });
      };
      const retry = async (invite: CreatedInvite) => {
        if (busy() || modal.settled || !inviteLink.canUse()) {
          return;
        }
        setBusy(true);
        setError(null);
        try {
          const { link: current } = await request<{ link: Link }>("openclawId.people");
          setLink(current);
          await retainInvite(
            await retryInvitePublication(request, current, params.client.gatewayUrl, invite),
          );
        } catch (failure) {
          if (!modal.settled) {
            setError(peopleError(failure, { retryInvite: invite.publication }, (text) => text));
          }
        } finally {
          finishAttempt();
        }
      };
      const submit = async (confirmedAdmin: boolean) => {
        const address = email().trim().toLowerCase();
        const chosen = role();
        if (busy() || !chosen || !EMAIL.test(address)) {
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
              params.client.gatewayUrl,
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
            <h2 class="exec-approval-title">{t("chat.mentions.inviteTitle")}</h2>
            <OperationError error={readError()}>
              <Show when={link()}>
                <button type="button" class="btn btn--sm" onClick={() => void observer.refresh()}>
                  {roleText("updateList")}
                </button>
              </Show>
            </OperationError>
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
                  <OperationError error={error()} />
                  <openclaw-modal-actions>
                    <button type="button" class="btn" onClick={() => modal.finish(undefined)}>
                      {t("common.cancel")}
                    </button>
                    <button
                      type="submit"
                      class="btn primary"
                      disabled={!ownerBrowser() || busy() || !role() || !EMAIL.test(email().trim())}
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
                  <p class="ocid-access__hint" role="status">
                    {t("chat.mentions.inviteCreated", { email: made().invite.email })}
                  </p>
                  <Show when={made().invite.publication === "ready" && !inviteLink.ended()}>
                    <div
                      class="ocid-access__link-copy"
                      ref={elementRef(inviteLink.restoreOnRemoval)}
                    >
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
                    <Show when={!made().person}>
                      <p class="ocid-access__role-notice" role="alert">
                        {t("chat.mentions.inviteNotMentionable")}
                      </p>
                    </Show>
                  </Show>
                  <OperationError error={inviteLink.ended() ?? error()} />
                  <openclaw-modal-actions>
                    <Show
                      when={
                        made().invite.publication !== "ready" ||
                        (made().person &&
                          (inviteLink.ended() || document.activeElement === closeButton))
                      }
                    >
                      <button
                        type="button"
                        class="btn"
                        ref={(element) => (closeButton = element)}
                        onClick={() => modal.finish(undefined)}
                      >
                        {t("common.close")}
                      </button>
                    </Show>
                    <Show when={made().invite.publication !== "ready" && !inviteLink.ended()}>
                      <button
                        type="button"
                        class="btn primary"
                        ref={[
                          (element) => (retryButton = element),
                          elementRef(inviteLink.restoreOnRemoval),
                        ]}
                        aria-label={t("chat.mentions.inviteRetry", { email: made().invite.email })}
                        disabled={busy()}
                        aria-busy={latest(busy) ? "true" : undefined}
                        onClick={() => void retry(made().invite)}
                      >
                        {t("common.retry")}
                      </button>
                    </Show>
                    <Show when={made().invite.publication === "ready"}>
                      <button
                        type="button"
                        class="btn primary"
                        ref={(element) => (completionButton = element)}
                        onClick={() => modal.finish(made().person)}
                      >
                        {made().person ? t("chat.mentions.inviteMention") : t("common.close")}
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
