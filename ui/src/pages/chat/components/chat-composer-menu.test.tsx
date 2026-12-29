import { createMemo, createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { i18n } from "../../../i18n/index.ts";
import { projectMutableSource } from "../../../lib/reactive/projection.ts";
import type { SessionToolOverrides } from "../../../lib/sessions/patch.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { buildSkillLibraryMock } from "../../../test-helpers/skill-library-fixtures.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { ComposerSkillCatalog } from "../composer-capability-catalog.ts";
import type { ComposerLibraryProps } from "../composer-library-session.ts";
import {
  docsServer,
  docsTools,
  makeCapabilities,
  makeMenu,
} from "./chat-composer-menu.test-support.ts";
import {
  ComposerMenuLoadingRows,
  renderComposerMenuOption as ComposerMenuOption,
} from "./chat-composer-menu.tsx";
import { ChatComposerPlusMenu } from "./chat-composer-plus-menu.tsx";
import type { ChatComposerPlusMenuProps as Menu } from "./chat-composer-plus-menu.types.ts";
import { createSlashMenu, type SlashMenuHost } from "./chat-composer-slash-menu-state.ts";
import { SlashMenu } from "./chat-composer-slash-menu.tsx";

function mountSlashMenu(paneId: string, draft = "/") {
  const host: SlashMenuHost = {
    paneId,
    getDraft: () => draft,
    commitDraft: vi.fn(),
    getTextarea: () => null,
    resolveArgOptions: () => [],
    runCommand: vi.fn(),
    canRun: () => true,
  };
  let menu!: ReturnType<typeof createSlashMenu>;
  const view = mountSolid(() => {
    menu = createSlashMenu();
    return <SlashMenu menu={menu} host={host} draft={draft} />;
  });
  menu.update(draft, host);
  return { menu, host, view };
}

it("navigates the full slash menu in visual order and runs the highlighted command", async () => {
  const { menu, host, view } = mountSlashMenu("menu-keyboard-order");
  flush();
  await import("./chat-composer-slash-menu-options.tsx");
  await waitForSolid(() => expect(view.container.querySelector('[aria-busy="true"]')).toBeNull());
  const options = view.getAllByRole("option");
  const names = options.map((option) => option.querySelector(".slash-menu-name")!.textContent);
  expect(names[0]).toBe("Stop");
  const compactIndex = names.findIndex((name) => name?.startsWith("Compact"));
  expect(compactIndex).toBeGreaterThanOrEqual(0);
  expect(names[compactIndex + 1]).toMatch(/^Fork session\b/);
  expect(view.getByRole("option", { selected: true })).toBe(options[0]);

  const press = (key: string) => {
    const event = new KeyboardEvent("keydown", { key, cancelable: true });
    expect(menu.handleKeydown(event, host)).toBe(true);
    flush();
  };
  for (const key of ["ArrowDown", "ArrowUp"]) {
    for (let step = 1; step <= options.length; step += 1) {
      press(key);
      const index =
        key === "ArrowDown" ? step % options.length : (options.length - step) % options.length;
      expect(view.getByRole("option", { selected: true })).toBe(options[index]);
    }
  }

  const clearIndex = names.indexOf("/clear");
  expect(clearIndex).toBeGreaterThan(0);
  for (let step = 0; step < clearIndex; step += 1) {
    press("ArrowDown");
  }
  expect(view.getByRole("option", { selected: true })).toBe(options[clearIndex]);
  press("Enter");
  expect(host.commitDraft).toHaveBeenCalledExactlyOnceWith("/clear");
  expect(host.runCommand).toHaveBeenCalledOnce();
});

it("marks the current argument separately from keyboard selection and keeps slash activation", async () => {
  let draft = "/think";
  const host: SlashMenuHost = {
    paneId: "current-argument",
    getDraft: () => draft,
    commitDraft: (next) => {
      draft = next;
    },
    getTextarea: () => null,
    resolveArgOptions: () => ["default", "low", "medium", "high"],
    runCommand: vi.fn(),
    canRun: () => true,
  };
  let menu!: ReturnType<typeof createSlashMenu>;
  const [current, setCurrent] = createSignal("");
  const view = mountSolid(() => {
    menu = createSlashMenu();
    return (
      <SlashMenu
        menu={menu}
        host={host}
        draft={draft}
        model={{
          activeRunId: null,
          connected: true,
          gatewayAvailable: true,
          loading: false,
          modelCatalog: [],
          modelCatalogState: { hasSnapshot: true, status: "ready" },
          modelSwitching: false,
          sending: false,
          sessionKey: "current-argument",
          selectedSession: undefined,
          thinkingSession: { thinkingLevel: current(), thinkingDefault: "medium" },
          sessionsResult: null,
          stream: null,
        }}
      />
    );
  });
  menu.update(draft, host);
  await waitForSolid(() =>
    expect(view.container.querySelector(".slash-menu-value")?.textContent).toBe("Medium"),
  );
  menu.handleKeydown(new KeyboardEvent("keydown", { key: "Tab" }), host);
  flush();
  await waitForSolid(() => {
    expect(view.container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(view.getAllByRole("option")).toHaveLength(4);
  });
  const medium = view.getByRole("option", { name: "medium" });
  expect(medium.classList.contains("slash-menu-item--current")).toBe(true);
  expect(view.getByRole("option", { selected: true }).textContent?.trim()).toBe("default");
  menu.handleKeydown(new KeyboardEvent("keydown", { key: "ArrowDown" }), host);
  flush();
  expect(view.getByRole("option", { selected: true }).textContent?.trim()).toBe("low");
  expect(medium.classList.contains("slash-menu-item--current")).toBe(true);
  setCurrent("high");
  flush();
  expect(medium.classList.contains("slash-menu-item--current")).toBe(false);
  expect(
    view.getByRole("option", { name: "high" }).classList.contains("slash-menu-item--current"),
  ).toBe(true);
  menu.handleKeydown(new KeyboardEvent("keydown", { key: "Enter" }), host);
  flush();
  expect(draft).toBe("/think low");
  expect(host.runCommand).toHaveBeenCalledOnce();
});

it("keeps loading suggestions named, selected and actionable", () => {
  const select = vi.fn();
  const [activeId, setActiveId] = createSignal("pending-status");
  const view = mountSolid(() => (
    <div role="listbox" aria-label="Suggestions">
      <ComposerMenuLoadingRows
        activeId={activeId()}
        rows={["status", "help"].map((name) => ({
          id: `pending-${name}`,
          name: `/${name}`,
          description: `Show ${name}`,
          select,
          hover: () => setActiveId(`pending-${name}`),
        }))}
      />
    </div>
  ));
  const status = view.getByRole("option", { name: "/status Show status", selected: true });
  const help = view.getByRole("option", { name: "/help Show help", selected: false });
  help.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
  flush();
  expect(view.getByRole("option", { selected: true })).toBe(help);
  expect(status.getAttribute("aria-selected")).toBe("false");
  help.click();
  expect(select).toHaveBeenCalledOnce();
});

it("keeps current editing state when suggestion rows load after dismissal", async () => {
  const { menu, host, view } = mountSlashMenu("lazy-menu-dismissal");
  flush();
  menu.reset();
  await import("./chat-composer-slash-menu-options.tsx");
  flush();
  expect(view.queryByRole("listbox")).toBeNull();

  menu.update("/", host);
  flush();
  menu.hover(menu.state.slashMenuItems.findIndex((entry) => entry.key === "status"));
  await waitForSolid(() => expect(view.getByRole("option", { selected: true })).toBeTruthy());
  expect(view.getByRole("option", { selected: true }).textContent).toContain("/status");
});

it("uses the current focus policy on a retained suggestion option", () => {
  const [preserveFocus, setPreserveFocus] = createSignal(true);
  const view = mountSolid(() => (
    <ComposerMenuOption
      id="retained-option"
      active={false}
      preserveFocus={preserveFocus()}
      select={vi.fn()}
      hover={vi.fn()}
      icon={undefined}
      name="Suggestion"
      description=""
    />
  ));
  const option = view.getByRole("option");
  for (const preserve of [true, false, true]) {
    setPreserveFocus(preserve);
    flush();
    expect(view.getByRole("option")).toBe(option);
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    option.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(preserve);
  }
});

it("retains the slash viewport through row loading and selection changes, and resets it for a new mode", async () => {
  const command = { key: "status", name: "status", description: "Show status" };
  const { menu, host, view } = mountSlashMenu("menu-retention");
  flush();
  const viewport = view.container.querySelector<HTMLElement>(".slash-menu__scroll")!;
  viewport.scrollTop = 120;
  await waitForSolid(() => expect(view.getByRole("option", { selected: true })).toBeTruthy());
  expect(view.container.querySelector(".slash-menu__scroll")).toBe(viewport);
  menu.hover(menu.state.slashMenuItems.findIndex((entry) => entry.key === "status"));
  flush();
  expect(view.container.querySelector(".slash-menu__scroll")).toBe(viewport);
  expect(viewport.scrollTop).toBe(120);
  expect(view.getByRole("option", { selected: true }).textContent).toContain("/status");

  host.resolveArgOptions = () => ["on", "off", "other"];
  menu.selectCommand(command, host);
  flush();
  await waitForSolid(() => expect(view.getByRole("option", { selected: true })).toBeTruthy());
  const argumentsViewport = view.container.querySelector<HTMLElement>(".slash-menu__scroll")!;
  expect(argumentsViewport).not.toBe(viewport);
  expect(argumentsViewport.scrollTop).toBe(0);
  expect(view.getByRole("option", { selected: true }).textContent?.trim()).toBe("on");
  for (const [draft, args, expected] of [
    ["/status ", ["on", "off", "other"], "off"],
    ["/status ", ["off", "on", "other"], "off"],
    ["/status o", ["off", "on", "other"], "off"],
    ["/status o", ["off", "other"], "off"],
    ["/verbose ", ["off", "other"], "off"],
  ] as const) {
    menu.hover(1);
    flush();
    host.resolveArgOptions = () => [...args];
    menu.update(draft, host);
    flush();
    expect(menu.state.slashMenuArgItems[menu.state.slashMenuIndex]).toBe(expected);
  }

  menu.reset();
  flush();
  expect(view.queryByRole("listbox")).toBeNull();
});

it("retains the focused capability row and management link through catalog refreshes", async () => {
  const onNavigate = vi.fn();
  const [menu, setMenu] = createSignal<Menu>(
    makeMenu({
      open: true,
      view: "skills",
      capabilityMenu: makeCapabilities({
        onOpenToolAccess: vi.fn(),
        skills: [
          { key: "focused", name: "Focused skill", enabled: true, baseEnabled: true },
          { key: "broken", name: "Broken", enabled: false, baseEnabled: true, missingDeps: true },
          { key: "private", name: "Private", enabled: false, baseEnabled: true, blocked: true },
        ],
        onNavigate,
      }),
    }),
  );
  const view = mountSolid(() => <ChatComposerPlusMenu menu={menu()} />);
  const checkbox = (name: string) => view.getByRole("menuitemcheckbox", { name, hidden: true });
  const update = (
    changes: Partial<Menu>,
    capability: Partial<NonNullable<ReturnType<NonNullable<Menu["capabilityMenu"]>["read"]>>> = {},
  ) =>
    setMenu((previous) => ({
      ...previous,
      ...changes,
      capabilityMenu: makeCapabilities({ ...previous.capabilityMenu!.read()!, ...capability }),
    }));
  await import("./chat-composer-plus-menu-content.tsx");
  await import("./chat-composer-plus-menu-subview.tsx");
  await waitForSolid(() => expect(checkbox("Focused skill")).toBeTruthy());
  for (const [name, description] of [
    ["Broken", "This skill’s requirements aren’t met."],
    ["Private", "Not available for this agent"],
  ]) {
    expect(
      view.getByRole("menuitem", { name, description, hidden: true }).hasAttribute("disabled"),
    ).toBe(true);
  }
  const row = view.container.querySelector<HTMLButtonElement>('[data-value="skill:focused"]')!;
  await waitForSolid(() =>
    expect(row.closest("[data-menu-content]")?.getAttribute("data-phase")).toBe("open"),
  );
  expect(row.closest("[data-menu-content]")?.matches(":popover-open")).toBe(true);
  row.focus();
  expect(document.activeElement).toBe(row);

  update(
    { toolOverrides: { skills: { focused: false } } },
    {
      skills: [{ key: "focused", name: "Focused skill", enabled: false, baseEnabled: true }],
    },
  );
  flush();
  expect(view.container.querySelector('[data-value="skill:focused"]')).toBe(row);
  expect(document.activeElement).toBe(row);
  await waitForSolid(() => expect(row.getAttribute("aria-checked")).toBe("false"));

  update(
    {},
    {
      skillsRead: null,
      skills: [
        { key: "new", name: "New skill", enabled: true, baseEnabled: true },
        { key: "focused", name: "Refreshed skill", enabled: false, baseEnabled: true },
      ],
    },
  );
  await waitForSolid(() => {
    expect(view.container.querySelector('[data-value="skill:focused"]')).toBe(row);
    expect(row.textContent).toContain("Refreshed skill");
  });
  expect(row.getAttribute("aria-checked")).toBe("false");
  expect(document.activeElement).toBe(row);

  const manage = view.getByRole("menuitem", { name: "Manage skills", hidden: true });
  expect(manage.getAttribute("href")).toBe("/control/skills");
  const modifiedClick = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    metaKey: true,
  });
  manage.dispatchEvent(modifiedClick);
  expect(modifiedClick.defaultPrevented).toBe(false);
  expect(onNavigate).not.toHaveBeenCalled();
  manage.click();
  await waitForSolid(() => expect(onNavigate).toHaveBeenCalledExactlyOnceWith("skills"));

  update(
    {
      view: "connectors",
      toolOverrides: { mcpServers: { docs: true } },
    },
    { mcpServers: [docsServer(false)] },
  );
  await waitForSolid(() =>
    expect(view.getByRole("switch", { name: "docs", hidden: true })).toBeTruthy(),
  );
  const connector = view.getByRole("switch", { name: "docs", hidden: true });
  setMenu((previous) => ({ ...previous, toolOverrides: null }));
  await waitForSolid(() =>
    expect(view.getByRole("switch", { name: "docs", hidden: true })).toBe(connector),
  );

  update({}, { toolsEffectiveResult: docsTools(true) });
  (view.container.querySelector('[data-value="server:docs"]') as HTMLElement).click();
  await waitForSolid(() => {
    expect(checkbox("Search documents")).toBeTruthy();
    expect(checkbox("list")).toBeTruthy();
  });
  const message = "The document server could not start.";
  update(
    {},
    {
      mcpServers: [docsServer(true)],
      toolsEffectiveResult: {
        ...docsTools(),
        groups: [],
        notices: [
          { id: "mcp-server-diagnostic:docs", severity: "warning", message, servers: ["docs"] },
        ],
      },
    },
  );
  await waitForSolid(() => {
    expect(connector.closest('[data-value="server:docs"]')?.textContent).toContain(
      "Needs attention",
    );
    expect(view.getByText("docs couldn't start.", { exact: true })).toBeTruthy();
    const details = view.getByText("Show details", { exact: true }).closest("details");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("code")?.textContent).toBe(message);
  });
});

it("retains attachment choices while the native menu closes and reopens", async () => {
  const base = makeMenu();
  const [open, setOpen] = createSignal(false);
  const toggle = {
    value: "test-toggle",
    label: "Test toggle",
    checked: false,
    disabled: false,
    onChange: vi.fn(),
  };
  const view = mountSolid(() => (
    <ChatComposerPlusMenu
      menu={{
        ...base,
        open: open(),
        rootToggles: [{ ...toggle, icon: "pencil" }],
        onOpenChange: setOpen,
        onViewChange: vi.fn(),
      }}
    />
  ));
  const trigger = view.container.querySelector<HTMLButtonElement>(
    ".agent-chat__input-btn--attach",
  )!;
  trigger.click();
  await waitForSolid(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  await import("./chat-composer-plus-menu-content.tsx");
  await waitForSolid(() =>
    expect(view.getByRole("menuitemcheckbox", { name: "Test toggle", hidden: true })).toBeTruthy(),
  );
  const choice = view.getByRole("menuitemcheckbox", { name: "Test toggle", hidden: true });
  expect(choice.querySelector("svg")).not.toBeNull();
  setOpen(false);
  flush();
  setOpen(true);
  flush();
  expect(view.container.querySelector('[data-value="test-toggle"]')).toBe(choice);
});

it.each(["item", "external", "closed"] as const)(
  "preserves newer %s focus after changing capability views",
  async (target) => {
    const base = makeMenu();
    const [currentView, setView] = createSignal<Menu["view"]>("connectors");
    const [open, setOpen] = createSignal(true);
    const view = mountSolid(() => (
      <>
        <input aria-label="Newer focus" />
        <ChatComposerPlusMenu
          menu={{
            ...base,
            open: open(),
            view: currentView(),
            onOpenChange: setOpen,
            onViewChange: setView,
            capabilityMenu: makeCapabilities({ mcpServers: [docsServer(true)] }),
          }}
        />
      </>
    ));
    await import("./chat-composer-plus-menu-content.tsx");
    await waitForSolid(() =>
      expect(view.getByRole("menuitem", { name: "Plugins", hidden: true })).toBeTruthy(),
    );
    const back = view.getByRole("menuitem", { name: "Plugins", hidden: true });
    await waitForSolid(() =>
      expect(back.closest("[data-menu-content]")?.getAttribute("data-phase")).toBe("open"),
    );
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    try {
      back.focus();
      back.click();
      let focused: HTMLElement;
      if (target === "item") {
        flush();
        focused = view.getByRole("menuitem", { name: "Skills", hidden: true });
      } else if (target === "closed") {
        setOpen(false);
        focused = document.body;
      } else {
        focused = view.getByRole("textbox", { name: "Newer focus" });
      }
      if (target !== "closed") {
        focused.focus();
      }
      flush();
      for (const callback of frames) {
        callback(0);
      }
      expect(document.activeElement).toBe(focused);
    } finally {
      raf.mockRestore();
    }
  },
);

it("keeps skill navigation live through failure, retry and a retired connection read", async () => {
  const failed = createDeferred<unknown>();
  const retired = createDeferred<unknown>();
  const current = createDeferred<unknown>();
  for (const request of [failed, retired, current]) {
    onTestFinished(() => request.resolve({ skills: [] }));
  }
  const request = vi
    .fn()
    .mockReturnValueOnce(failed.promise)
    .mockReturnValueOnce(retired.promise)
    .mockReturnValueOnce(current.promise);
  // SAFETY: the catalog only consumes the Gateway request contract in this fixture.
  const client = { request } as unknown as GatewayBrowserClient;
  let epoch = 1;
  let overrides: SessionToolOverrides | null = null;
  let publish = () => {};
  const catalog = new ComposerSkillCatalog(() => publish());
  const [selectedSkill, availableSkill] = buildSkillLibraryMock();
  const library: ComposerLibraryProps = {
    result: {
      entries: [selectedSkill.entry, availableSkill.entry],
      profileId: "profile-alice",
      multipleProfiles: true,
      defaultTarget: "personal",
      canManageWorkspace: false,
      defaultSelectionLimit: 64,
      session: {
        sessionKey: "main",
        selections: [{ ...selectedSkill.entry }],
        attachable: [availableSkill.entry],
      },
    },
    loading: false,
    busy: false,
    error: null,
    canWrite: true,
    onReload: vi.fn(),
    onRead: vi.fn(),
    onActivate: vi.fn(),
  };
  const load = () => {
    const admittedEpoch = epoch;
    catalog.load(client, admittedEpoch, "main", () => admittedEpoch === epoch);
  };
  const view = mountSolid(() => {
    const projection = projectMutableSource(catalog, (owner) => ({
      skills: owner.rows("main", overrides),
      skillsRead: owner.read("main"),
    }));
    publish = projection.publish;
    const [open, setOpen] = createSignal(false);
    const [selected, setSelected] = createSignal<Menu["view"]>("root");
    const menu = createMemo(() =>
      makeMenu({
        open: open(),
        view: selected(),
        toolOverrides: overrides,
        onOpenChange: setOpen,
        onViewChange: setSelected,
        capabilityMenu: makeCapabilities({
          ...projection.read(),
          library,
          onLoadSkills: load,
          onPatchToolOverrides: (next) => {
            overrides = next;
            publish();
          },
        }),
      }),
    );
    return <ChatComposerPlusMenu menu={menu()} />;
  });
  const trigger = view.container.querySelector<HTMLButtonElement>(
    ".agent-chat__input-btn--attach",
  )!;
  const panel = view.container.querySelector<HTMLElement>(".agent-chat__capability-menu-panel")!;
  expect(request).not.toHaveBeenCalled();
  trigger.click();
  await import("./chat-composer-plus-menu-content.tsx");
  const item = (name: string) => view.getByRole("menuitem", { name, hidden: true });
  const waitForItem = (name: string) => waitForSolid(() => expect(item(name)).toBeTruthy());
  const waitForLoading = () =>
    waitForSolid(() =>
      expect(view.getByRole("status").getAttribute("aria-label")).toContain("Loading skills"),
    );
  await waitForItem("Skills");
  item("Skills").click();
  await waitForLoading();
  item("release-notes Alice").click();
  await waitForItem("Read skill");
  item("Read skill").click();
  expect(library.onRead).toHaveBeenCalledExactlyOnceWith(
    selectedSkill.entry.skillId,
    selectedSkill.entry.revision,
  );
  item("release-notes").click();
  await waitForLoading();
  const back = item("Skills");
  let manage = item("Manage skills");
  const libraryRow = item("release-notes Alice");
  const libraryAdd = item("Add from libraries");
  back.focus();
  back.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
  );
  await waitForSolid(() => expect(document.activeElement).toBe(libraryRow));
  failed.reject(new Error("Synthetic skill read failure"));
  await waitForSolid(() =>
    expect(view.getByRole("alert").textContent).toBe(
      "Couldn’t load skills for this agent. Close and reopen the + menu, then select Skills again.",
    ),
  );
  expect(panel.matches(":popover-open")).toBe(true);
  expect(item("Skills")).toBe(back);
  expect(item("Manage skills")).toBe(manage);
  expect(item("release-notes Alice")).toBe(libraryRow);
  expect(item("Add from libraries")).toBe(libraryAdd);
  expect(document.activeElement).toBe(libraryRow);
  libraryAdd.click();
  await waitForSolid(() =>
    expect(
      view.container.querySelector(`[data-value="library-attach:${availableSkill.entry.skillId}"]`),
    ).not.toBeNull(),
  );
  (
    view.container.querySelector(
      `[data-value="library-attach:${availableSkill.entry.skillId}"]`,
    ) as HTMLButtonElement
  ).click();
  expect(library.onActivate).toHaveBeenCalledExactlyOnceWith(
    "attach",
    availableSkill.entry.skillId,
    availableSkill.entry.revision,
  );
  item("Add from libraries").click();
  await waitForSolid(() =>
    expect(view.getByRole("alert").textContent).toContain("Couldn’t load skills"),
  );
  manage = item("Manage skills");
  trigger.click();
  await waitForSolid(() => expect(panel.matches(":popover-open")).toBe(false));
  trigger.click();
  await waitForSolid(() => {
    expect(request).toHaveBeenCalledTimes(2);
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.getByRole("status").getAttribute("aria-label")).toContain("Loading skills");
  });
  trigger.click();
  await waitForSolid(() => expect(panel.matches(":popover-open")).toBe(false));
  epoch = 2;
  catalog.synchronize(client, epoch);
  publish();
  trigger.click();
  await waitForSolid(() => expect(request).toHaveBeenCalledTimes(3));
  const skill = (name: string) => ({
    name,
    skillKey: name,
    disabled: false,
    blockedByAllowlist: false,
    missing: { anyBins: [], bins: [], env: [], config: [], os: [] },
  });
  retired.resolve({ skills: [skill("Retired skill")] });
  overrides = { skills: { Current: false } };
  publish();
  await Promise.resolve();
  flush();
  expect(view.queryByRole("menuitemcheckbox", { name: "Retired skill", hidden: true })).toBeNull();
  expect(view.getByRole("status").getAttribute("aria-label")).toContain("Loading skills");
  current.resolve({ skills: [skill("Current")] });
  await waitForSolid(() =>
    expect(
      view
        .getByRole("menuitemcheckbox", { name: "Current", hidden: true })
        .getAttribute("aria-checked"),
    ).toBe("false"),
  );
  expect(view.container.querySelector(".agent-chat__input-btn--attach")).toBe(trigger);
  expect(item("Skills")).toBe(back);
  expect(item("Manage skills")).toBe(manage);
  expect(item("release-notes Alice").hasAttribute("disabled")).toBe(false);
  const recoveredLibraryAdd = item("Add from libraries");
  expect(recoveredLibraryAdd.hasAttribute("disabled")).toBe(false);
  recoveredLibraryAdd.focus();
  recoveredLibraryAdd.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
  );
  const row = view.getByRole("menuitemcheckbox", { name: "Current", hidden: true });
  await waitForSolid(() => expect(document.activeElement).toBe(row));
  row.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
  );
  await waitForSolid(() => expect(catalog.rows("main", overrides)?.[0]?.enabled).toBe(true));
  await waitForSolid(() => expect(row.getAttribute("aria-checked")).toBe("true"));
  expect(panel.matches(":popover-open")).toBe(true);
});

function waitForMenuControl(view: ReturnType<typeof mountSolid>, role: string, name: string) {
  return waitForSolid(() =>
    expect(view.queryByRole(role, { name, hidden: true }), `${role}: ${name}`).not.toBeNull(),
  );
}

it("filters skills across groups and restores the catalog when header search closes", async () => {
  const base = makeMenu({
    open: true,
    view: "skills",
    capabilityMenu: makeCapabilities({
      skills: [
        { key: "notes", name: "Notes", enabled: true, baseEnabled: true },
        { key: "nfd", name: "e\u0301", enabled: false, baseEnabled: false, missingDeps: true },
      ],
    }),
  });
  const [menu, setMenu] = createSignal(base);
  const view = mountSolid(() => <ChatComposerPlusMenu menu={menu()} />);
  await waitForMenuControl(view, "button", "Search skills");
  view.getByRole("button", { name: "Search skills", hidden: true }).click();
  await waitForMenuControl(view, "searchbox", "Search skills");
  const input = view.getByRole("searchbox", {
    name: "Search skills",
    hidden: true,
  }) as HTMLInputElement;
  input.value = "É";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await waitForSolid(() => {
    expect(view.queryByRole("menuitemcheckbox", { name: "Notes", hidden: true })).toBeNull();
    expect(
      view.getByRole("menuitem", { name: "e\u0301", hidden: true }).getAttribute("aria-disabled"),
    ).toBe("true");
  });
  input.value = "missing";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await waitForSolid(() =>
    expect(view.container.textContent).toContain("No skills match your search."),
  );
  view.getByRole("menuitem", { name: "Skills", hidden: true }).click();
  await waitForSolid(() => {
    expect(view.queryByRole("searchbox", { name: "Search skills", hidden: true })).toBeNull();
    expect(view.getByRole("menuitemcheckbox", { name: "Notes", hidden: true })).not.toBeNull();
    expect(view.getByRole("menuitem", { name: "e\u0301", hidden: true })).not.toBeNull();
  });
  setMenu((previous) => ({ ...previous, view: "libraries" }));
  await waitForSolid(() => {
    expect(view.getByRole("menuitem", { name: "Add from libraries", hidden: true })).not.toBeNull();
    expect(view.queryByRole("button", { name: "Search skills", hidden: true })).toBeNull();
  });
  setMenu((previous) => ({
    ...previous,
    view: "library:release",
    capabilityMenu: makeCapabilities({
      ...previous.capabilityMenu!.read()!,
      library: {
        loading: false,
        busy: false,
        error: null,
        canWrite: true,
        onRead: vi.fn(),
        onActivate: vi.fn(),
        onReload: vi.fn(),
        result: {
          entries: [],
          profileId: "alice",
          multipleProfiles: false,
          defaultTarget: "personal",
          canManageWorkspace: false,
          defaultSelectionLimit: 10,
          session: {
            sessionKey: "main",
            attachable: [],
            selections: [
              {
                skillId: "release",
                name: "release-notes",
                slug: "release-notes",
                description: "Draft release notes",
                revision: "a".repeat(64),
                ownerProfileId: "alice",
                ownerLabel: "Alice",
              },
            ],
          },
        },
      },
    }),
  }));
  await waitForSolid(() =>
    expect(view.getByRole("menuitem", { name: "release-notes", hidden: true })).not.toBeNull(),
  );
  setMenu((previous) => ({ ...previous, view: "connectors" }));
  await waitForSolid(() =>
    expect(view.getByRole("menuitem", { name: "Plugins", hidden: true })).not.toBeNull(),
  );
});

it.each([
  {
    stale: false,
    hint: "Web search is off for this Gateway. It can’t be turned on for a single session.",
  },
  {
    stale: true,
    hint: "Web search is off for this Gateway. Select Web search to clear this session’s choice to turn it on.",
  },
])(
  "describes Web search when Gateway search is off (stale choice: $stale)",
  async ({ stale, hint }) => {
    const patch = vi.fn();
    const skills = { "fixture-skill": false };
    const menu = makeMenu({
      open: true,
      toolOverrides: stale ? { webSearch: true, skills } : null,
      capabilityMenu: makeCapabilities({
        webSearchBaseEnabled: false,
        onPatchToolOverrides: patch,
      }),
    });
    const view = mountSolid(() => <ChatComposerPlusMenu menu={menu} />);
    const row = await view.findByRole("menuitemcheckbox", { name: "Web search", hidden: true });
    expect(row.getAttribute("title")).toBe(hint);
    expect(row.getAttribute("aria-checked")).toBe("false");
    expect(row.hasAttribute("disabled")).toBe(!stale);
    row.click();
    if (stale) {
      expect(patch).toHaveBeenCalledExactlyOnceWith({ skills });
    } else {
      expect(patch).not.toHaveBeenCalled();
    }
  },
);

it("expands one server at a time and keeps switch and bulk tool actions separate", async () => {
  const effectiveTools = docsTools(true);
  effectiveTools.groups[0]!.tools[1]!.label = "find";
  const patch = vi.fn();
  const open = vi.fn();
  const [overrides, setOverrides] = createSignal<SessionToolOverrides | null>(null);
  const base = makeMenu({ open: true, view: "connectors" });
  const [currentView, setCurrentView] = createSignal<Menu["view"]>("connectors");
  const view = mountSolid(() => (
    <ChatComposerPlusMenu
      menu={{
        ...base,
        view: currentView(),
        onViewChange: setCurrentView,
        toolOverrides: overrides(),
        capabilityMenu: makeCapabilities({
          webSearchBaseEnabled: false,
          skills: [
            {
              key: "release",
              name: "Release",
              enabled: false,
              baseEnabled: true,
              missingDeps: true,
            },
          ],
          mcpServers: [docsServer(true), { ...docsServer(true), name: "other" }],
          toolsEffectiveResult: effectiveTools,
          onOpenToolAccess: open,
          onPatchToolOverrides: (value) => {
            patch(value);
            setOverrides(value);
          },
        }),
      }}
    />
  ));
  await waitForMenuControl(view, "switch", "docs");
  view.getByRole("switch", { name: "docs", hidden: true }).click();
  await waitForSolid(() => expect(patch).toHaveBeenLastCalledWith({ mcpServers: { docs: false } }));
  expect(open).not.toHaveBeenCalled();
  view.getByRole("menuitem", { name: "docs", hidden: true }).click();
  await waitForMenuControl(view, "menuitemcheckbox", "Search documents");
  view.getByRole("menuitem", { name: "Turn all off", hidden: true }).click();
  await waitForSolid(() =>
    expect(patch).toHaveBeenLastCalledWith({
      mcpServers: { docs: false },
      mcpToolsDeny: { docs: ["list", "search"] },
    }),
  );
  view.getByRole("menuitem", { name: "other", hidden: true }).click();
  await waitForSolid(() =>
    expect(
      view.queryByRole("menuitemcheckbox", { name: "Search documents", hidden: true }),
    ).toBeNull(),
  );
  expect(open).toHaveBeenLastCalledWith("other");
  setOverrides((current) => ({
    ...current,
    webSearch: true,
    skills: { release: true },
    mcpToolsDeny: { docs: ["list", "find", "search"] },
  }));
  setCurrentView("root");
  const tools = { name: "Tools for this session", hidden: true };
  const restore = { name: "Restore tool defaults", hidden: true };
  await waitForSolid(() => expect(view.getByRole("menuitem", tools)).not.toBeNull());
  view.getByRole("menuitem", tools).click();
  await waitForSolid(() => expect(view.getByText("4 custom settings")).not.toBeNull());
  expect(view.getByText("Saved as on, but off in Settings")).not.toBeNull();
  expect(view.getByText("Saved as on, currently unavailable")).not.toBeNull();
  expect(view.getByText("list, find, and Search documents")).not.toBeNull();
  const restoreButton = view.getByRole("menuitem", restore);
  restoreButton.focus();
  restoreButton.click();
  await waitForSolid(() => {
    expect(patch).toHaveBeenLastCalledWith(null);
    expect(document.activeElement).toBe(view.getByRole("menuitem", { name: "Back", hidden: true }));
    expect(view.queryByRole("menuitem", restore)).toBeNull();
  });
});

it("keeps a learned skill on and locked in a chat that saved it as off", async () => {
  const skill = (name: string, source: string) => ({
    name,
    skillKey: name,
    source,
    disabled: false,
    blockedByAllowlist: false,
    blockedByAgentFilter: false,
    missing: { anyBins: [], bins: [], env: [], config: [], os: [] },
  });
  const client = {
    request: async () => ({
      skills: [
        skill("weekly-notes", "openclaw-workshop"),
        skill("team-notes", "openclaw-workspace"),
      ],
    }),
  } as unknown as GatewayBrowserClient;
  const catalog = new ComposerSkillCatalog(() => {});
  catalog.load(client, 1, "main", () => true);
  await catalog.read("main");
  const toolOverrides = { skills: { "weekly-notes": false, "team-notes": false } };
  const patch = vi.fn();
  const [selected, setSelected] = createSignal<Menu["view"]>("skills");
  const view = mountSolid(() => (
    <ChatComposerPlusMenu
      menu={makeMenu({
        open: true,
        view: selected(),
        toolOverrides,
        capabilityMenu: makeCapabilities({
          skills: catalog.rows("main", toolOverrides),
          onPatchToolOverrides: patch,
        }),
      })}
    />
  ));
  await waitForMenuControl(view, "menuitemcheckbox", "weekly-notes");
  const row = (name: string) => view.getByRole("menuitemcheckbox", { name, hidden: true });
  const learned = "Learned skill — archive in Workshop to hide";
  expect(row("weekly-notes").getAttribute("aria-checked")).toBe("true");
  expect(row("weekly-notes").getAttribute("aria-disabled")).toBe("true");
  expect(row("weekly-notes").textContent).toContain(learned);
  expect(row("weekly-notes").getAttribute("aria-description")).toBe(learned);
  row("weekly-notes").focus();
  expect(document.activeElement).toBe(row("weekly-notes"));
  row("weekly-notes").click();
  expect(patch).not.toHaveBeenCalled();
  expect(row("team-notes").getAttribute("aria-checked")).toBe("false");
  expect(row("team-notes").getAttribute("aria-disabled")).toBeNull();

  setSelected("session-tools");
  await waitForSolid(() => expect(view.getByText("2 custom settings")).not.toBeNull());
  expect(view.getByText(learned)).not.toBeNull();
  expect(view.getAllByText("Saved as off")).toHaveLength(1);
});

it("does not offer a skill turned off in config as switchable until the Gateway turns it on", async () => {
  let diffsDisabled = true;
  const skill = (name: string, disabled: boolean) => ({
    name,
    skillKey: name,
    source: "openclaw-workspace",
    disabled,
    blockedByAllowlist: false,
    blockedByAgentFilter: false,
    missing: { anyBins: [], bins: disabled ? ["diff"] : [], env: [], config: [], os: [] },
  });
  const client = {
    request: async () => ({ skills: [skill("diffs", diffsDisabled), skill("team-notes", false)] }),
  } as unknown as GatewayBrowserClient;
  const catalog = new ComposerSkillCatalog(() => {});
  catalog.load(client, 1, "main", () => true);
  await catalog.read("main");
  const toolOverrides = { skills: { diffs: true } };
  const patch = vi.fn();
  const [selected, setSelected] = createSignal<Menu["view"]>("skills");
  const [skills, setSkills] = createSignal(catalog.rows("main", toolOverrides));
  const view = mountSolid(() => (
    <ChatComposerPlusMenu
      menu={makeMenu({
        open: true,
        view: selected(),
        toolOverrides,
        capabilityMenu: makeCapabilities({
          skills: skills(),
          skillsRead: catalog.read("main"),
          onPatchToolOverrides: patch,
        }),
      })}
    />
  ));
  await waitForMenuControl(view, "menuitemcheckbox", "team-notes");
  expect(view.queryByRole("menuitemcheckbox", { name: "diffs", hidden: true })).toBeNull();
  const row = view.getByRole("menuitem", { name: "diffs", description: "Disabled", hidden: true });
  expect(row.getAttribute("aria-disabled")).toBe("true");
  row.click();
  expect(patch).not.toHaveBeenCalled();

  setSelected("session-tools");
  await waitForSolid(() =>
    expect(view.getByText("Saved as on, currently unavailable")).not.toBeNull(),
  );

  diffsDisabled = false;
  catalog.load(client, 1, "main", () => true);
  await waitForSolid(() => expect(catalog.rows("main", toolOverrides)?.[0]?.enabled).toBe(true));
  setSkills(catalog.rows("main", toolOverrides));
  setSelected("skills");
  await waitForMenuControl(view, "menuitemcheckbox", "diffs");
  expect(
    view
      .getByRole("menuitemcheckbox", { name: "diffs", hidden: true })
      .getAttribute("aria-checked"),
  ).toBe("true");
});

it("does not call a saved skill off while skill status is loading or failed", async () => {
  const pending = createDeferred<null>();
  const view = mountSolid(() => (
    <ChatComposerPlusMenu
      menu={makeMenu({
        open: true,
        view: "session-tools",
        toolOverrides: { webSearch: false, skills: { "weekly-notes": false } },
        capabilityMenu: makeCapabilities({ skills: null, skillsRead: pending.promise }),
      })}
    />
  ));
  await waitForSolid(() => expect(view.getByText("Loading skills…")).not.toBeNull());
  expect(view.getByText("weekly-notes")).not.toBeNull();
  expect(view.getAllByText("Saved as off")).toHaveLength(1);

  pending.reject(new Error("skills.status failed"));
  await waitForSolid(() =>
    expect(view.getByRole("alert", { hidden: true }).textContent).toContain("Couldn’t load skills"),
  );
  expect(view.getAllByText("Saved as off")).toHaveLength(1);
  expect(
    view
      .getByRole("menuitem", { name: "Restore tool defaults", hidden: true })
      .getAttribute("aria-disabled"),
  ).toBeNull();
});

it("shows a selected MCP server as unavailable only for the agent denied its namespace", async () => {
  const patch = vi.fn();
  const [blocked, setBlocked] = createSignal(true);
  const view = mountSolid(() => (
    <ChatComposerPlusMenu
      menu={{
        ...makeMenu({ open: true, view: "connectors" }),
        capabilityMenu: makeCapabilities({
          mcpServers: [docsServer(true)],
          toolsEffectiveResult: {
            ...docsTools(true),
            policyBlockedMcpServers: blocked() ? ["docs"] : [],
          },
          onPatchToolOverrides: patch,
        }),
      }}
    />
  ));
  const serverSwitch = () => view.getByRole("switch", { name: "docs", hidden: true });
  await waitForSolid(() => expect(serverSwitch().hasAttribute("disabled")).toBe(true));
  expect(serverSwitch().getAttribute("aria-checked")).toBe("true");
  expect(view.getByText("docs · Not available for this agent")).not.toBeNull();
  serverSwitch().click();
  expect(patch).not.toHaveBeenCalled();

  setBlocked(false);
  await waitForSolid(() => expect(serverSwitch().hasAttribute("disabled")).toBe(false));
  serverSwitch().click();
  expect(patch).toHaveBeenCalledWith({ mcpServers: { docs: false } });
});

it("keeps MCP selection unchanged until the policy preview is ready", async () => {
  const patch = vi.fn();
  const [preview, setPreview] = createSignal<"loading" | "error" | "ready">("loading");
  const view = mountSolid(() => (
    <ChatComposerPlusMenu
      menu={makeMenu({
        open: true,
        view: "connectors",
        capabilityMenu: makeCapabilities({
          mcpServers: [docsServer(false)],
          toolsEffectiveResult: preview() === "ready" ? docsTools(true) : null,
          toolsEffectiveLoading: preview() === "loading",
          toolsEffectiveError: preview() === "error",
          toolAccessMutationBlockedReason:
            preview() === "error"
              ? "Could not load tools"
              : preview() === "loading"
                ? "Loading"
                : null,
          onPatchToolOverrides: patch,
        }),
      })}
    />
  ));
  const serverSwitch = () => view.getByRole("switch", { name: "docs", hidden: true });
  await waitForSolid(() => expect(serverSwitch().hasAttribute("disabled")).toBe(true));
  serverSwitch().click();
  setPreview("error");
  await waitForSolid(() => expect(serverSwitch().title).toBe("Could not load tools"));
  serverSwitch().click();
  expect(patch).not.toHaveBeenCalled();
  setPreview("ready");
  await waitForSolid(() => expect(serverSwitch().hasAttribute("disabled")).toBe(false));
  serverSwitch().click();
  expect(patch).toHaveBeenCalledWith({ mcpServers: { docs: true } });
});

async function openDocsTools(overrides: Parameters<typeof makeCapabilities>[0]) {
  const menu = makeMenu({
    open: true,
    view: "connectors",
    capabilityMenu: makeCapabilities({ mcpServers: [docsServer(true)], ...overrides }),
  });
  const view = mountSolid(() => <ChatComposerPlusMenu menu={menu} />);
  await waitForMenuControl(view, "menuitem", "docs");
  view.getByRole("menuitem", { name: "docs", hidden: true }).click();
  return view;
}

it("keeps colliding tool labels distinct without replacing unique friendly labels", async () => {
  const tools = docsTools(true);
  const [dash, underscore] = tools.groups[0]!.tools;
  dash!.mcpToolName = "search-items";
  underscore!.mcpToolName = "search_items";
  dash!.label = underscore!.label = "search_items";
  tools.groups[0]!.tools.push(
    { ...dash!, id: "docs_find", mcpToolName: "find", label: "search-items" },
    { ...dash!, id: "docs_lookup", mcpToolName: "lookup", label: "find" },
  );
  tools.groups[0]!.tools.push({
    ...dash!,
    id: "docs_read",
    mcpToolName: "read",
    label: "Read documents",
  });
  const patch = vi.fn();
  const view = await openDocsTools({
    toolsEffectiveResult: tools,
    onOpenToolAccess: vi.fn(),
    onPatchToolOverrides: patch,
  });
  await waitForMenuControl(view, "menuitemcheckbox", "search-items");
  expect(view.getByRole("menuitemcheckbox", { name: "search_items", hidden: true })).not.toBeNull();
  expect(view.getByRole("menuitemcheckbox", { name: "find", hidden: true })).not.toBeNull();
  expect(view.getByRole("menuitemcheckbox", { name: "lookup", hidden: true })).not.toBeNull();
  expect(
    view.getByRole("menuitemcheckbox", { name: "Read documents", hidden: true }),
  ).not.toBeNull();
  view.getByRole("menuitemcheckbox", { name: "search-items", hidden: true }).click();
  expect(patch).toHaveBeenCalledExactlyOnceWith({ mcpToolsDeny: { docs: ["search-items"] } });
});

it("describes a failed MCP tool inventory read and keeps Retry available", async () => {
  const open = vi.fn();
  const view = await openDocsTools({
    toolsEffectiveError: true,
    onOpenToolAccess: open,
  });
  await waitForSolid(() =>
    expect(view.getByRole("status").textContent).toBe(
      "Couldn’t load tools for this MCP server. Retry",
    ),
  );
  open.mockClear();
  view.getByRole("button", { name: "Retry", hidden: true }).click();
  expect(open).toHaveBeenCalledExactlyOnceWith("docs");
});

it.each(["mcp-not-yet-connected", "mcp-not-yet-listed", "mcp-stale-catalog"])(
  "shows the Gateway discovery guidance without a failure or Retry (%s)",
  async (id) => {
    const message = "MCP tools will appear here after the next agent run discovers them.";
    const tools = {
      ...docsTools(),
      groups: [],
      notices: [{ id, severity: "info" as const, message, servers: ["docs"] }],
    };
    const view = await openDocsTools({
      toolsEffectiveResult: tools,
      onOpenToolAccess: vi.fn(),
    });
    await waitForSolid(() => expect(view.getByRole("status").textContent).toBe(message));
    expect(view.queryByRole("button", { name: "Retry", hidden: true })).toBeNull();
    expect(view.container.textContent).not.toContain("Couldn’t load tools for this MCP server.");
  },
);

it.each([
  ["en", "Effort", "think"],
  ["en", "Speed", "fast"],
  ["de", "Aufwand", "think"],
] as const)(
  "finds the displayed %s command title %s and completes its invocation",
  async (locale, title, key) => {
    await i18n.setLocale(locale);
    onTestFinished(() => i18n.setLocale("en"));
    const draft = "/" + title.toLowerCase();
    const { menu, host, view } = mountSlashMenu("display-title", draft);
    await import("./chat-composer-slash-menu-options.tsx");
    await waitForSolid(() => expect(view.getByText(title, { exact: true })).not.toBeNull());
    expect(menu.state.slashMenuItems[menu.state.slashMenuIndex]?.key).toBe(key);
    menu.handleKeydown(new KeyboardEvent("keydown", { key: "Tab" }), host);
    flush();
    expect(host.commitDraft).toHaveBeenCalledExactlyOnceWith("/" + key + " ");
    expect(host.runCommand).not.toHaveBeenCalled();
  },
);
