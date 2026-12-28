import { createSignal, createUniqueId, For, Show } from "solid-js";
import { Radio } from "../../components/solid/radio.tsx";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { DetailHeader } from "./access-details.tsx";
import { rolesByAccess, roleSummary, roleTitle } from "./access-format.ts";
import type { AccessModel } from "./access-model.ts";
import { roleText } from "./access-text.ts";
import { CodeModeRoleNotice } from "./code-mode-role-notice.tsx";
import { createMembershipInvite } from "./invites.ts";
import { administratorWarning, definedRoles, grantableRoles, roleOptions } from "./people-roles.ts";
import { SandboxRoleNotice } from "./sandbox-role-notice.tsx";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function InviteScreen(props: { page: AccessModel }) {
  const radioName = createUniqueId();
  const [email, setEmail] = createSignal("");
  const [profileId, setProfileId] = createSignal("");
  const [picked, setPicked] = createSignal<string>();
  const [confirming, setConfirming] = createSignal(false);
  let emailInput: HTMLInputElement | undefined;
  let submit: HTMLButtonElement | undefined;
  let mayFocusLink = () => false;
  const cancelAdministrator = () => {
    setConfirming(false);
    queueMicrotask(() => submit && focusProgrammatically(submit));
  };
  const inviteAnother = () => {
    setPicked(undefined);
    setConfirming(false);
    props.page.setCreatedInvite(undefined);
    queueMicrotask(() => emailInput && focusProgrammatically(emailInput));
  };
  const [copyState, setCopyState] = createSignal<"copied" | "copyFailed">();
  const roles = () => rolesByAccess(props.page.roles());
  const grantable = () => {
    const names = new Set(grantableRoles(roles()).map((entry) => entry.name));
    return roles().filter((entry) => names.has(entry.name));
  };
  const role = () =>
    grantable().find((entry) => entry.name === picked()) ??
    grantable().find((entry) => entry.defined && entry.sessions !== "none") ??
    grantable()[0];
  const profiles = () => props.page.inventory().existingProfiles ?? [];
  const ready = () => !props.page.disabled() && Boolean(role()) && EMAIL.test(email().trim());
  const create = (confirmedAdmin: boolean) => {
    const selected = role();
    if (!selected || !ready()) {
      return;
    }
    const existing = profileId();
    void props.page.run(
      (gateway, inventory) =>
        createMembershipInvite(
          gateway,
          inventory,
          email().trim().toLowerCase(),
          selected.name,
          confirmedAdmin,
          existing ? { profileId: existing } : undefined,
        ),
      {
        done: (made, mayFocus) => {
          mayFocusLink = mayFocus;
          props.page.setCreatedInvite(made);
          setCopyState(undefined);
          setPicked(undefined);
          setConfirming(false);
          setEmail("");
          setProfileId("");
        },
      },
    );
  };
  const copy = async (url: string) => {
    setCopyState((await copyToClipboard(url)) ? "copied" : "copyFailed");
  };
  return (
    <Show
      when={props.page.createdInvite()}
      fallback={
        <>
          <DetailHeader title={roleText("inviteSomeone")} />
          <form
            class="access-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (role()?.admin) {
                setConfirming(ready());
              } else {
                create(false);
              }
            }}
          >
            <label class="access-field">
              <span>{roleText("email")}</span>
              <input
                ref={(element) => (emailInput = element)}
                class="settings-input"
                type="email"
                inputmode="email"
                placeholder="name@example.com"
                autocomplete="off"
                autocapitalize="none"
                spellcheck="false"
                value={email()}
                onInput={(event) => {
                  setEmail(event.currentTarget.value);
                  setConfirming(false);
                }}
              />
            </label>
            <fieldset class="access-field access-roles">
              <legend>{roleText("whatCanTheyDo")}</legend>
              <div class="settings-group">
                <For each={roles()} keyed={(entry) => entry.name}>
                  {(entry) => (
                    <Radio
                      class="settings-row access-roles__option"
                      name={radioName}
                      value={entry().name}
                      checked={role()?.name === entry().name}
                      disabled={!grantable().some((option) => option.name === entry().name)}
                      onChange={() => {
                        setPicked(entry().name);
                        setConfirming(false);
                      }}
                    >
                      <span class="settings-row__text">
                        <span class="settings-row__title">{roleTitle(entry().name)}</span>
                        <span class="settings-row__desc">{roleSummary(entry())}</span>
                      </span>
                    </Radio>
                  )}
                </For>
              </div>
              <Show when={!definedRoles(roles()).length}>
                <p class="access-note" role="status">
                  {roleText(roles().length ? "noUsableRoles" : "noRoles")}
                </p>
              </Show>
              <Show when={role()}>
                {(entry) => (
                  <details class="access-more">
                    <summary>{roleText("moreAbout", { role: roleTitle(entry().name) })}</summary>
                    <p class="access-note">
                      {
                        roleOptions(roles()).find((option) => option.value === entry().name)
                          ?.description
                      }
                    </p>
                  </details>
                )}
              </Show>
            </fieldset>
            <Show when={profiles().length}>
              <label class="access-field">
                <span>{roleText("whoIsThis")}</span>
                <select
                  class="settings-select"
                  value={profileId()}
                  onChange={(event) => setProfileId(event.currentTarget.value)}
                >
                  <option value="">{roleText("someoneNew")}</option>
                  <For each={profiles()} keyed={(profile) => profile.id}>
                    {(profile) => (
                      <option value={profile().id}>{profile().displayName || profile().id}</option>
                    )}
                  </For>
                </select>
              </label>
            </Show>
            <SandboxRoleNotice roles={roles()} setup={props.page.sandboxSetup} />
            <CodeModeRoleNotice roles={roles()} />
            <Show
              when={confirming() && role()?.admin}
              fallback={
                <div class="access-action">
                  <button
                    ref={(element) => (submit = element)}
                    type="submit"
                    class="btn primary access-action__button"
                    disabled={!ready()}
                    aria-busy={props.page.busy() ? "true" : undefined}
                  >
                    {roleText("createLink")}
                  </button>
                  <p class="access-note">{roleText("createLinkNext")}</p>
                </div>
              }
            >
              <div class="access-action">
                <p class="access-note" role="alert">
                  {administratorWarning(role()?.name)}
                </p>
                <div class="access-action__buttons access-action__buttons--fill">
                  <button
                    ref={(element) => queueMicrotask(() => focusProgrammatically(element))}
                    type="button"
                    class="btn"
                    onClick={cancelAdministrator}
                  >
                    {roleText("cancel")}
                  </button>
                  <button
                    type="button"
                    class="btn primary"
                    disabled={!ready()}
                    onClick={() => create(true)}
                  >
                    {roleText("createLink")}
                  </button>
                </div>
              </div>
            </Show>
          </form>
        </>
      }
    >
      {(made) => (
        <>
          <DetailHeader title={roleText("linkReady", { email: made().email })} />
          <div class="access-form">
            <div class="settings-group access-link">
              <code dir="ltr">{made().url}</code>
            </div>
            <div class="access-action">
              <button
                ref={(element) =>
                  queueMicrotask(() => mayFocusLink() && focusProgrammatically(element))
                }
                type="button"
                class="btn primary access-action__button"
                aria-label={roleText(copyState() ?? "copyLink")}
                onClick={() => void copy(made().url)}
              >
                <span role="status">{roleText(copyState() ?? "copyLink")}</span>
              </button>
              <p class="access-note">{roleText("linkOnce")}</p>
            </div>
            <div class="access-action__buttons">
              <button type="button" class="btn" onClick={inviteAnother}>
                {roleText("inviteAnother")}
              </button>
              <button
                type="button"
                class="btn"
                onClick={() => {
                  props.page.setCreatedInvite(undefined);
                  props.page.go({}, { replace: true });
                }}
              >
                {roleText("done")}
              </button>
            </div>
          </div>
        </>
      )}
    </Show>
  );
}
