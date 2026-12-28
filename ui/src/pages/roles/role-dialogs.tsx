import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import "../../components/modal-dialog.tsx";
import { Checkbox } from "../../components/solid/checkbox.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import { RetryAction } from "../../components/solid/settings-ui.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import {
  buildDefaultRole,
  buildRoleCreate,
  buildRoleDelete,
  buildRoleEdit,
  isAdminRole,
  isValidRoleName,
  personalRole,
  personalRoleName,
  planAdminRole,
  presetDefinition,
  withParticipantTools,
  type RoleDefinition,
  type RolePreset,
} from "./role-catalog.ts";
import { RoleAvatar, profileLabel } from "./role-person.tsx";
import type { RoleProfile, RolesState } from "./use-roles.ts";

export type RoleDialog =
  | { kind: "create" }
  | { kind: "duplicate"; role: string }
  | { kind: "assign"; role: string }
  | { kind: "delete"; role: string }
  | { kind: "enable-default"; role: string }
  | {
      kind: "make-permanent";
      person: string;
      tools: readonly string[];
      clear: (tools: readonly string[]) => Promise<boolean>;
    };

const PRESETS: readonly RolePreset[] = ["guest", "operator", "admin", "blank"];
const PRESET_KEYS: Record<RolePreset, string> = {
  guest: "presetGuest",
  operator: "presetOperator",
  admin: "presetAdmin",
  blank: "presetBlank",
};

function Frame(props: {
  title: string;
  description: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: () => void;
  submitLabel: string;
  busyLabel?: string;
  submitDisabled: boolean;
  danger?: boolean;
  wide?: boolean;
  children: JSX.Element;
}) {
  return (
    <openclaw-modal-dialog
      label={props.title}
      description={props.description}
      style={{ "--openclaw-modal-width": props.wide ? "600px" : "520px" }}
      onModal-cancel={(event: Event) => {
        if (props.busy) {
          event.preventDefault();
        } else {
          props.onClose();
        }
      }}
    >
      <form
        class="oc-dialog roles-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          if (!props.submitDisabled && !props.busy) {
            props.onSubmit();
          }
        }}
      >
        <DialogHeader
          title={props.title}
          description={props.description}
          closeDisabled={props.busy}
          onClose={() => props.onClose()}
        />
        <div class="oc-dialog__body roles-dialog__body">{props.children}</div>
        <openclaw-modal-actions class="oc-dialog__footer">
          <button type="button" class="btn" disabled={props.busy} onClick={() => props.onClose()}>
            {t("rolesPage.cancel")}
          </button>
          <button
            type="submit"
            class={["btn", props.danger ? "danger" : "primary"]}
            disabled={props.submitDisabled || props.busy}
            aria-busy={props.busy ? "true" : undefined}
          >
            <Show when={props.busy}>
              <span class="btn__spinner" aria-hidden="true" />{" "}
            </Show>
            {props.busy ? (props.busyLabel ?? props.submitLabel) : props.submitLabel}
          </button>
        </openclaw-modal-actions>
      </form>
    </openclaw-modal-dialog>
  );
}

function NameField(props: {
  value: string;
  error: string | null;
  disabled?: boolean;
  onInput: (value: string) => void;
}) {
  return (
    <label class="field roles-field">
      <span>{t("rolesPage.name")}</span>
      <input
        type="text"
        autocomplete="off"
        spellcheck="false"
        value={props.value}
        disabled={props.disabled}
        aria-invalid={props.error ? "true" : undefined}
        onInput={(event) => props.onInput(event.currentTarget.value.trim())}
      />
      <span
        class={props.error ? "roles-error" : "roles-hint"}
        role={props.error ? "alert" : undefined}
      >
        {props.error ?? t("rolesPage.nameHint")}
      </span>
    </label>
  );
}

function PeoplePicker(props: {
  people: readonly RoleProfile[];
  selected: ReadonlySet<string>;
  disabled: (profile: RoleProfile) => boolean;
  detail: (profile: RoleProfile) => string;
  onToggle: (id: string, on: boolean) => void;
}) {
  return (
    <ul class="roles-picker">
      <For each={props.people}>
        {(profile) => (
          <li>
            <label class="roles-picker__row">
              <Checkbox
                checked={props.selected.has(profile.id) || props.disabled(profile)}
                disabled={props.disabled(profile)}
                onChange={(event) => props.onToggle(profile.id, event.currentTarget.checked)}
              />
              <RoleAvatar profile={profile} />
              <span class="roles-picker__name">{profileLabel(profile)}</span>
              <span class="roles-hint">{props.detail(profile)}</span>
            </label>
          </li>
        )}
      </For>
    </ul>
  );
}

function selection() {
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set());
  return {
    selected,
    toggle: (id: string, on: boolean) =>
      setSelected((current) => {
        const next = new Set(current);
        if (on) {
          next.add(id);
        } else {
          next.delete(id);
        }
        return next;
      }),
  };
}

function nameError(name: string, taken: (name: string) => boolean): string | null {
  if (!name) {
    return null;
  }
  if (!isValidRoleName(name)) {
    return t("rolesPage.nameInvalid");
  }
  return taken(name) ? t("rolesPage.errors.exists") : null;
}

type DialogProps = {
  roles: RolesState;
  role: string;
  onClose: () => void;
  onOpen: (name: string) => void;
};

function useCreate(props: DialogProps) {
  const taken = (name: string) => props.roles.catalog().roles.some((role) => role.name === name);
  const [created, setCreated] = createSignal<string | null>(null);
  const [assigned, setAssigned] = createSignal(false);
  return {
    taken,
    created,
    unassigned: () => (assigned() ? null : created()),
    async create(
      name: string,
      definition: RoleDefinition | undefined,
      move: readonly RoleProfile[],
      finish?: () => Promise<boolean>,
    ) {
      const role = created() ?? name;
      if (!created()) {
        if (
          !definition ||
          !(await props.roles.patch(
            (base) => buildRoleCreate(base, role, definition),
            "Create role " + role,
            t("rolesPage.saved"),
          ))
        ) {
          return;
        }
        setCreated(role);
      }
      if (!assigned()) {
        if (move.length && !(await props.roles.assign(move, role))) {
          return;
        }
        setAssigned(true);
      }
      if (finish && !(await finish())) {
        return;
      }
      props.onClose();
      props.onOpen(role);
    },
  };
}

function CreatedNotAssigned(props: { role: string | null }) {
  return (
    <Show when={props.role}>
      {(role) => (
        <InlineAlert tone="warning" role="note">
          {t("rolesPage.createdNotAssigned", { role: role() })}
        </InlineAlert>
      )}
    </Show>
  );
}

function ErrorAlert(props: { roles: RolesState }) {
  return (
    <Show when={props.roles.state().error}>
      {(message) => <InlineAlert tone="danger">{message()}</InlineAlert>}
    </Show>
  );
}

function CreateRoleDialog(props: DialogProps) {
  const flow = useCreate(props);
  const [preset, setPreset] = createSignal<RolePreset>("guest");
  const [name, setName] = createSignal("");
  const problem = createMemo(() => nameError(name(), flow.taken));
  return (
    <Frame
      title={t("rolesPage.createTitle")}
      description={t("rolesPage.createDescription")}
      busy={props.roles.busy()}
      wide
      onClose={props.onClose}
      submitLabel={t("rolesPage.create")}
      submitDisabled={!name() || Boolean(problem())}
      onSubmit={() => void flow.create(name(), presetDefinition(preset()), [])}
    >
      <div class="roles-presets" role="radiogroup" aria-label={t("rolesPage.createTitle")}>
        <For each={PRESETS}>
          {(value) => (
            <label class={["roles-preset", { "roles-preset--selected": preset() === value }]}>
              <input
                type="radio"
                name="role-preset"
                checked={preset() === value}
                onChange={() => setPreset(value)}
              />
              <strong>{t("rolesPage." + PRESET_KEYS[value])}</strong>
              <span>{t("rolesPage." + PRESET_KEYS[value] + "Description")}</span>
            </label>
          )}
        </For>
      </div>
      <NameField value={name()} error={problem()} onInput={setName} />
      <ErrorAlert roles={props.roles} />
    </Frame>
  );
}

function DuplicateRoleDialog(props: DialogProps) {
  const flow = useCreate(props);
  const [name, setName] = createSignal(() => props.role + "-copy");
  const problem = createMemo(() => (flow.created() ? null : nameError(name(), flow.taken)));
  const definition = () =>
    props.roles.catalog().roles.find((role) => role.name === props.role)?.definition;
  const people = () => props.roles.people().get(props.role) ?? [];
  const move = selection();
  return (
    <Frame
      title={t("rolesPage.duplicateTitle", { role: props.role })}
      description={t("rolesPage.duplicateDescription")}
      busy={props.roles.busy()}
      onClose={props.onClose}
      submitLabel={flow.created() ? t("rolesPage.retryAssign") : t("rolesPage.duplicate")}
      submitDisabled={!name() || Boolean(problem()) || !definition()}
      onSubmit={() => {
        const source = definition();
        if (source) {
          void flow.create(
            name(),
            structuredClone(source),
            people().filter((profile) => move.selected().has(profile.id)),
          );
        }
      }}
    >
      <NameField
        value={flow.created() ?? name()}
        error={problem()}
        disabled={Boolean(flow.created())}
        onInput={setName}
      />
      <Show when={people().length}>
        <fieldset class="roles-fieldset">
          <legend>{t("rolesPage.moveToCopy")}</legend>
          <PeoplePicker
            people={people()}
            selected={move.selected()}
            disabled={() => false}
            detail={() => props.role}
            onToggle={move.toggle}
          />
          <p class="roles-hint">{t("rolesPage.moveHint")}</p>
        </fieldset>
      </Show>
      <CreatedNotAssigned role={flow.unassigned()} />
      <ErrorAlert roles={props.roles} />
    </Frame>
  );
}

function MakePermanentDialog(
  props: DialogProps & {
    person: string;
    tools: readonly string[];
    clear: (tools: readonly string[]) => Promise<boolean>;
  },
) {
  const flow = useCreate(props);
  const [updated, setUpdated] = createSignal<string | null>(null);
  const [clearFailed, setClearFailed] = createSignal(false);
  const [clearing, setClearing] = createSignal(false);
  const peopleError = () => (props.roles.peopleLoaded() ? null : props.roles.peopleError());
  const loading = () => props.roles.loading() || (!props.roles.peopleLoaded() && !peopleError());
  const profile = () => props.roles.profiles().find((entry) => entry.id === props.person);
  const source = () => profile()?.effectiveRole ?? "";
  const definition = () =>
    props.roles.catalog().roles.find((role) => role.name === source())?.definition;
  const label = () => {
    const current = profile();
    return current ? profileLabel(current) : props.person;
  };
  const suggested = createMemo(() => (source() ? personalRoleName(source(), label()) : ""));
  const [name, setName] = createSignal(() => suggested());
  const problem = createMemo(() => (flow.created() ? null : nameError(name(), flow.taken)));
  const target = createMemo(
    () =>
      updated() ??
      (flow.created() || loading()
        ? null
        : personalRole(props.roles.catalog(), props.roles.profiles(), props.person)),
  );
  const saved = () => Boolean(updated() || (flow.created() && !flow.unassigned()));
  const finish = async () => {
    setClearing(true);
    const ok = await props.clear(props.tools);
    setClearing(false);
    setClearFailed(!ok);
    return ok;
  };
  const update = async (role: string, base: RoleDefinition | undefined) => {
    if (!updated()) {
      if (
        !base ||
        !(await props.roles.patch(
          (config) => buildRoleEdit(config, role, base, withParticipantTools(base, props.tools)),
          "Add session tools to role " + role,
          t("rolesPage.saved"),
        ))
      ) {
        return;
      }
      setUpdated(role);
    }
    if (await finish()) {
      props.onClose();
      props.onOpen(role);
    }
  };
  const blocked = () => {
    if (!props.roles.canAdmin()) {
      return t("rolesPage.adminOnly");
    }
    if (props.roles.loadError()) {
      return t("rolesPage.loadFailed") + " " + props.roles.loadError();
    }
    if (loading() || saved() || peopleError()) {
      return null;
    }
    if (!profile()) {
      return t("rolesPage.permanentUnknownPerson");
    }
    return definition() ? null : t("rolesPage.permanentNoRole", { name: label() });
  };
  return (
    <Frame
      title={t("rolesPage.permanentTitle", { name: label() })}
      description={
        target()
          ? t("rolesPage.permanentDescriptionInPlace", { role: source(), name: label() })
          : source()
            ? t("rolesPage.permanentDescription", { role: source(), name: label() })
            : t("rolesPage.permanentDescriptionNoRole", { name: label() })
      }
      busy={props.roles.busy() || clearing()}
      wide
      onClose={props.onClose}
      submitLabel={
        clearFailed()
          ? t("rolesPage.permanentRetryClear")
          : flow.unassigned()
            ? t("rolesPage.retryAssign")
            : target()
              ? t("rolesPage.permanentAddSubmit", {
                  tools: props.tools.join(", "),
                  name: label(),
                })
              : t("rolesPage.permanentSubmit", { name: label() })
      }
      submitDisabled={
        Boolean(blocked()) ||
        loading() ||
        (!saved() &&
          (Boolean(peopleError()) ||
            !definition() ||
            (!target() && (!name() || Boolean(problem())))))
      }
      onSubmit={() => {
        const base = definition();
        const person = profile();
        const role = target();
        if (role) {
          void update(role, base);
        } else {
          void flow.create(
            name(),
            base && withParticipantTools(base, props.tools),
            person ? [person] : [],
            finish,
          );
        }
      }}
    >
      <Show when={loading() && !props.roles.loadError()}>
        <p class="roles-hint" role="status">
          {t("rolesPage.permanentLoading")}
        </p>
      </Show>
      <Show when={!saved() && peopleError()}>
        {(error) => (
          <InlineAlert
            tone="danger"
            action={<RetryAction onRetry={() => void props.roles.reloadPeople()} />}
          >
            {t("rolesPage.peopleLoadFailed")} {error()}
          </InlineAlert>
        )}
      </Show>
      <Show when={blocked()}>
        {(message) => (
          <InlineAlert tone="warning" role="note">
            {message()}
          </InlineAlert>
        )}
      </Show>
      <Show when={!target()}>
        <NameField
          value={flow.created() ?? name()}
          error={problem()}
          disabled={Boolean(flow.created())}
          onInput={setName}
        />
      </Show>
      <fieldset class="roles-fieldset">
        <legend>{t("rolesPage.permanentTools")}</legend>
        <ul class="roles-permanent-tools">
          <For each={props.tools}>
            {(tool) => (
              <li>
                <code>{tool}</code>
              </li>
            )}
          </For>
        </ul>
      </fieldset>
      <Show when={!target() && profile()}>
        {(person) => (
          <fieldset class="roles-fieldset">
            <legend>{t("rolesPage.permanentAssign")}</legend>
            <PeoplePicker
              people={[person()]}
              selected={new Set([person().id])}
              disabled={() => true}
              detail={() => source() + " → " + (flow.created() ?? name())}
              onToggle={() => {}}
            />
          </fieldset>
        )}
      </Show>
      <p class="roles-hint">{t("rolesPage.permanentClearsHint", { name: label() })}</p>
      <CreatedNotAssigned role={flow.unassigned()} />
      <Show when={clearFailed()}>
        <InlineAlert tone="warning" role="note">
          {t("rolesPage.permanentClearFailed")}
        </InlineAlert>
      </Show>
      <ErrorAlert roles={props.roles} />
    </Frame>
  );
}

function AssignPeopleDialog(props: DialogProps) {
  const [query, setQuery] = createSignal("");
  const picked = selection();
  const people = createMemo(() => {
    const needle = query().trim().toLowerCase();
    return props.roles
      .profiles()
      .filter(
        (profile) =>
          !needle ||
          profileLabel(profile).toLowerCase().includes(needle) ||
          Boolean(profile.githubIdentity?.login.toLowerCase().includes(needle)),
      );
  });
  const chosen = () =>
    props.roles.profiles().filter((profile) => picked.selected().has(profile.id));
  return (
    <Frame
      title={t("rolesPage.assignTitle", { role: props.role })}
      description={t("rolesPage.assignDescription")}
      busy={props.roles.busy()}
      wide
      onClose={props.onClose}
      submitLabel={
        chosen().length
          ? t("rolesPage.assignCount", { count: String(chosen().length) })
          : t("rolesPage.assign")
      }
      submitDisabled={chosen().length === 0}
      onSubmit={() =>
        void props.roles.assign(chosen(), props.role).then((ok) => {
          if (ok) {
            props.onClose();
          }
        })
      }
    >
      <label class="field roles-field">
        <span class="sr-only">{t("rolesPage.searchPeople")}</span>
        <input
          type="search"
          placeholder={t("rolesPage.searchPeople")}
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
      </label>
      <PeoplePicker
        people={people()}
        selected={picked.selected()}
        disabled={(profile) => profile.effectiveRole === props.role}
        detail={(profile) =>
          profile.effectiveRole === props.role
            ? t("rolesPage.alreadyHasRole", { role: props.role })
            : (profile.effectiveRole ?? "") + " → " + props.role
        }
        onToggle={picked.toggle}
      />
      <ErrorAlert roles={props.roles} />
    </Frame>
  );
}

function DeleteRoleDialog(props: DialogProps) {
  const catalog = () => props.roles.catalog();
  const others = () => catalog().roles.filter((entry) => entry.name !== props.role);
  const initialReplacement = () => {
    const fallback = catalog().defaultRole;
    return fallback && fallback !== props.role ? fallback : (others()[0]?.name ?? "");
  };
  const [replacement, setReplacement] = createSignal<{ name: string; valid: boolean }>(
    (previous) => {
      if (previous && !previous.valid) {
        return { name: "", valid: false };
      }
      const name = previous?.name ?? initialReplacement();
      return others().some((entry) => entry.name === name)
        ? { name, valid: true }
        : { name: "", valid: false };
    },
  );
  const people = () =>
    props.roles
      .profiles()
      .filter((profile) => profile.effectiveRole === props.role || profile.role === props.role);
  const mappings = () =>
    Object.values(catalog().githubMappings).filter((value) => value === props.role).length;
  const self = () => props.roles.selfProfileId();
  const selfAssigned = () =>
    people().some((profile) => profile.role === props.role && profile.id === self());
  const replacementRole = () => others().find((entry) => entry.name === replacement().name);
  const replacementIsAdmin = () => {
    const entry = replacementRole();
    return entry ? isAdminRole(entry.definition) : false;
  };
  const blockedBySelf = () => selfAssigned() && !replacementIsAdmin();
  const remove = async () => {
    const role = props.role;
    const target = replacement().name;
    const finish = async () => {
      if (
        await props.roles.patch(
          (base) => buildRoleDelete(base, role, target),
          "Delete role " + role,
          t("rolesPage.saved"),
        )
      ) {
        props.roles.drafts.replace(role);
        props.onClose();
        props.onOpen("");
      }
    };
    const assigned = people().filter((profile) => profile.role === role);
    const movers = assigned.filter((profile) => profile.id !== self());
    const mine = assigned.filter((profile) => profile.id === self());
    if (movers.length && !(await props.roles.assign(movers, target))) {
      return;
    }
    if (mine.length) {
      props.roles.resumeAfterReconnect(() => void finish());
      if (!(await props.roles.assign(mine, target))) {
        if (props.roles.state().error) {
          props.roles.cancelResume();
        }
        return;
      }
      props.roles.cancelResume();
    }
    await finish();
  };
  return (
    <Frame
      title={t("rolesPage.deleteTitle", { role: props.role })}
      description={
        people().length
          ? t("rolesPage.deletePeople", { count: String(people().length) })
          : t("rolesPage.deleteNobody")
      }
      busy={props.roles.busy()}
      danger
      onClose={props.onClose}
      submitLabel={people().length ? t("rolesPage.deleteConfirm") : t("rolesPage.delete")}
      submitDisabled={
        !replacement().valid || !replacementRole() || !props.roles.peopleLoaded() || blockedBySelf()
      }
      onSubmit={() => void remove()}
    >
      <Show
        when={others().length > 0}
        fallback={
          <InlineAlert tone="warning" compact role="note">
            {t("rolesPage.deleteLast")}
          </InlineAlert>
        }
      >
        <label class="field roles-field">
          <span>{t("rolesPage.deleteMoveTo")}</span>
          <SettingsSelect
            value={replacementRole()?.name ?? ""}
            options={[
              { value: "", label: t("rolesPage.deleteChooseReplacement") },
              ...others().map((entry) => ({ value: entry.name, label: entry.name })),
            ]}
            onChange={(event) =>
              setReplacement(() => ({ name: event.currentTarget.value, valid: true }))
            }
          />
        </label>
      </Show>
      <Show when={blockedBySelf()}>
        <InlineAlert tone="warning" compact role="note">
          {t("rolesPage.deleteSelfNeedsAdmin")}
        </InlineAlert>
      </Show>
      <Show when={mappings()}>
        <InlineAlert tone="warning" compact role="note">
          {t("rolesPage.deleteMappings", { count: String(mappings()) })}
        </InlineAlert>
      </Show>
      <ErrorAlert roles={props.roles} />
    </Frame>
  );
}

function EnableDefaultDialog(props: DialogProps) {
  const plan = createMemo(() => planAdminRole(props.roles.catalog()));
  const self = () => props.roles.selfProfileId();
  const isAdmin = (profile: RoleProfile) => profile.effectiveRole === plan()?.name;
  const picked = selection();
  const chosen = () =>
    props.roles
      .profiles()
      .filter(
        (profile) =>
          !isAdmin(profile) && (profile.id === self() || picked.selected().has(profile.id)),
      );
  const save = async () => {
    const admin = plan();
    const role = props.role;
    if (!admin) {
      return;
    }
    if (
      admin.create &&
      !(await props.roles.patch(
        (base) => buildRoleCreate(base, admin.name, presetDefinition("admin")),
        "Create role " + admin.name,
        t("rolesPage.saved"),
      ))
    ) {
      return;
    }
    const finish = async () => {
      if (
        await props.roles.patch(
          (base) => buildDefaultRole(base, role),
          "Set default role " + role,
          t("rolesPage.saved"),
        )
      ) {
        props.onClose();
      }
    };
    const others = chosen().filter((profile) => profile.id !== self());
    const mine = chosen().filter((profile) => profile.id === self());
    if (others.length && !(await props.roles.assign(others, admin.name))) {
      return;
    }
    if (mine.length) {
      props.roles.resumeAfterReconnect(() => void finish());
      if (!(await props.roles.assign(mine, admin.name))) {
        if (props.roles.state().error) {
          props.roles.cancelResume();
        }
        return;
      }
      props.roles.cancelResume();
    }
    await finish();
  };
  return (
    <Frame
      title={t("rolesPage.enableDefaultTitle")}
      description={t("rolesPage.enableDefaultDescription", { role: props.role })}
      busy={props.roles.busy()}
      wide
      onClose={props.onClose}
      submitLabel={t("rolesPage.enableDefaultSave")}
      busyLabel={t("rolesPage.enableDefaultSaving")}
      submitDisabled={!plan() || !props.roles.peopleLoaded()}
      onSubmit={() => void save()}
    >
      <Show
        when={plan()}
        fallback={
          <InlineAlert tone="danger" role="note">
            {t("rolesPage.enableDefaultNoAdminRole")}
          </InlineAlert>
        }
      >
        {(admin) => (
          <fieldset class="roles-fieldset">
            <legend>
              {admin().create
                ? t("rolesPage.enableDefaultCreateAdmin", { role: admin().name })
                : t("rolesPage.enableDefaultAdmins", { role: admin().name })}
            </legend>
            <PeoplePicker
              people={props.roles.profiles()}
              selected={picked.selected()}
              disabled={(profile) => isAdmin(profile) || profile.id === self()}
              detail={(profile) =>
                isAdmin(profile)
                  ? t("rolesPage.alreadyHasRole", { role: admin().name })
                  : profile.id === self()
                    ? t("rolesPage.enableDefaultYou", { role: admin().name })
                    : (profile.effectiveRole ?? props.role) + " → " + admin().name
              }
              onToggle={picked.toggle}
            />
          </fieldset>
        )}
      </Show>
      <ErrorAlert roles={props.roles} />
    </Frame>
  );
}

export function RoleDialogs(props: {
  roles: RolesState;
  dialog: RoleDialog;
  onClose: () => void;
  onOpen: (name: string) => void;
}) {
  const role = () => ("role" in props.dialog ? props.dialog.role : "");
  return (
    <Switch>
      <Match when={props.dialog.kind === "create"}>
        <CreateRoleDialog
          roles={props.roles}
          role=""
          onClose={props.onClose}
          onOpen={props.onOpen}
        />
      </Match>
      <Match when={props.dialog.kind === "duplicate"}>
        <DuplicateRoleDialog
          roles={props.roles}
          role={role()}
          onClose={props.onClose}
          onOpen={props.onOpen}
        />
      </Match>
      <Match when={props.dialog.kind === "assign"}>
        <AssignPeopleDialog
          roles={props.roles}
          role={role()}
          onClose={props.onClose}
          onOpen={props.onOpen}
        />
      </Match>
      <Match when={props.dialog.kind === "enable-default"}>
        <EnableDefaultDialog
          roles={props.roles}
          role={role()}
          onClose={props.onClose}
          onOpen={props.onOpen}
        />
      </Match>
      <Match when={props.dialog.kind === "make-permanent" ? props.dialog : undefined}>
        {(dialog) => (
          <MakePermanentDialog
            roles={props.roles}
            role=""
            person={dialog().person}
            tools={dialog().tools}
            clear={dialog().clear}
            onClose={props.onClose}
            onOpen={props.onOpen}
          />
        )}
      </Match>
      <Match when={props.dialog.kind === "delete"}>
        <DeleteRoleDialog
          roles={props.roles}
          role={role()}
          onClose={props.onClose}
          onOpen={props.onOpen}
        />
      </Match>
    </Switch>
  );
}
