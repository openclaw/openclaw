import { createMemo, createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import type { ApplicationContext } from "../../app/context-types.ts";
import { registerRolesEnglish } from "../../i18n/locales/en-roles.ts";
import { SettingsDrafts } from "../../lib/config/settings-drafts.ts";
import { ApplicationProvider } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { profilesByRole, readRoleCatalog, type RoleDefinition } from "./role-catalog.ts";
import { RoleEditor } from "./role-editor.tsx";
import type { RoleProfile, RolesState } from "./use-roles.ts";

registerEnglishCatalog(registerRolesEnglish);

type Row = { id: string; name?: string; identity?: { name: string } };
const noop = (): void => {};
function unexpectedRequest(): never {
  throw new Error("Editing a role draft must not send a request");
}

function mountEditor(rows: Row[], selected: RoleDefinition["agents"]) {
  const agentsList = { agents: rows };
  let publish = noop;
  const context = {
    agents: {
      state: { agentsList },
      subscribe(notify: () => void) {
        publish = notify;
        return noop;
      },
    },
  } as ApplicationContext;
  const definition: RoleDefinition = {
    sessions: { others: "none" },
    agents: selected,
    scopes: ["operator.sessions.write"],
  };
  let drafts!: SettingsDrafts<RoleDefinition>;
  const { container } = mountSolid(() => {
    const [revision, setRevision] = createSignal(0);
    drafts = new SettingsDrafts<RoleDefinition>(() => setRevision((value) => value + 1));
    const profiles = createMemo<readonly RoleProfile[]>(() => []);
    const roles: RolesState = {
      get drafts() {
        revision();
        return drafts;
      },
      canAdmin: () => true,
      editable: () => true,
      loading: () => false,
      loadError: () => null,
      profiles,
      people: createMemo(() => profilesByRole(profiles())),
      peopleLoaded: () => true,
      peopleError: () => null,
      selfProfileId: () => null,
      catalog: createMemo(() => readRoleCatalog(null)),
      state: () => ({ error: null, busy: false, notice: null }),
      busy: () => false,
      clearMessages: noop,
      resumeAfterReconnect: noop,
      cancelResume: noop,
      reload: unexpectedRequest,
      reloadPeople: unexpectedRequest,
      patch: unexpectedRequest,
      assign: unexpectedRequest,
    };
    return (
      <ApplicationProvider value={context}>
        <RoleEditor
          roles={roles}
          name="writer"
          definition={definition}
          onBack={noop}
          onDelete={noop}
          onDuplicate={noop}
          onAssign={noop}
        />
      </ApplicationProvider>
    );
  });
  flush();
  return {
    drafts,
    checks: () => Array.from(container.querySelectorAll<HTMLInputElement>(".roles-checks input")),
    summary: () => container.querySelector(".roles-summary li")?.textContent?.trim(),
    refresh(next: Row[]) {
      agentsList.agents = next;
      publish();
      flush();
    },
  };
}

it("uses the first roster label and explicit role order without rescanning either list", () => {
  const rows = [
    { id: "a", name: "Alias", identity: { name: "Alpha" } },
    { id: "b", name: "Beta" },
    { id: "a", name: "Duplicate" },
    { id: "c" },
  ];
  const selected = ["b", "missing", "a"];
  const find = vi.spyOn(rows, "find");
  const includes = vi.spyOn(selected, "includes");
  const editor = mountEditor(rows, selected);
  const checks = editor.checks().slice(1);
  expect(checks.map((box) => box.closest("label")?.textContent?.trim())).toEqual([
    "Alpha",
    "Beta",
    "Alpha",
    "c",
  ]);
  expect(checks.map((box) => box.checked)).toEqual([true, true, true, false]);
  expect(editor.summary()).toBe("Start sessions with Beta, missing, Alpha");
  expect(find).not.toHaveBeenCalled();
  expect(includes).not.toHaveBeenCalled();
});

it("keeps the focused agent choice on rename but retires it on replacement", () => {
  const editor = mountEditor([{ id: "a" }], ["a"]);
  const agent = editor.checks()[1]!;
  agent.focus();
  editor.refresh([{ id: "a", name: "Renamed" }]);
  expect(document.activeElement).toBe(agent);
  expect(agent.closest("label")?.textContent).toContain("Renamed");
  editor.refresh([{ id: "b" }]);
  expect(agent.isConnected).toBe(false);
});

it("snapshots wildcard IDs at edit time but follows roster changes for labels and choices", () => {
  const editor = mountEditor([{ id: "b" }, { id: "a" }], "*");
  const initial = editor.checks().slice(1);
  expect(initial.every((box) => box.checked && box.disabled)).toBe(true);
  editor.checks()[0]!.click();
  flush();
  expect(editor.drafts.bases.writer?.agents).toBe("*");
  expect(editor.drafts.edits.writer?.agents).toEqual(["b", "a"]);
  editor.refresh([
    { id: "a", name: "Renamed" },
    { id: "c", name: "New" },
  ]);
  expect(editor.summary()).toBe("Start sessions with b, Renamed");
  expect(editor.checks().map((box) => box.checked)).toEqual([false, true, false]);
  editor.checks()[2]!.click();
  flush();
  expect(editor.drafts.edits.writer?.agents).toEqual(["b", "a", "c"]);
  expect(editor.summary()).toBe("Start sessions with b, Renamed, New");
  editor.checks()[0]!.click();
  flush();
  expect(editor.drafts.edits.writer).toBeUndefined();
  expect(editor.summary()).toBe("Start sessions with any agent");
});
