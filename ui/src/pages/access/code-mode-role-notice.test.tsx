/* @vitest-environment jsdom */
import { createSignal, flush } from "solid-js";
import { expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { CodeModeRoleNotice, type QuickjsSwitch } from "./code-mode-role-notice.tsx";
import { quickjsExecutorPatch } from "./code-mode-switch.ts";
import type { GuestCodeModeAgent, Role } from "./types.ts";

const guest = (agents?: GuestCodeModeAgent[]): Role => ({
  name: "guest",
  defined: true,
  sessions: "invited",
  maxInvitedAccess: "send",
  admin: false,
  requiresSandbox: false,
  ...(agents ? { codeMode: agents.length ? { ready: false, agents } : { ready: true } } : {}),
});

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
  flush();
};

it("explains why guests lose Code Mode and switches the listed agents to QuickJS on confirm", async () => {
  let setRoles!: (roles: Role[]) => void;
  const saves: Array<(result: Awaited<ReturnType<QuickjsSwitch>>) => void> = [];
  const switchToQuickjs = vi.fn<QuickjsSwitch>(
    () =>
      new Promise((resolve) => {
        saves.push(resolve);
      }),
  );
  const { container } = mountSolid(() => {
    const [roles, update] = createSignal<Role[]>([
      guest([{ agentId: "main", reason: "node_executor" }]),
    ]);
    setRoles = update;
    return <CodeModeRoleNotice roles={roles()} switchToQuickjs={switchToQuickjs} />;
  });
  flush();
  const notice = () => container.querySelector(".ocid-access__code-mode-notice");
  expect(notice()?.textContent).toContain("Guests on main won't get Code Mode.");
  expect(notice()?.textContent).toContain("QuickJS gives guests Code Mode");
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === name);
  button("Switch to QuickJS…")!.click();
  flush();
  const dialog = () => container.querySelector("openclaw-modal-dialog");
  expect(dialog()?.textContent).toContain("agents.entries.main.tools.codeMode.executor → quickjs");
  expect(dialog()?.textContent).toContain("Whether Code Mode is on stays as it is.");

  button("Switch to QuickJS")!.click();
  flush();
  expect(switchToQuickjs).toHaveBeenCalledExactlyOnceWith(["main"]);
  expect(button("Switching…")?.disabled).toBe(true);
  const dismissal = new CustomEvent("modal-cancel", { cancelable: true });
  dialog()!.dispatchEvent(dismissal);
  expect(dismissal.defaultPrevented).toBe(true);
  saves.shift()!({ saved: false, error: "Config changed since it was loaded." });
  await settle();
  expect(dialog()?.querySelector("[role=alert]")?.textContent).toBe(
    "Config changed since it was loaded.",
  );

  button("Switch to QuickJS")!.click();
  flush();
  saves.shift()!({ saved: true });
  await settle();
  expect(dialog()).toBeNull();

  setRoles([
    guest([
      {
        agentId: "main",
        reason: "quickjs_unavailable",
        detail: 'Code Mode executor "quickjs" is unavailable or disabled.',
      },
    ]),
  ]);
  flush();
  expect(notice()?.textContent).toContain(
    'QuickJS is selected for main but can\'t load: Code Mode executor "quickjs" is unavailable or disabled.',
  );
  expect(button("Switch to QuickJS…")).toBeUndefined();

  setRoles([guest([])]);
  flush();
  expect(notice()).toBeNull();
});

it("shows the notice without an action to viewers who cannot write config", () => {
  const { container } = mountSolid(() => (
    <CodeModeRoleNotice roles={[guest([{ agentId: "main", reason: "node_executor" }]), guest()]} />
  ));
  flush();
  expect(container.textContent).toContain("Guests on main won't get Code Mode.");
  expect(container.querySelector(".ocid-access__code-mode-notice button")).toBeNull();
});

it("offers no switch and explains why when QuickJS can't load", () => {
  const switchToQuickjs = vi.fn<QuickjsSwitch>();
  const { container } = mountSolid(() => (
    <CodeModeRoleNotice
      roles={[
        guest([
          {
            agentId: "main",
            reason: "node_executor",
            quickjsUnavailable: "QuickJS plugin disabled.",
          },
        ]),
      ]}
      switchToQuickjs={switchToQuickjs}
    />
  ));
  flush();
  expect(container.textContent).toContain(
    "QuickJS can't load on this Gateway, so switching isn't offered and these agents keep Node: QuickJS plugin disabled.",
  );
  expect(container.querySelector(".ocid-access__code-mode-notice button")).toBeNull();
});

it.each([
  [undefined, { executor: "quickjs" }],
  [{ timeoutMs: 5000, executor: "node" }, { executor: "quickjs" }],
  [true, { enabled: true, executor: "quickjs" }],
  [false, { enabled: false, executor: "quickjs" }],
  ["auto", { enabled: "auto", executor: "quickjs" }],
])("keeps agent Code Mode activation %j when switching to QuickJS", (codeMode, expected) => {
  expect(
    quickjsExecutorPatch({ agents: { entries: { main: { tools: { codeMode } }, research: {} } } }, [
      "main",
      "research",
    ]),
  ).toEqual({
    agents: {
      entries: {
        main: { tools: { codeMode: expected } },
        research: { tools: { codeMode: { executor: "quickjs" } } },
      },
    },
  });
});

it("patches authored agent keys and refuses agents the config no longer has", () => {
  expect(
    quickjsExecutorPatch({ agents: { entries: { OPS: { tools: { codeMode: true } } } } }, ["ops"]),
  ).toEqual({
    agents: { entries: { OPS: { tools: { codeMode: { enabled: true, executor: "quickjs" } } } } },
  });
  expect(quickjsExecutorPatch({}, ["main"])).toEqual({
    agents: { entries: { main: { tools: { codeMode: { executor: "quickjs" } } } } },
  });
  expect(quickjsExecutorPatch({ agents: { entries: { main: {} } } }, ["retired"])).toBeUndefined();
  expect(quickjsExecutorPatch({ agents: { list: [{ id: "main" }] } }, ["main"])).toBeUndefined();
});
