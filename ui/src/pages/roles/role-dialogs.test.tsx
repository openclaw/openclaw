import { createMemo, createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { registerRolesEnglish } from "../../i18n/locales/en-roles.ts";
import { SettingsDrafts } from "../../lib/config/settings-drafts.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { profilesByRole, readRoleCatalog, type RoleDefinition } from "./role-catalog.ts";
import { RoleDialogs, type RoleDialog } from "./role-dialogs.tsx";
import type { RoleProfile, RolesState } from "./use-roles.ts";

registerEnglishCatalog(registerRolesEnglish);

const noop = (): void => {};
function unexpectedRequest(): never {
  throw new Error("The dialog must not write before submit");
}

function mountDialog(dialog: RoleDialog) {
  const [people, setPeople] = createSignal<readonly RoleProfile[] | null>(null);
  const reloadPeople = vi.fn(async () => {});
  const writer: RoleDefinition = { sessions: { others: "none" }, agents: "*", scopes: [] };
  const view = mountSolid(() => {
    const drafts = new SettingsDrafts<RoleDefinition>(noop);
    const profiles = createMemo<readonly RoleProfile[]>(() => people() ?? []);
    const roles: RolesState = {
      drafts,
      canAdmin: () => true,
      editable: () => true,
      loading: () => false,
      loadError: () => null,
      profiles,
      people: createMemo(() => profilesByRole(profiles())),
      peopleLoaded: () => people() !== null,
      peopleError: () => (people() === null ? "users.list failed" : null),
      selfProfileId: () => null,
      catalog: createMemo(() =>
        readRoleCatalog({ gateway: { roles: { definitions: { writer } } } }),
      ),
      state: () => ({ error: null, busy: false, notice: null }),
      busy: () => false,
      clearMessages: noop,
      resumeAfterReconnect: noop,
      cancelResume: noop,
      reload: unexpectedRequest,
      reloadPeople,
      patch: unexpectedRequest,
      assign: unexpectedRequest,
    };
    return <RoleDialogs roles={roles} dialog={dialog} onClose={noop} onOpen={noop} />;
  });
  flush();
  return { ...view, setPeople, reloadPeople };
}

function linkedPeople(designRole = "reader") {
  return ["jordan-design", "jordan-infra", "maya"].map((login) => ({
    id: "profile-" + login,
    displayName: login === "maya" ? "Maya Chen" : "Jordan Lee",
    avatarMime: null,
    mergedInto: null,
    createdAt: 1,
    updatedAt: 1,
    emails: [],
    githubIdentity: {
      login,
      profileUrl: "https://example.test/" + login,
      avatarUrl: "https://example.test/avatar/" + login,
    },
    hasAvatar: false,
    effectiveRole: login === "jordan-design" ? designRole : "reader",
  }));
}

it("qualifies a duplicate name even if only one person can move to the copy", () => {
  const view = mountDialog({ kind: "duplicate", role: "writer" });
  view.setPeople(linkedPeople("writer"));
  flush();
  expect(view.getByRole("checkbox").closest("label")?.textContent).toContain("jordan-design");
});

it("keeps same-name accounts identifiable through role selection and search", () => {
  const view = mountDialog({ kind: "assign", role: "writer" });
  view.setPeople(linkedPeople());
  flush();
  const search = view.getByRole<HTMLInputElement>("searchbox");
  const filter = (value: string) => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  const shownLogin = view.getByText(/jordan-infra/).textContent?.split(" · ")[0];
  filter(shownLogin ?? "");
  view.getByRole("checkbox").click();
  flush();
  filter("");
  expect(view.getByRole("checkbox", { name: /jordan-infra/, checked: true })).toBeDefined();
  expect(view.getByRole("checkbox", { name: /jordan-design/, checked: false })).toBeDefined();
  expect(view.getByRole("checkbox", { name: /^Maya Chen\s*reader → writer$/ })).toBeDefined();
});

it("offers a retry when people can't be read instead of loading forever", () => {
  const { container, setPeople, reloadPeople } = mountDialog({
    kind: "make-permanent",
    person: "carol",
    tools: ["write"],
    clear: unexpectedRequest,
  });
  const text = () => container.textContent ?? "";
  const submit = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
      button.textContent?.includes("Carol"),
    );
  expect(text()).toContain("users.list failed");
  expect(text()).not.toContain("Loading people");
  const retry = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === "Retry",
  );
  retry?.click();
  expect(reloadPeople).toHaveBeenCalledOnce();

  setPeople([
    {
      id: "carol",
      displayName: "Carol",
      avatarMime: null,
      mergedInto: null,
      createdAt: 1,
      updatedAt: 1,
      emails: [],
      githubIdentity: null,
      hasAvatar: false,
      role: "writer",
      effectiveRole: "writer",
      roleSource: "assigned",
    },
  ]);
  flush();
  expect(text()).not.toContain("users.list failed");
  expect(submit()?.disabled).toBe(false);
});
