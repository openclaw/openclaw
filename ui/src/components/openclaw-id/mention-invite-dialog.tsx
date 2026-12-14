import "../../pages/access/access-page.css";
import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { createSignal, latest, onSettled, Show } from "solid-js";
import type { MemberRole } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { registerChatMentionInviteEnglish } from "../../i18n/locales/en-chat-mention-invite.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createInvite, RoleClassificationChangedError } from "../../pages/access/invites.ts";
import { thisOwnerDevice } from "../../pages/access/owner-signing.ts";
import { peopleError } from "../../pages/access/people-error.ts";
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
  client: GatewayBrowserClient;
  email: string;
  resolvePerson: (email: string, profileId: string) => Promise<MentionPerson | undefined>;
  onPeopleChanged: (listener: () => void) => () => void;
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
      const [error, setError] = createSignal<string | null>(null);
      const [created, setCreated] = createSignal<{
        url: string;
        email: string;
        profileId: string;
        person: MentionPerson | undefined;
      }>();
      let recipientRead = 0;
      let mentionRequested = false;
      let emailInput: HTMLInputElement | undefined;
      const roles = () => sessionRoles(link()?.roles ?? []);
      const role = () =>
        roles().find((entry) => entry.name === selected()) ??
        roles().find((entry) => entry.defined && entry.sessions === "invited") ??
        roles()[0];
      const request = <T,>(method: string, body: Record<string, unknown> = {}) =>
        params.client.request<T>(method, body);
      const refreshRecipient = async (mention = false) => {
        const made = created();
        if (!made) {
          return;
        }
        const read = ++recipientRead;
        mentionRequested ||= mention;
        setBusy(true);
        setError(null);
        try {
          const person = await params.resolvePerson(made.email, made.profileId);
          if (!modal.settled && read === recipientRead) {
            const finish = mentionRequested;
            mentionRequested = false;
            setCreated({ ...made, person });
            if (finish && person) {
              modal.finish(person);
            }
          }
        } catch (failure) {
          if (!modal.settled && read === recipientRead) {
            mentionRequested = false;
            setError(peopleError(failure, "load", (text) => text).message);
          }
        } finally {
          if (!modal.settled && read === recipientRead) {
            setBusy(false);
          }
        }
      };
      const handlePeopleChanged = () => void refreshRecipient();
      onSettled(() => {
        void request<{ link: Link }>("openclawId.people").then(
          async ({ link: next }) => {
            setLink(next);
            setOwnerBrowser(Boolean(await thisOwnerDevice(next).catch(() => undefined)));
            emailInput?.focus();
          },
          (failure: unknown) => setError(peopleError(failure, "load", (text) => text).message),
        );
        return params.onPeopleChanged(handlePeopleChanged);
      });
      const existingMember = () => {
        const address = email().trim().toLowerCase();
        return link()?.members?.find((member) => member.email?.trim().toLowerCase() === address);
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
          const made = await createInvite(request, current, address, chosen.name, confirmedAdmin, {
            placeholder: true,
          });
          if (!made.profileId) {
            throw new Error("This Gateway cannot mention invitees yet. Update it and try again.");
          }
          const person = await params.resolvePerson(address, made.profileId).catch(() => undefined);
          setCreated({ url: made.url, email: address, profileId: made.profileId, person });
        } catch (failure) {
          if (failure instanceof RoleClassificationChangedError) {
            setConfirmAdmin(true);
          }
          setError(peopleError(failure, "update", (text) => text).message);
        } finally {
          setBusy(false);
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
                  <Show when={error()}>
                    {(message) => (
                      <p class="ocid-access__role-notice" role="alert">
                        {message()}
                      </p>
                    )}
                  </Show>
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
                    {t("chat.mentions.inviteCreated", { email: made().email })}
                  </p>
                  <div class="ocid-access__link-copy">
                    <code class="ocid-access__url" title={made().url}>
                      {made().url}
                    </code>
                    <CopyButton text={made().url} idleLabel={t("chat.mentions.inviteCopy")} />
                  </div>
                  <p class="ocid-access__hint">{t("chat.mentions.inviteShare")}</p>
                  <Show when={error()}>
                    {(message) => (
                      <p class="ocid-access__role-notice" role="alert">
                        {message()}
                      </p>
                    )}
                  </Show>
                  <Show when={!made().person}>
                    <p class="ocid-access__role-notice" role="alert">
                      {t("chat.mentions.inviteNotMentionable")}
                    </p>
                  </Show>
                  <openclaw-modal-actions>
                    <button
                      type="button"
                      class="btn primary"
                      disabled={busy()}
                      aria-busy={latest(busy) ? "true" : undefined}
                      onClick={() => {
                        if (made().person) {
                          void refreshRecipient(true);
                        } else {
                          modal.finish(undefined);
                        }
                      }}
                    >
                      {made().person ? t("chat.mentions.inviteMention") : t("common.close")}
                    </button>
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
