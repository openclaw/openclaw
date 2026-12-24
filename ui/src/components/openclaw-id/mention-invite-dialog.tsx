import "../../pages/access/access-page.css";
import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal, latest, onSettled, Show } from "solid-js";
import type { MemberRole } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import { registerChatMentionInviteEnglish } from "../../i18n/locales/en-chat-mention-invite.ts";
import { openClawIdFeatureSignal } from "../../lib/openclaw-id/feature-lifetime.ts";
import {
  readMembership,
  usesMembership,
  type Membership,
} from "../../lib/openclaw-id/membership.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import {
  createInvite,
  createMembershipInvite,
  RoleClassificationChangedError,
  type CreatedInvite,
} from "../../pages/access/invites.ts";
import { thisOwnerDevice } from "../../pages/access/owner-signing.ts";
import { peopleError } from "../../pages/access/people-error.ts";
import { formatDay } from "../../pages/access/people-format.ts";
import { createPeopleRefreshTimer } from "../../pages/access/people-refresh.ts";
import { administratorWarning, grantableRoles } from "../../pages/access/people-roles.ts";
import { RolePicker } from "../../pages/access/role-picker.tsx";
import type { Invite, Link, Role } from "../../pages/access/types.ts";
import { withPromiseModalHost } from "../promise-modal-host.ts";
import { CopyButton } from "../solid/copy-button.tsx";

registerEnglishCatalog(registerChatMentionInviteEnglish);

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type DirectoryState = "offline" | "connected" | "changed";
type InviteStatus = Invite["status"] | "unavailable" | "offline" | undefined;
type RegisteredInvite = CreatedInvite & { profileId: string };
type MentionPerson = UsersMentionableResult["users"][number];

const sessionRoles = (roles: readonly Role[]) =>
  grantableRoles([...roles]).filter((role) => role.defined && role.sessions !== "none");

type InviteState = Pick<Invite, "inviteId" | "status" | "expiresAt"> & {
  existingProfile?: { id: string } | undefined;
};

const membershipInvites = (inventory: Membership): InviteState[] =>
  inventory.invites
    .filter((invite) => invite.kind === "member")
    .map((invite) => ({
      inviteId: invite.inviteId,
      status: invite.pending ? "pending" : "open",
      expiresAt: invite.expiresAtMs / 1000,
      existingProfile: invite.profileId ? { id: invite.profileId } : undefined,
    }));

const currentStatus = (invite: InviteState, now: number) =>
  invite.status === "open" && invite.expiresAt * 1000 <= now ? "expired" : invite.status;

const selectablePerson = (
  person: MentionPerson | undefined,
  invites: InviteState[],
  now: number,
) =>
  person?.invitePending &&
  !invites.some(
    (invite) =>
      invite.existingProfile?.id === person.profileId &&
      (currentStatus(invite, now) === "open" || invite.status === "pending"),
  )
    ? undefined
    : person;

export function showMentionInviteDialog(params: {
  client: GatewayBrowserClient;
  email: string;
  resolvePerson: (email: string, profileId: string) => Promise<MentionPerson | undefined>;
  subscribeEvents: GatewayBrowserClient["addEventListener"];
  subscribeDirectory: (listener: (state: DirectoryState) => void) => () => void;
}): Promise<MentionPerson | undefined> {
  const lifetime = { signal: openClawIdFeatureSignal(), value: undefined };
  return withPromiseModalHost<MentionPerson | undefined>(lifetime, (modal) => {
    modal.render(() => {
      const [link, setLink] = createSignal<Link | Membership | null>(null);
      const [ownerBrowser, setOwnerBrowser] = createSignal<boolean | null>(null);
      const [email, setEmail] = createSignal(EMAIL.test(params.email) ? params.email : "");
      const [selected, setSelected] = createSignal<MemberRole>();
      const [confirmAdmin, setConfirmAdmin] = createSignal(false);
      const [confirmMember, setConfirmMember] = createSignal(false);
      const [busy, setBusy] = createSignal(false);
      const [error, setError] = createSignal<string | null>(null);
      const [created, setCreated] = createSignal<RegisteredInvite>();
      const [person, setPerson] = createSignal<MentionPerson>();
      const [inviteStatus, updateStatus] = createSignal<InviteStatus>();
      let heading: HTMLHeadingElement | undefined;
      let copyButton: HTMLButtonElement | undefined;
      let closeButton: HTMLButtonElement | undefined;
      let primaryButton: HTMLButtonElement | undefined;
      const preserveFocus = (button: HTMLButtonElement | undefined) => {
        if (button?.matches(":focus")) {
          heading?.focus({ preventScroll: true });
        }
      };
      const setInviteStatus = (status: InviteStatus) => {
        if (status !== "open") {
          preserveFocus(copyButton);
        }
        updateStatus(status);
      };
      const inviteMessage = () => {
        const state = inviteStatus();
        if (!state) {
          return undefined;
        }
        if (state === "open") {
          return t("chat.mentions.inviteShare", { expiry: formatDay(created()!.expiresAt) });
        }
        return t(
          {
            offline: "chat.mentions.inviteOffline",
            pending: "chat.mentions.inviteWaiting",
            approved: "chat.mentions.inviteApproved",
            denied: "chat.mentions.inviteDenied",
            expired: "chat.mentions.inviteExpired",
            unavailable: "chat.mentions.inviteUnavailable",
          }[state],
        );
      };
      let connected = true;
      let previewVersion = 0;
      let inserting = false;
      let emailInput: HTMLInputElement | undefined;
      const roles = () => sessionRoles(link()?.roles ?? []);
      const roleIn = (choices: Role[]) =>
        choices.find((entry) => entry.name === selected()) ??
        choices.find((entry) => entry.defined && entry.sessions === "invited") ??
        choices[0];
      const role = () => roleIn(roles());
      const request = <T,>(method: string, body: Record<string, unknown> = {}) =>
        params.client.request<T>(method, body);
      const beginRefresh = () => {
        preserveFocus(primaryButton);
        setBusy(true);
        return ++previewVersion;
      };
      const refreshRecipient = async (mention = false, initial?: RegisteredInvite) => {
        const registered = initial ?? created();
        if (!registered) {
          return;
        }
        inserting = mention;
        changes.cancel();
        const version = beginRefresh();
        const current = () => !modal.settled && (mention || version === previewVersion);
        const now = Date.now();
        const recipient = params
          .resolvePerson(registered.email, registered.profileId)
          .catch(() => null);
        try {
          let invites: InviteState[] | undefined;
          if (!initial) {
            const source = link();
            invites =
              source && "revision" in source
                ? membershipInvites(await readMembership(request, source))
                : ((await request<{ link: Link }>("openclawId.people")).link.invites ?? []);
            if (!modal.settled && version === previewVersion) {
              const saved = invites.find((invite) => invite.inviteId === registered.inviteId);
              setInviteStatus(saved ? currentStatus(saved, now) : "unavailable");
              if (!mention) {
                setPerson(selectablePerson(person(), invites, now));
              }
            }
          }
          const resolved = await recipient;
          const next = resolved && invites ? selectablePerson(resolved, invites, now) : resolved;
          if (mention && next) {
            modal.finish(next);
          } else if (current()) {
            if (next) {
              preserveFocus(closeButton);
            }
            setPerson(next ?? undefined);
            setError(next === null ? t("chat.mentions.inviteLookupFailed") : null);
          }
        } catch {
          if (current()) {
            setInviteStatus(undefined);
            setError(t("chat.mentions.inviteRefreshFailed"));
          }
        } finally {
          if (current()) {
            inserting = false;
            setBusy(false);
          }
        }
      };
      const changes = createPeopleRefreshTimer(() => void refreshRecipient());
      const invalidatePreview = (reason: "expired" | "people" | "offline" | "connected") => {
        changes.cancel();
        beginRefresh();
        if (reason === "expired" || reason === "offline") {
          setInviteStatus(reason);
        } else if (reason === "connected" || inviteStatus() === "open") {
          setInviteStatus(undefined);
        }
        if (inserting || !connected) {
          setPerson(undefined);
          setError(null);
        } else if (reason === "people") {
          changes.schedule();
        } else {
          void refreshRecipient();
        }
      };
      const expiry = createTimeout(() => {
        if (inviteStatus() === "open") {
          invalidatePreview("expired");
        }
      });
      const onDirectoryChange = (state: DirectoryState) => {
        if (state === "changed") {
          modal.finish(undefined);
          return;
        }
        connected = state === "connected";
        if (created()) {
          invalidatePreview(state);
        }
      };
      const onGatewayEvent: GatewayEventListener = ({ event, payload }) => {
        if (
          event === "openclawId.people.changed" &&
          asNullableRecord(payload)?.activityOnly !== true &&
          connected &&
          created()
        ) {
          invalidatePreview("people");
        }
      };
      onSettled(() => {
        void (async () => {
          const summary = await request<{ link: Link }>("openclawId.status");
          if (modal.settled) {
            return;
          }
          if (usesMembership(summary.link)) {
            const inventory = await readMembership(request, summary.link);
            if (modal.settled) {
              return;
            }
            setLink(inventory);
            setOwnerBrowser(true);
          } else {
            const { link: next } = await request<{ link: Link }>("openclawId.people");
            const own = await thisOwnerDevice(next).catch(() => undefined);
            if (modal.settled) {
              return;
            }
            setLink(next);
            setOwnerBrowser(Boolean(own));
          }
          emailInput?.focus();
        })().catch((failure: unknown) => {
          if (!modal.settled) {
            setError(peopleError(failure, "load", (text) => text).message);
          }
        });
        const stop = params.subscribeEvents(onGatewayEvent);
        const stopDirectory = params.subscribeDirectory(onDirectoryChange);
        return () => {
          stopDirectory();
          stop();
          changes.cancel();
        };
      });
      const memberIn = (source: Link | Membership | null) => {
        const address = email().trim().toLowerCase();
        return source?.members?.find((member) => member.email?.trim().toLowerCase() === address);
      };
      const existingMember = () => memberIn(link());
      const submit = async (confirmedAdmin: boolean) => {
        const address = email().trim().toLowerCase();
        const chosen = role();
        const source = link();
        if (!source || !ownerBrowser() || busy() || !chosen || !EMAIL.test(address)) {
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
          const made =
            "revision" in source
              ? await createMembershipInvite(
                  request,
                  source,
                  address,
                  chosen.name,
                  confirmedAdmin,
                  { placeholder: true },
                )
              : await createInvite(
                  request,
                  (await request<{ link: Link }>("openclawId.people")).link,
                  address,
                  chosen.name,
                  confirmedAdmin,
                  { placeholder: true },
                );
          if (modal.settled) {
            return;
          }
          if (!made.profileId) {
            throw new Error("This Gateway cannot mention invitees yet. Update it and try again.");
          }
          const registered = { ...made, profileId: made.profileId };
          setCreated(registered);
          expiry.schedule(registered.expiresAt * 1000 - Date.now());
          setInviteStatus(connected ? "open" : "offline");
          if (connected) {
            void refreshRecipient(false, registered);
          }
        } catch (failure) {
          if (failure instanceof RoleClassificationChangedError) {
            setConfirmAdmin(true);
          }
          const message = peopleError(failure, "update", (text) => text).message;
          if ("revision" in source) {
            const current = await readMembership(request, source).catch(() => undefined);
            if (modal.settled) {
              return;
            }
            if (
              current &&
              (current.revision !== source.revision || current.digest !== source.digest)
            ) {
              const next = roleIn(sessionRoles(current.roles ?? []));
              setLink(current);
              setConfirmAdmin(Boolean(next?.defined && next.admin));
              setConfirmMember(memberIn(current) !== undefined);
            }
          }
          setError(message);
          setBusy(false);
        }
      };
      return (
        <openclaw-modal-dialog
          class="openclaw-id-owner-dialog chat-mention-invite"
          label={t("chat.mentions.inviteTitle")}
          description={created() ? (error() ?? inviteMessage()) : t("chat.mentions.inviteBody")}
          onModal-cancel={() => modal.finish(undefined)}
        >
          <div class="exec-approval-card chat-mention-invite__card">
            <h2 ref={(element) => (heading = element)} tabindex="-1" class="exec-approval-title">
              {t("chat.mentions.inviteTitle")}
            </h2>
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
                  <p class="ocid-access__hint">
                    {t("chat.mentions.inviteCreated", { email: made().email })}
                  </p>
                  <Show when={inviteStatus() === "open"}>
                    <div class="ocid-access__link-copy">
                      <code class="ocid-access__url" title={made().url}>
                        {made().url}
                      </code>
                      <CopyButton
                        ref={(element) => (copyButton = element)}
                        text={made().url}
                        idleLabel={t("chat.mentions.inviteCopy")}
                      />
                    </div>
                  </Show>
                  <Show when={inviteStatus()}>
                    <p class="ocid-access__hint" role="status">
                      {inviteMessage()}
                    </p>
                  </Show>
                  <Show when={error()}>
                    {(message) => (
                      <p class="ocid-access__role-notice" role="alert">
                        {message()}
                      </p>
                    )}
                  </Show>
                  <Show
                    when={
                      !person() &&
                      !busy() &&
                      !error() &&
                      (inviteStatus() === "open" ||
                        inviteStatus() === "pending" ||
                        inviteStatus() === "approved")
                    }
                  >
                    <p class="ocid-access__role-notice" role="alert">
                      {t("chat.mentions.inviteNotMentionable")}
                    </p>
                  </Show>
                  <openclaw-modal-actions>
                    <Show when={!person() || error()}>
                      <button
                        ref={(element) => (closeButton = element)}
                        type="button"
                        class="btn"
                        onClick={() => modal.finish(undefined)}
                      >
                        {t("common.close")}
                      </button>
                    </Show>
                    <Show when={person() || error()}>
                      <button
                        ref={(element) => (primaryButton = element)}
                        type="button"
                        class="btn primary"
                        disabled={busy()}
                        aria-busy={latest(busy) ? "true" : undefined}
                        onClick={() => void refreshRecipient(!error())}
                      >
                        {error() ? t("common.retry") : t("chat.mentions.inviteMention")}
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
