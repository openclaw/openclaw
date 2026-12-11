import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { ROLES_PERMANENT_PERSON_PARAM, ROLES_PERMANENT_TOOL_PARAM } from "../../app-route-paths.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  RetryAction,
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsPage,
  SettingsPageHeader,
} from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerRolesEnglish } from "../../i18n/locales/en-roles.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { RoleDialogs, type RoleDialog } from "./role-dialogs.tsx";
import { RoleEditor } from "./role-editor.tsx";
import { RoleList } from "./role-list.tsx";
import { useRoles } from "./use-roles.ts";
import "../../styles/roles.css";

registerEnglishCatalog(registerRolesEnglish);

/** Settings → Team → Roles: administrators manage gateway.roles and who has each role. */
export function RolesPage() {
  const context = useApplication();
  const roles = useRoles();
  const [search, setSearch] = createSignal(context.router.getState().location.search, {
    ownedWrite: true,
  });
  onSettled(() =>
    context.router.subscribe(() => setSearch(context.router.getState().location.search)),
  );
  const params = createMemo(() => new URLSearchParams(search()));
  const selected = createMemo(() => params().get("role") ?? "");
  const permanent = createMemo((): RoleDialog | null => {
    const person = params().get(ROLES_PERMANENT_PERSON_PARAM);
    const tools = params().getAll(ROLES_PERMANENT_TOOL_PARAM).filter(Boolean);
    return person && tools.length ? { kind: "make-permanent", person, tools } : null;
  });
  const [dialog, setDialog] = createSignal<RoleDialog | null>(null);
  const open = (name: string) => {
    roles.clearMessages();
    context.navigate("roles", {
      search: name ? "?" + new URLSearchParams({ role: name }).toString() : "",
    });
  };
  const definition = () =>
    roles.catalog().roles.find((role) => role.name === selected())?.definition;
  return (
    <SettingsPage>
      <Show when={!selected()}>
        <SettingsPageHeader title={t("rolesPage.title")} subtitle={t("rolesPage.editHint")} />
      </Show>
      <SettingsWorkspace>
        <Switch>
          <Match when={!roles.canAdmin()}>
            <SettingsEmpty message={t("rolesPage.adminOnly")} />
          </Match>
          <Match when={roles.loading()}>
            <SettingsLoadingSkeleton label={t("rolesPage.loading")} rows={4} />
          </Match>
          <Match when={roles.loadError()}>
            {(error) => (
              <InlineAlert
                tone="danger"
                action={<RetryAction onRetry={() => void roles.reload()} />}
              >
                {t("rolesPage.loadFailed")} {error()}
              </InlineAlert>
            )}
          </Match>
          <Match when={selected() ? definition() : undefined}>
            {(current) => (
              // Keep each editor bound to the role its pending actions were opened for.
              <For each={[selected()]}>
                {(name) => (
                  <RoleEditor
                    roles={roles}
                    name={name}
                    definition={current()}
                    onBack={() => open("")}
                    onDuplicate={() => setDialog({ kind: "duplicate", role: selected() })}
                    onAssign={() => setDialog({ kind: "assign", role: selected() })}
                    onDelete={() => setDialog({ kind: "delete", role: selected() })}
                  />
                )}
              </For>
            )}
          </Match>
          <Match when={true}>
            <Show when={roles.state().notice}>
              {(notice) => <InlineAlert tone="success">{notice()}</InlineAlert>}
            </Show>
            <Show when={!dialog() && !permanent() && roles.state().error}>
              {(error) => <InlineAlert tone="danger">{error()}</InlineAlert>}
            </Show>
            <Show when={roles.peopleError()}>
              {(error) => (
                <InlineAlert
                  tone="danger"
                  action={<RetryAction onRetry={() => void roles.reloadPeople()} />}
                >
                  {t("rolesPage.peopleLoadFailed")} {error()}
                </InlineAlert>
              )}
            </Show>
            <Show when={selected()}>
              <InlineAlert tone="warning">{t("rolesPage.errors.missing")}</InlineAlert>
            </Show>
            <RoleList
              roles={roles}
              onOpen={open}
              onCreate={() => setDialog({ kind: "create" })}
              onEnableDefault={(role) => setDialog({ kind: "enable-default", role })}
            />
            <Show when={!dialog() && permanent()}>
              {(current) => (
                <RoleDialogs
                  roles={roles}
                  dialog={current()}
                  onClose={() => open("")}
                  onOpen={open}
                />
              )}
            </Show>
          </Match>
        </Switch>
      </SettingsWorkspace>
      <Show when={dialog()}>
        {(current) => (
          <RoleDialogs
            roles={roles}
            dialog={current()}
            onClose={() => {
              roles.clearMessages();
              setDialog(null);
            }}
            onOpen={open}
          />
        )}
      </Show>
    </SettingsPage>
  );
}
