import { createSignal, For, latest, onSettled, Show } from "solid-js";
import type { MemberRole } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { roleText } from "./access-text.ts";
import { createInviteLinkState } from "./invite-link.ts";
import { RoleClassificationChangedError, type CreatedInvite } from "./invites.ts";
import { Avatar } from "./people-avatar.tsx";
import { inviteGuidance, type PeopleError } from "./people-error.ts";
import { formatDay, roleName } from "./people-format.ts";
import type { PeopleMotion } from "./people-motion.ts";
import { OperationError } from "./people-operation-error.tsx";
import { administratorWarning, definedRoles, grantableRoles } from "./people-roles.ts";
import { RolePicker } from "./role-picker.tsx";
import { SandboxRoleNotice, type SandboxSetup } from "./sandbox-role-notice.tsx";
import type { ExistingProfile, Invite, Role } from "./types.ts";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function InviteForm(props: {
  sandboxSetup?: SandboxSetup;
  motion: PeopleMotion;
  disabled: boolean;
  busy?: boolean;
  roles: Role[];
  invites?: Invite[];
  error?: PeopleError | null;
  redact?: (text: string) => string;
  existingProfiles?: ExistingProfile[];
  isCurrent: (invite: CreatedInvite) => boolean | undefined;
  invitesCurrent?: boolean;
  onRetry: (invite: CreatedInvite) => Promise<CreatedInvite | undefined>;
  onReset?: () => void;
  onCreate: (
    email: string,
    role: MemberRole,
    confirmedAdmin: boolean,
    existingProfileId?: string,
  ) => Promise<CreatedInvite | undefined>;
}) {
  const [email, setEmail] = createSignal("");
  const [existingProfileId, setExistingProfileId] = createSignal("");
  const [selected, setRole] = createSignal<MemberRole>();
  const roles = () => definedRoles(props.roles);
  const grantable = () => grantableRoles(props.roles);
  const selectedRole = () => roles().find((role) => role.name === selected()) ?? grantable()[0];
  const canInvite = () => selectedRole()?.sandbox?.ready !== false;
  const [confirmAdmin, setConfirmAdmin] = createSignal(false);
  const [created, setCreated] = createSignal<(CreatedInvite & { role: MemberRole }) | null>(null);
  const [copied, setCopied] = createSignal(false);
  let emailInput!: HTMLInputElement;
  let inviteStatus!: HTMLDivElement;
  let inviteAgain!: HTMLButtonElement;
  let inviteAction!: HTMLButtonElement;
  const wrongTarget = () => {
    const invite = created();
    return invite && props.isCurrent(invite) === false;
  };
  const link = createInviteLinkState(
    created,
    () => {
      const invite = created();
      if (
        invite?.publication === "ready" &&
        props.invitesCurrent &&
        props.isCurrent(invite) &&
        invite.expiresAt * 1000 > Date.now() &&
        props.invites?.some((row) => row.inviteId === invite.registration.inviteId) === false
      ) {
        return {
          inviteEnded: true,
          message:
            "This invitation is no longer available. Select Invite someone to create a new one.",
          diagnostic: "",
        };
      }
      return props.error;
    },
    () => inviteAgain,
    () => (wrongTarget() ? undefined : props.invites),
  );
  const guidance = () => {
    if (wrongTarget()) {
      return { message: roleText("returnToInvitation"), diagnostic: "" };
    }
    const publication = created()?.publication;
    return !props.error && publication && publication !== "ready"
      ? inviteGuidance(publication, props.redact ?? ((text) => text))
      : props.error;
  };
  const submit = async (confirmedAdmin = false) => {
    const invitedRole = selectedRole()?.name;
    if (!invitedRole || !canInvite() || props.disabled || !EMAIL.test(email().trim())) {
      return;
    }
    let made: CreatedInvite | undefined;
    try {
      made = await props.onCreate(
        email().trim().toLowerCase(),
        invitedRole,
        confirmedAdmin,
        existingProfileId() || undefined,
      );
    } catch (error) {
      if (!(error instanceof RoleClassificationChangedError)) {
        throw error;
      }
      setConfirmAdmin(true);
      return;
    }
    if (made && emailInput.isConnected) {
      props.motion.update(() => {
        setCreated({ ...made, role: invitedRole });
        setCopied(false);
        setEmail("");
        setExistingProfileId("");
      });
      onSettled(() =>
        (made.publication === "ready" || link.ended() || wrongTarget()
          ? inviteAgain
          : inviteAction
        ).focus(),
      );
    }
  };
  const restoreActionFocus = (element: HTMLElement) => () => {
    if (element.contains(document.activeElement)) {
      (props.disabled ? inviteStatus : inviteAgain).focus();
    }
  };
  const showAction = (invite: CreatedInvite) =>
    props.isCurrent(invite) ?? invite.publication !== "ready";
  const copy = async (invite: CreatedInvite) => {
    if (!link.canUse() || invite.publication !== "ready" || !props.isCurrent(invite)) {
      return;
    }
    try {
      await navigator.clipboard.writeText(invite.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const retry = async (invite: CreatedInvite & { role: MemberRole }) => {
    if (props.disabled || !props.isCurrent(invite) || !link.canUse()) {
      return;
    }
    try {
      const recovered = await props.onRetry(invite);
      if (recovered) {
        props.motion.update(() => setCreated({ ...recovered, role: invite.role }));
      }
    } catch (error) {
      if (!(error instanceof RoleClassificationChangedError)) {
        throw error;
      }
    } finally {
      onSettled(() => {
        if (document.activeElement === document.body) {
          (link.ended() ? inviteAgain : inviteAction)?.focus();
        }
      });
    }
  };
  return (
    <section class="ocid-access__section" aria-labelledby="ocid-access-invite">
      <h3 id="ocid-access-invite">Invite someone</h3>
      <p class="ocid-access__hint">
        Choose their access, then send them the link. You approve their request here.
        <Show when={!created()}> The link expires in 7 days.</Show>
      </p>
      <div class="ocid-access__invite-card" ref={props.motion.group({ watchContent: true })}>
        <Show
          when={created()}
          keyed
          fallback={
            <form
              class="ocid-access__form"
              onSubmit={(event) => {
                event.preventDefault();
                if (
                  !props.disabled &&
                  canInvite() &&
                  selectedRole() &&
                  EMAIL.test(email().trim())
                ) {
                  if (selectedRole()?.admin) {
                    setConfirmAdmin(true);
                  } else {
                    void submit();
                  }
                }
              }}
            >
              <label class="ocid-access__profile-select">
                <span>
                  Existing person on this claw <span class="ocid-access__hint">(optional)</span>
                </span>
                <select
                  class="settings-input"
                  aria-label="Existing person on this claw"
                  value={existingProfileId()}
                  disabled={props.disabled}
                  onChange={(event) => setExistingProfileId(event.currentTarget.value)}
                >
                  <option value="">Create a new person</option>
                  <For each={props.existingProfiles ?? []} keyed={(profile) => profile.id}>
                    {(profile) => (
                      <option value={profile().id}>{profile().displayName || profile().id}</option>
                    )}
                  </For>
                </select>
                <span class="ocid-access__hint">
                  They join as this person after you approve. Their existing conversations stay with
                  them.
                </span>
              </label>
              <input
                ref={(element) => (emailInput = element)}
                class="settings-input"
                type="email"
                aria-label="Email address to invite"
                placeholder="name@example.com"
                autocomplete="off"
                spellcheck="false"
                value={email()}
                disabled={props.disabled}
                onInput={(event) => {
                  setEmail(event.currentTarget.value);
                  setConfirmAdmin(false);
                }}
              />
              <RolePicker
                role={selectedRole()?.name ?? ""}
                roles={props.roles}
                disabled={props.disabled || grantable().length === 0}
                onSelect={(role) => {
                  setRole(role);
                  setConfirmAdmin(false);
                }}
              />
              <button
                type="submit"
                class="btn primary"
                disabled={
                  props.disabled || !selectedRole() || !canInvite() || !EMAIL.test(email().trim())
                }
                aria-busy={props.busy ? "true" : undefined}
              >
                <span class="btn__label">Create invite link</span>
                <Show when={props.busy}>
                  <span class="btn__spinner" aria-hidden="true" />
                </Show>
              </button>
              <Show when={roles().length === 0}>
                <p class="ocid-access__role-notice" role="status">
                  {roleText(props.roles.some((role) => role.defined) ? "noUsableRoles" : "noRoles")}
                </p>
              </Show>
              <Show when={confirmAdmin() && selectedRole()?.admin}>
                <div class="ocid-access__confirmation ocid-access__role-notice">
                  <p role="note">{administratorWarning(selectedRole()?.name)}</p>
                  <div class="ocid-access__actions">
                    <button
                      type="button"
                      class="btn btn--sm"
                      disabled={props.disabled}
                      onClick={() => setConfirmAdmin(false)}
                    >
                      {roleText("cancel")}
                    </button>
                    <button
                      type="button"
                      class="btn primary btn--sm"
                      disabled={props.disabled}
                      onClick={() => void submit(true)}
                    >
                      {roleText("adminInvite")}
                    </button>
                  </div>
                </div>
              </Show>
            </form>
          }
        >
          {(made) => (
            <div class="ocid-access__created">
              <Avatar name={made.email} />
              <div
                ref={(element) => (inviteStatus = element)}
                class="ocid-access__person"
                role="status"
                tabindex="-1"
              >
                <div class="ocid-access__title">{made.email}</div>
                <p class="ocid-access__hint">
                  {roleName(made.role)} invite
                  <Show when={!link.ended()}> · expires {formatDay(made.expiresAt)}</Show>
                </p>
              </div>
              <button
                ref={(element) => (inviteAgain = element)}
                type="button"
                class="ocid-access__invite-again"
                disabled={props.disabled}
                onClick={() => {
                  props.onReset?.();
                  props.motion.update(() => {
                    setCreated(null);
                    setRole(undefined);
                    setConfirmAdmin(false);
                  });
                  onSettled(() => emailInput.focus());
                }}
              >
                Invite someone
              </button>
              <Show when={!link.ended() && showAction(made)}>
                <Show
                  when={made.publication === "ready"}
                  fallback={
                    <div class="ocid-access__link">
                      <div class="ocid-access__actions" ref={elementRef(restoreActionFocus)}>
                        <button
                          ref={(element) => (inviteAction = element)}
                          type="button"
                          class="btn primary btn--sm"
                          aria-label={`Retry invitation for ${made.email}`}
                          disabled={props.disabled || !props.isCurrent(made)}
                          aria-busy={props.busy ? "true" : undefined}
                          onClick={() => void retry(made)}
                        >
                          Retry
                        </button>
                      </div>
                    </div>
                  }
                >
                  <div class="ocid-access__link">
                    <div class="ocid-access__link-copy" ref={elementRef(restoreActionFocus)}>
                      <code class="ocid-access__url" title={made.url}>
                        {made.url}
                      </code>
                      <button
                        type="button"
                        class="btn primary btn--sm"
                        ref={(element) => (inviteAction = element)}
                        aria-label={latest(copied) ? "Copied" : "Copy link"}
                        onClick={() => void copy(made)}
                      >
                        <span role="status">{latest(copied) ? "Copied" : "Copy link"}</span>
                      </button>
                    </div>
                    <p class="ocid-access__hint">
                      Send this link privately. Anyone with it can request access, but only you can
                      approve them.
                    </p>
                  </div>
                </Show>
              </Show>
            </div>
          )}
        </Show>
        <Show when={!created()}>
          <SandboxRoleNotice roles={props.roles} setup={props.sandboxSetup} />
        </Show>
        <OperationError error={link.ended() ?? guidance()} page />
      </div>
      <p class="ocid-access__hint" id="ocid-access-role-hint">
        Invites cannot grant owner access. Connected services keep their own permissions.
      </p>
    </section>
  );
}
