/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import {
  defineControlUiPlugin,
  type ControlUiHost,
  type ControlUiView,
} from "openclaw/plugin-sdk/control-ui";
import { createEffect, createSignal, For, Show } from "solid-js";
import type { VisitorInventory } from "./admin.js";
import type { VisitorInviteDetails, VisitorRevokeDetails } from "./tool-results.js";
import "./control-ui.css";

type Grant = VisitorInventory["grants"][number];
type Intent = { action: "invite" } | { action: "renew" | "revoke"; grant: Grant };
type Recovery = {
  message: string;
  grantId?: string;
  phase: "refresh" | "locate" | "ready";
};
type Cancellation = {
  outcome: VisitorRevokeDetails["outcome"];
  stop: VisitorRevokeDetails["stop"]["status"];
  recovery?: string;
};

function target(row: VisitorInventory["unmanaged"][number]) {
  return row.email ?? "GitHub account " + row.githubAccountId;
}

function grantLabel(grant: Grant) {
  return [
    target(grant),
    grant.invitedGithubLogin && "Invited as @" + grant.invitedGithubLogin,
    grant.githubLogin && "Verified profile: @" + grant.githubLogin,
  ]
    .filter(Boolean)
    .join(" · ");
}

function isRejectedMutation(error: unknown) {
  if (!(error instanceof Error) || !("details" in error)) {
    return false;
  }
  const details = error.details;
  return (
    details !== null &&
    typeof details === "object" &&
    "mutationAccepted" in details &&
    details.mutationAccepted === false
  );
}

function available(host: ControlUiHost) {
  return !host.signal.aborted && host.connection.canAdmin;
}

function Visitors(props: { host: ControlUiHost; current: () => boolean; connected: boolean }) {
  const [inventory, setInventory] = createSignal<VisitorInventory>();
  const [busy, setBusy] = createSignal(true);
  const disabled = () => busy() || !props.connected;
  const [failure, setFailure] = createSignal("");
  const [recovery, setRecovery] = createSignal<Recovery>();
  const writeFailure = () => {
    const current = recovery();
    return current
      ? current.message +
          (current.phase === "locate"
            ? " Use Show more to inspect the affected invitation or finish the inventory."
            : "")
      : "";
  };
  const actionsDisabled = () => disabled() || Boolean(recovery() && recovery()?.phase !== "ready");
  const [notice, setNotice] = createSignal("");
  const [invitation, setInvitation] = createSignal<VisitorInviteDetails>();
  const [intent, setIntent] = createSignal<Intent>();
  const [github, setGithub] = createSignal(false);
  const [forever, setForever] = createSignal(false);
  let dialog!: HTMLDialogElement;
  let pending = false;

  async function load(cursor?: string) {
    if (
      !props.current() ||
      !props.host.connection.connected ||
      pending ||
      (cursor && recovery()?.phase === "refresh")
    ) {
      return;
    }
    pending = true;
    setBusy(true);
    setFailure("");
    if (!cursor) {
      setRecovery((current) => current && { ...current, phase: "refresh" });
    }
    try {
      const page = await props.host.request<VisitorInventory>(
        "visitor-access.admin.list",
        cursor ? { cursor } : {},
      );
      if (!props.current()) {
        return;
      }
      setInventory((previous) =>
        cursor && previous
          ? {
              ...page,
              grants: [...previous.grants, ...page.grants],
              unmanaged: [...previous.unmanaged, ...page.unmanaged],
            }
          : page,
      );
      setRecovery((current) => {
        if (!current || (cursor && current.phase === "ready")) {
          return current;
        }
        const found = current.grantId && page.grants.some((row) => row.grantId === current.grantId);
        return { ...current, phase: found || !page.nextCursor ? "ready" : "locate" };
      });
    } catch (error) {
      if (props.current()) {
        setFailure("Could not load visitors. Refresh to try again. " + describe(error));
      }
    } finally {
      pending = false;
      if (props.current()) {
        setBusy(false);
      }
    }
  }

  function describe(error: unknown) {
    return error instanceof Error ? props.host.redact(error.message) : "";
  }

  function open(next: Intent) {
    if (actionsDisabled()) {
      return;
    }
    setIntent(next);
    setGithub(false);
    setForever(false);
    setFailure("");
    setRecovery(undefined);
  }

  async function submit(form: HTMLFormElement) {
    const selected = intent();
    if (
      !selected ||
      pending ||
      writeFailure() ||
      !props.current() ||
      !props.host.connection.connected
    ) {
      return;
    }
    const data = new FormData(form);
    pending = true;
    setBusy(true);
    setNotice("");
    setFailure("");
    setInvitation(undefined);
    try {
      if (selected.action === "revoke") {
        const result = await props.host.request<Cancellation>("visitor-access.admin.revoke", {
          grantId: selected.grant.grantId,
        });
        if (!props.current()) {
          return;
        }
        setNotice(
          result.outcome === "not_found"
            ? "Invitation already absent."
            : result.stop === "unconfirmed"
              ? "Invitation revoked. " + result.recovery
              : "Invitation revoked.",
        );
      } else {
        const note = String(data.get("note") ?? "").trim();
        const result = await props.host.request<VisitorInviteDetails>(
          "visitor-access.admin." + selected.action,
          {
            ...(selected.action === "invite"
              ? { [github() ? "github" : "email"]: String(data.get("identity")).trim() }
              : { grantId: selected.grant.grantId }),
            ...(forever() ? { forever: true } : { days: Number(data.get("days")) }),
            ...(note ? { note } : {}),
          },
        );
        if (!props.current()) {
          return;
        }
        setInvitation(result);
      }
      dialog.close();
      pending = false;
      await load();
    } catch (error) {
      if (props.current()) {
        if (isRejectedMutation(error)) {
          setFailure(describe(error));
        } else {
          const label =
            selected.action === "invite"
              ? String(data.get("identity")).trim()
              : grantLabel(selected.grant);
          setRecovery({
            message:
              "The operation outcome could not be confirmed for " +
              label +
              ". Review the visitor list before trying again. " +
              describe(error),
            ...(selected.action === "invite" ? {} : { grantId: selected.grant.grantId }),
            phase: "refresh",
          });
        }
      }
    } finally {
      pending = false;
      if (props.current()) {
        setBusy(false);
      }
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (props.current() && invitation()?.invitationText === text) {
        setNotice("Invitation copied.");
      }
    } catch {
      if (props.current() && invitation()?.invitationText === text) {
        setNotice("Select the invitation text and copy it manually.");
      }
    }
  }

  createEffect(
    () => props.connected,
    (connected) => {
      if (connected) {
        void load();
      }
    },
  );
  createEffect(intent, (selected) => {
    if (selected && props.current()) {
      dialog.showModal();
    }
  });
  return (
    <section class="visitor-admin">
      <header>
        <div>
          <h1>Visitors</h1>
          <p>Manage invitations to this Gateway.</p>
        </div>
        <div class="visitor-actions">
          <button disabled={disabled()} onClick={() => void load()}>
            Refresh
          </button>
          <button
            class="primary"
            disabled={actionsDisabled() || !inventory()}
            onClick={() => open({ action: "invite" })}
          >
            Invite visitor
          </button>
        </div>
      </header>
      <Show when={!intent() && failure()}>
        <p role="alert">{failure()}</p>
      </Show>
      <Show when={!intent() && writeFailure()}>
        <p role="alert">{writeFailure()}</p>
      </Show>
      <Show when={busy() && !inventory()}>
        <p role="status">Loading visitors…</p>
      </Show>
      <Show when={invitation()}>
        {(result) => (
          <section class="visitor-card">
            <header>
              <h2>{result().outcome === "invited" ? "Invitation ready" : "Invitation renewed"}</h2>
              <button onClick={() => void copy(result().invitationText)}>Copy invitation</button>
            </header>
            <p class="visitor-text">{result().invitationText}</p>
            <p>{result().gatewayAccess}</p>
            <Show when={result().accountSeats.status !== "available"}>
              <p>
                Shared seat availability: {result().accountSeats.status}. Check Cloudflare before
                promising a new login.
              </p>
            </Show>
          </section>
        )}
      </Show>
      <Show when={notice()}>
        <p role="status">{notice()}</p>
      </Show>
      <Show when={inventory()}>
        {(page) => (
          <>
            <div class="visitor-summary">
              <section class="visitor-card">
                <h2>Visitor limit</h2>
                <strong>
                  {page().counts.recorded + page().counts.unmanaged} / {page().maxVisitors}
                </strong>
                <p>
                  {page().counts.recorded} recorded · {page().counts.unmanaged} unmanaged ·{" "}
                  {page().counts.missingFromPolicy} missing from policy
                </p>
              </section>
              <section class="visitor-card">
                <h2>Shared Cloudflare seats</h2>
                <strong>
                  {page().accountSeats.occupied ?? "Unknown"} /{" "}
                  {page().accountSeats.capacity ?? "Unknown"}
                </strong>
                <p>
                  {page().accountSeats.status === "full"
                    ? "Full. New visitors may not be able to sign in."
                    : page().accountSeats.status === "unknown"
                      ? "Availability unknown. Check Cloudflare One."
                      : page().accountSeats.remaining +
                        " remaining. Invitations don’t reserve seats."}
                </p>
                <For each={page().accountSeats.diagnostics}>{(message) => <p>{message}</p>}</For>
              </section>
            </div>
            <section class="visitor-card">
              <h2>Invitations</h2>
              <Show when={!page().counts.recorded}>
                <p>No invitations yet. Invite a visitor by email or GitHub login.</p>
              </Show>
              <For each={page().grants}>
                {(row) => (
                  <article>
                    <div>
                      <b>{grantLabel(row)}</b>
                      <p>
                        {row.state === "missing_from_policy" ? "Missing from policy · " : ""}
                        {row.expiresAt
                          ? (row.state === "expired" ? "Expired " : "Expiry: ") +
                            new Date(row.expiresAt).toLocaleString(props.host.locale)
                          : "No expiry"}
                      </p>
                      <p>
                        {row.profileId ? "Profile linked" : "Profile not linked"} · Sign-in
                        activity: {row.welcome?.sessionKey ? "recorded" : "unknown"} · Welcome:{" "}
                        {row.welcome?.state ?? "not recorded"}
                      </p>
                      <p>{row.gatewayAccess}</p>
                    </div>
                    <Show when={row.grantId} fallback={<p>Grant ID unavailable</p>}>
                      <div class="visitor-actions">
                        <button
                          disabled={actionsDisabled()}
                          onClick={() => open({ action: "renew", grant: row })}
                        >
                          Renew
                        </button>
                        <button
                          class="danger"
                          disabled={actionsDisabled()}
                          onClick={() => open({ action: "revoke", grant: row })}
                        >
                          Revoke
                        </button>
                      </div>
                    </Show>
                  </article>
                )}
              </For>
              <For each={page().unmanaged}>
                {(row) => (
                  <article>
                    <div>
                      <b>{target(row)}</b> · Unmanaged policy entry<p>{row.gatewayAccess}</p>
                    </div>
                  </article>
                )}
              </For>
              <Show when={page().nextCursor}>
                <button
                  disabled={disabled() || recovery()?.phase === "refresh"}
                  onClick={() => void load(page().nextCursor ?? undefined)}
                >
                  Show more ({page().omitted} remaining)
                </button>
              </Show>
            </section>
          </>
        )}
      </Show>
      <dialog
        ref={(el) => {
          dialog = el;
        }}
        aria-labelledby="visitor-action"
        onCancel={(event) => {
          if (busy()) {
            event.preventDefault();
          }
        }}
        onClose={() => {
          if (!dialog.open) {
            setIntent(undefined);
          }
        }}
      >
        <Show when={intent()} keyed>
          {(selected) => (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void submit(event.currentTarget);
              }}
            >
              <h2 id="visitor-action">
                {selected.action === "invite"
                  ? "Invite visitor"
                  : selected.action === "renew"
                    ? "Renew invitation"
                    : "Revoke invitation?"}
              </h2>
              {selected.action === "invite" ? (
                <>
                  <label>
                    Invite by
                    <select onChange={(event) => setGithub(event.currentTarget.value === "github")}>
                      <option value="email">Email</option>
                      <option value="github">GitHub</option>
                    </select>
                  </label>
                  <Show
                    when={github()}
                    fallback={
                      <label>
                        Sign-in email
                        <input type="email" name="identity" maxlength={254} required />
                      </label>
                    }
                  >
                    <label>
                      GitHub login
                      <input
                        name="identity"
                        maxlength={39}
                        placeholder="Login without @"
                        required
                      />
                    </label>
                  </Show>
                </>
              ) : (
                <b>{grantLabel(selected.grant)}</b>
              )}
              {selected.action === "revoke" ? (
                <p>
                  This ends access through this invitation and stops work that depends on it.
                  Independent access and saved work are kept.
                </p>
              ) : (
                <>
                  <label>
                    Expiry
                    <select
                      onChange={(event) => setForever(event.currentTarget.value === "forever")}
                    >
                      <option value="days">After a number of days</option>
                      <option value="forever">Never</option>
                    </select>
                  </label>
                  <Show when={!forever()}>
                    <label>
                      Days from now
                      <input
                        name="days"
                        type="number"
                        min="1"
                        max="3650"
                        required
                        defaultValue={String(inventory()?.defaultTtlDays || "")}
                      />
                    </label>
                  </Show>
                  <label>
                    Note for the visitor (optional)
                    <textarea name="note" maxlength={1000} rows={3} />
                  </label>
                  <p>
                    Inviting an existing visitor resets their expiry. Leave the note blank to keep
                    any previous note. Share the invitation yourself; no email is sent.
                  </p>
                </>
              )}
              <Show when={failure()}>
                <p role="alert">{failure()}</p>
              </Show>
              <Show when={writeFailure()}>
                <p role="alert">{writeFailure()}</p>
              </Show>
              <div class="visitor-actions">
                <button
                  type="button"
                  disabled={writeFailure() ? disabled() : busy()}
                  onClick={() => {
                    dialog.close();
                    if (writeFailure()) {
                      void load();
                    }
                  }}
                >
                  {writeFailure() ? "Review visitor list" : "Cancel"}
                </button>
                <button
                  type="submit"
                  class={[
                    { danger: selected.action === "revoke", primary: selected.action !== "revoke" },
                  ]}
                  disabled={disabled() || Boolean(writeFailure())}
                >
                  {selected.action === "revoke"
                    ? "Revoke invitation"
                    : selected.action === "renew"
                      ? "Confirm renewal"
                      : "Create invitation"}
                </button>
              </div>
            </form>
          )}
        </Show>
      </dialog>
    </section>
  );
}

const mount: ControlUiView = (container, initial) => {
  let context = initial;
  const [connected, setConnected] = createSignal(initial.host.connection.connected);
  let dispose: (() => void) | undefined;
  function sync() {
    setConnected(context.host.connection.connected);
    if (!context.presented || context.signal.aborted || !available(context.host)) {
      dispose?.();
      dispose = undefined;
    } else if (!dispose) {
      let active = true;
      const stop = render(
        () => (
          <Visitors
            host={context.host}
            connected={connected()}
            current={() => active && available(context.host)}
          />
        ),
        container,
      );
      dispose = () => {
        active = false;
        stop();
      };
    }
  }
  const unsubscribe = initial.host.subscribe(sync);
  sync();
  return {
    update(next) {
      context = next;
      sync();
    },
    dispose() {
      unsubscribe();
      dispose?.();
    },
  };
};

export default defineControlUiPlugin({
  id: "visitor-access",
  activate(host) {
    let remove: (() => void) | undefined;
    function sync() {
      if (!available(host)) {
        remove?.();
        remove = undefined;
      } else if (!remove) {
        const page = { id: "visitors", label: "Visitors" };
        const disposePage = host.ui.registerPage({ ...page, mount });
        const disposeNavigation = host.ui.registerNavigation({
          ...page,
          page: { id: page.id },
          icon: "users",
        });
        remove = () => {
          disposeNavigation();
          disposePage();
        };
      }
    }
    sync();
    const unsubscribe = host.subscribe(sync);
    return () => {
      unsubscribe();
      remove?.();
    };
  },
});
