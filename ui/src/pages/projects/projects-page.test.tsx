import { afterEach, describe, expect, it, vi } from "vitest";
import { retainGatewayResponsePayload } from "../../../../packages/gateway-client/src/protocol-request.ts";
import type { ProjectRecord } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError, type GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import { showConfirmChoiceDialog, showConfirmDialog } from "../../components/confirm-dialog.ts";
import { showInputDialog } from "../../components/input-dialog.tsx";
import type { ConfigPatchOptions } from "../../lib/config/config-gateway-operations.ts";
import { projectsForGateway } from "../../lib/projects.ts";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import "../../lib/toast-host.tsx";
import {
  createApplicationGateway,
  createApplicationGatewaySnapshot,
} from "../../test-helpers/application-context-fixtures.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { ProjectsModel } from "./projects-model.ts";
import { renderProjectsView } from "./projects-page.tsx";

// mock-isolation: Replace imperative confirmations so removal choices remain deterministic.
vi.mock("../../components/confirm-dialog.ts", () => ({
  showConfirmDialog: vi.fn(),
  showConfirmChoiceDialog: vi.fn(),
}));
// mock-isolation: Replace the imperative input dialog so rename and clone submissions stay scripted.
vi.mock("../../components/input-dialog.tsx", () => ({ showInputDialog: vi.fn() }));
// mock-isolation: Observe New Session catalog invalidation without its connection lifecycle.
vi.mock("../../lib/projects.ts", () => {
  const refresh = vi.fn(async () => undefined);
  return { projectsForGateway: vi.fn(() => ({ refresh })) };
});

const SITE: ProjectRecord = {
  id: "site",
  displayName: "site",
  source: "registered",
  repositoryIdentity: "openclaw/site",
  repoRoot: "/srv/site",
  originUrl: "https://github.com/openclaw/site.git",
};
const DOCS: ProjectRecord = {
  id: "docs",
  displayName: "docs",
  source: "cloned",
  repoRoot: "/srv/openclaw/projects/docs",
};
const WORKSPACE: ProjectRecord = {
  id: "workspace:main",
  displayName: "main",
  source: "workspace",
  agentId: "main",
  repoRoot: "/home/openclaw/.openclaw/workspace",
};
const ROLES = {
  admin: { sessions: { others: "write" }, agents: "*", scopes: ["operator.admin"] },
  contractor: {
    sessions: { others: "none" },
    agents: ["main"],
    scopes: ["operator.sessions.write"],
    projects: ["site"],
  },
  guest: { sessions: { others: "none" }, agents: "*", scopes: ["operator.sessions.write"] },
  operator: { sessions: { others: "write" }, agents: "*", scopes: ["operator.write"] },
  viewer: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
};
const METHODS = ["projects.list", "projects.register", "projects.remove", "projects.add"];

type Request = ReturnType<typeof vi.fn>;

function listRequest(projects: ProjectRecord[] = [SITE, DOCS, WORKSPACE]) {
  return vi.fn(async (method: string) => (method === "projects.list" ? { projects } : {}));
}

function createProjectsPage(
  request: Request | null,
  options: { scopes?: string[]; readOnly?: boolean; roles?: object | null } = {},
) {
  const snapshot: ApplicationGatewaySnapshot = createApplicationGatewaySnapshot({
    client: { request } as unknown as GatewayBrowserClient,
    phase: "connected",
    sessionKey: "main",
    hello: {
      type: "hello-ok",
      protocol: 1,
      auth: { role: "operator", scopes: options.scopes ?? ["operator.admin"] },
      features: { methods: METHODS },
    } as ApplicationGatewaySnapshot["hello"],
  });
  const { gateway } = createApplicationGateway(request ? snapshot : undefined);
  const sourceConfig =
    options.roles === null ? {} : { gateway: { roles: { definitions: options.roles ?? ROLES } } };
  const state = {
    connected: true,
    configSnapshot: { sourceConfig, hash: "base" },
    lastError: null as string | null,
    configAutoSaveStatus: "idle" as "idle" | "conflict",
  };
  const patches: ConfigPatchOptions[] = [];
  let patchGate: Promise<void> = Promise.resolve();
  const runtimeConfig = {
    state,
    canPatch: true,
    subscribe: () => () => undefined,
    ensureDisplayLoaded: vi.fn(async () => undefined),
    patchFromSnapshot: vi.fn(
      async (
        build: (
          config: Record<string, unknown>,
        ) => { options: ConfigPatchOptions } | { error: string },
      ) => {
        await patchGate;
        const built = build(sourceConfig);
        if ("error" in built) {
          state.lastError = built.error;
          return false;
        }
        patches.push(built.options);
        return true;
      },
    ),
  };
  const context = {
    basePath: "",
    gateway,
    navigate: vi.fn(),
    preload: vi.fn(async () => undefined),
    runtimeConfig,
    config: { current: { readOnlyConfig: options.readOnly ? { message: "" } : undefined } },
    agents: { state: { agentsList: null }, subscribe: () => () => undefined },
    agentIdentity: { get: () => null, subscribe: () => () => undefined },
  } as unknown as ApplicationContext;
  let publish: (() => void) | undefined;
  const model = new ProjectsModel(
    () => context,
    () => publish?.(),
  );
  const element = document.createElement("div");
  const toastHost = document.createElement("openclaw-toast-host");
  const shell = document.createElement("div");
  shell.append(element, toastHost);
  document.body.append(shell);
  mountSolid(
    () => {
      const { view } = projectCallbackOwner(
        (notify) => {
          publish = notify;
          return model;
        },
        (owner) => owner,
      );
      return renderProjectsView(model, view.read);
    },
    { container: element },
  );
  return {
    model,
    element,
    toastHost,
    patches,
    runtimeConfig,
    holdPatches(gate: Promise<void>) {
      patchGate = gate;
    },
    button: (label: string, root: ParentNode = document) =>
      [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === label),
    row: (name: string) =>
      [...element.querySelectorAll<HTMLElement>(".session-row")].find(
        (row) => row.querySelector(".session-row__title")?.textContent === name,
      ),
    rowText: (name: string) =>
      [...element.querySelectorAll(".session-row")]
        .find((row) => row.querySelector(".session-row__title")?.textContent === name)
        ?.textContent?.replace(/\s+/g, " "),
    names: () =>
      [...element.querySelectorAll(".session-row__title")].map((title) => title.textContent),
    dialog: () => document.querySelector<HTMLElement>(".projects-detail"),
    switchFor: (role: string) =>
      document.querySelector<HTMLInputElement>(
        `.projects-detail input[role="switch"][aria-label="${role}"]`,
      )!,
    async ready() {
      await waitForSolid(() => expect(model.listLoaded).toBe(true));
      flush();
    },
  };
}

async function openDetails(page: ReturnType<typeof createProjectsPage>, name: string) {
  page.row(name)!.querySelector<HTMLButtonElement>(".session-row__main")!.click();
  await waitForSolid(() => expect(page.dialog()).not.toBeNull());
}

async function expectErrorToast(
  page: ReturnType<typeof createProjectsPage>,
  message: string,
  description: string,
) {
  await waitForSolid(() =>
    expect(page.toastHost.toasts.map((toast) => toast.options)).toEqual([
      { severity: "error", message, description },
    ]),
  );
  expect(page.dialog()?.querySelector('.callout[role="alert"]') ?? null).toBeNull();
}

afterEach(() => {
  cleanupSolid();
  document.body.replaceChildren();
  vi.mocked(showConfirmChoiceDialog).mockReset();
  vi.mocked(showInputDialog).mockReset();
  vi.mocked(projectsForGateway).mockClear();
});

describe("ProjectsPage", () => {
  it("shows a reconnect message before the first project list is available offline", async () => {
    const page = createProjectsPage(null);
    await waitForSolid(() =>
      expect(page.element.querySelector(".sessions-empty")?.textContent).toBe(
        "Projects will load when the Gateway reconnects.",
      ),
    );
  });

  it("groups repositories before agent workspaces with their facts and the roles that can use them", async () => {
    const page = createProjectsPage(listRequest());
    await page.ready();
    await waitForSolid(() => expect(page.names()).toEqual(["docs", "site", "main"]));
    expect(
      [...page.element.querySelectorAll(".session-list__heading")].map(
        (heading) => heading.textContent,
      ),
    ).toEqual(["Repositories2", "Agent workspaces1"]);
    expect(page.rowText("site")).toBe("siteopenclaw/site/srv/siteadmin, contractor, operator");
    expect(page.rowText("docs")).toBe("docsCloned/srv/openclaw/projects/docsadmin, operator");
    expect(page.rowText("main")).toBe(
      "mainmain~/.openclaw/workspaceadmin, contractor, guest, operator",
    );
    const search = page.element.querySelector<HTMLInputElement>('input[type="search"]')!;
    for (const [query, expectedNames] of [
      ["openclaw/site", ["site"]],
      ["/srv/openclaw", ["docs"]],
      ["missing", []],
      [" ", ["docs", "site", "main"]],
    ] as const) {
      search.value = query;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await waitForSolid(() => expect(page.names()).toEqual(expectedNames));
    }
  });

  it("matches a final-sigma project name from either sigma query", async () => {
    const page = createProjectsPage(listRequest([{ ...SITE, displayName: "ΟΣ" }]));
    await page.ready();
    const search = page.element.querySelector<HTMLInputElement>('input[type="search"]')!;
    for (const query of ["σ", "Σ", "ς"]) {
      search.value = query;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await waitForSolid(() => expect(page.names()).toHaveLength(1));
    }
  });

  it("explains unrestricted access when named roles aren't configured", async () => {
    const page = createProjectsPage(listRequest([SITE]), { roles: null });
    await page.ready();
    await waitForSolid(() => expect(page.rowText("site")).toContain("Everyone with write access"));
  });

  it("shares a project with a role through the config editor and locks fixed roles", async () => {
    const page = createProjectsPage(listRequest());
    await page.ready();
    await openDetails(page, "docs");
    expect(page.switchFor("admin")).toMatchObject({ checked: true, disabled: true });
    expect(page.switchFor("operator")).toMatchObject({ checked: true, disabled: true });
    expect(page.switchFor("viewer")).toMatchObject({ checked: false, disabled: true });
    expect(page.dialog()!.textContent).toContain("This role can’t start sessions.");
    const contractor = page.switchFor("contractor");
    expect(contractor).toMatchObject({ checked: false, disabled: false });

    contractor.click();
    await waitForSolid(() => expect(page.patches).toHaveLength(1));
    expect(page.patches[0]).toMatchObject({
      raw: { gateway: { roles: { definitions: { contractor: { projects: ["site", "docs"] } } } } },
    });
    expect(page.patches[0]).not.toHaveProperty("replacePaths");
    await waitForSolid(() => expect(page.model.operation).toBeNull());
  });

  it("holds every role switch while one share saves, keeping focus available", async () => {
    const page = createProjectsPage(listRequest());
    await page.ready();
    await openDetails(page, "docs");
    const saving = createDeferred();
    page.holdPatches(saving.promise);
    const guest = page.switchFor("guest");
    expect(guest).toMatchObject({ checked: false, disabled: false });
    page.switchFor("contractor").click();
    await waitForSolid(() => expect(page.model.operation).toBe("access"));
    for (const role of ["contractor", "guest"]) {
      expect(page.switchFor(role).getAttribute("aria-disabled"), role).toBe("true");
    }
    guest.click();
    flush();
    expect(guest.checked).toBe(false);
    expect(page.runtimeConfig.patchFromSnapshot).toHaveBeenCalledOnce();
    saving.resolve();
    await waitForSolid(() => expect(page.model.operation).toBeNull());
    expect(page.switchFor("guest").getAttribute("aria-disabled")).toBeNull();
    expect(page.patches).toHaveLength(1);
  });

  it("restores the switch and presents the configuration conflict as one transient notice", async () => {
    const page = createProjectsPage(listRequest());
    await page.ready();
    await openDetails(page, "docs");
    page.runtimeConfig.patchFromSnapshot.mockImplementationOnce(async () => {
      page.runtimeConfig.state.configAutoSaveStatus = "conflict";
      page.runtimeConfig.state.lastError =
        "config changed since last load; re-run config.get and retry";
      return false;
    });
    page.switchFor("contractor").click();
    await expectErrorToast(
      page,
      "Couldn’t confirm project access for contractor.",
      "Reload this page to get the latest Gateway settings, then check the role’s access before trying again.",
    );
    expect(page.switchFor("contractor").checked).toBe(false);
    expect(page.switchFor("contractor").getAttribute("aria-disabled")).toBeNull();
    expect(page.runtimeConfig.patchFromSnapshot).toHaveBeenCalledOnce();
  });

  it("reports when the selected role is missing from the write snapshot", async () => {
    const roles: Partial<typeof ROLES> = { ...ROLES };
    const page = createProjectsPage(listRequest(), { roles });
    await page.ready();
    await openDetails(page, "docs");
    const saving = createDeferred();
    page.holdPatches(saving.promise);
    page.switchFor("contractor").click();
    await waitForSolid(() => expect(page.model.operation).toBe("access"));
    delete roles.contractor;
    saving.resolve();
    await expectErrorToast(
      page,
      "Couldn’t confirm project access for contractor.",
      "Couldn’t find contractor in the available role list. Check the role’s access in Settings before trying again.",
    );
    expect(page.patches).toHaveLength(0);
  });

  it("disables role switches when the Gateway configuration is read-only", async () => {
    const page = createProjectsPage(listRequest(), { readOnly: true });
    await page.ready();
    await openDetails(page, "site");
    expect(page.dialog()!.textContent).toContain("Gateway configuration is read-only.");
    expect(page.switchFor("contractor")).toMatchObject({ checked: true, disabled: true });
    page.switchFor("contractor").click();
    flush();
    expect(page.runtimeConfig.patchFromSnapshot).not.toHaveBeenCalled();
  });

  it("keeps registration and project changes admin-only for writers", async () => {
    const page = createProjectsPage(listRequest(), {
      scopes: ["operator.read", "operator.write"],
    });
    await page.ready();
    expect(page.element.textContent).toContain("only admins can register or change them");
    expect(page.button("Register project", page.element)).toBeUndefined();
    await openDetails(page, "site");
    expect(page.button("Rename", page.dialog()!)).toBeUndefined();
    expect(page.button("Remove", page.dialog()!)).toBeUndefined();
    expect(page.switchFor("contractor").disabled).toBe(true);
  });

  it("shows the submitted name before the write and its receipt before either list refresh", async () => {
    const write = createDeferred<ProjectRecord>();
    const refresh = createDeferred<{ projects: ProjectRecord[] }>();
    let lists = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "projects.rename") {
        return write.promise;
      }
      return ++lists === 1 ? { projects: [SITE, DOCS] } : refresh.promise;
    });
    vi.mocked(showInputDialog).mockResolvedValueOnce("Website");
    const page = createProjectsPage(request);
    await page.ready();
    await openDetails(page, "site");
    page.button("Rename", page.dialog()!)!.click();
    await waitForSolid(() =>
      expect(page.dialog()?.querySelector("h2")?.textContent).toBe("Website"),
    );
    expect(request).toHaveBeenCalledWith("projects.rename", { projectId: "site", name: "Website" });
    expect(page.rowText("Website")).toContain(SITE.repoRoot);
    const accepted = { ...SITE, displayName: "Website (confirmed)" };
    write.resolve(accepted);
    await waitForSolid(() => expect(lists).toBe(2));
    expect(vi.mocked(projectsForGateway).mock.results[0]?.value.refresh).toHaveBeenCalledWith(true);
    expect(page.rowText(accepted.displayName)).toContain(SITE.repoRoot);
    vi.mocked(showInputDialog).mockResolvedValueOnce(null);
    page.button("Rename", page.dialog()!)!.click();
    expect(showInputDialog).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultValue: accepted.displayName }),
    );
    refresh.reject(new Error("List unavailable"));
    await expectErrorToast(
      page,
      "Change saved, but the project list didn’t refresh.",
      "Reload this page to see the current project list.",
    );
    expect(page.rowText(accepted.displayName)).toContain(SITE.repoRoot);
  });

  it("rolls back a rejected rename without changing selection and keeps the attempted name for retry", async () => {
    const write = createDeferred<ProjectRecord>();
    const page = createProjectsPage(
      vi.fn(async (method: string) =>
        method === "projects.rename" ? write.promise : { projects: [SITE, DOCS] },
      ),
    );
    vi.mocked(showInputDialog).mockResolvedValueOnce("Website").mockResolvedValueOnce(null);
    await page.ready();
    await openDetails(page, SITE.displayName);
    page.button("Rename", page.dialog()!)!.click();
    await waitForSolid(() => expect(page.rowText("Website")).toBeDefined());
    page.dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    await openDetails(page, DOCS.displayName);
    const rejection = new GatewayRequestError({
      code: "INVALID_REQUEST",
      message: "unknown project id: site",
    });
    retainGatewayResponsePayload(rejection, undefined);
    write.reject(rejection);
    await waitForSolid(() => expect(page.rowText(SITE.displayName)).toBeDefined());
    expect(page.model.selectedId).toBe(DOCS.id);
    await expectErrorToast(
      page,
      "Couldn’t rename site.",
      "The Gateway couldn’t find this project. Reload this page to see the current list.",
    );
    page.dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    await openDetails(page, SITE.displayName);
    page.button("Rename", page.dialog()!)!.click();
    expect(showInputDialog).toHaveBeenLastCalledWith(
      expect.objectContaining({ defaultValue: SITE.displayName, draftValue: "Website" }),
    );
  });

  it("rereads the list after a change even while an older read is still pending", async () => {
    const held = createDeferred<{ projects: ProjectRecord[] }>();
    let renamed = false;
    let lists = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "projects.rename") {
        renamed = true;
        return { ...SITE, displayName: "Website" };
      }
      if (method !== "projects.list") {
        return {};
      }
      lists += 1;
      if (lists === 2) {
        return held.promise;
      }
      return { projects: [renamed ? { ...SITE, displayName: "Website" } : SITE, DOCS] };
    });
    vi.mocked(showInputDialog).mockResolvedValueOnce("Website");
    const page = createProjectsPage(request);
    await page.ready();
    void page.model.load();
    await waitForSolid(() => expect(lists).toBe(2));
    await openDetails(page, "site");
    page.button("Rename", page.dialog()!)!.click();
    await waitForSolid(() => expect(lists).toBe(3));
    await waitForSolid(() =>
      expect(page.model.records.map((project) => project.displayName)).toContain("Website"),
    );
    held.resolve({ projects: [SITE, DOCS] });
    await Promise.resolve();
    flush();
    expect(page.model.records.map((project) => project.displayName)).toContain("Website");
  });

  it("releases the page when a dialog fails to open", async () => {
    vi.mocked(showInputDialog).mockRejectedValue(new Error("Dialog unavailable"));
    const page = createProjectsPage(listRequest());
    await page.ready();
    await openDetails(page, "site");
    page.button("Rename", page.dialog()!)!.click();
    await expectErrorToast(
      page,
      "Couldn’t open the project dialog.",
      "Reload this page, then open the dialog again.",
    );
    expect(page.model.operation).toBeNull();
    expect(page.button("Rename", page.dialog()!)!.disabled).toBe(false);
  });

  it.each([SITE, DOCS])("closes only the removed project with $id open", async (selected) => {
    const removal = createDeferred();
    const refreshed = createDeferred<{ projects: ProjectRecord[] }>();
    let lists = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "projects.remove") {
        return removal.promise;
      }
      if (method === "projects.list" && ++lists === 2) {
        return refreshed.promise;
      }
      return { projects: [SITE, DOCS] };
    });
    vi.mocked(showConfirmDialog).mockResolvedValueOnce(true);
    const page = createProjectsPage(request);
    await page.ready();
    await openDetails(page, SITE.displayName);
    page.button("Remove", page.dialog()!)!.click();
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("projects.remove", { id: SITE.id }),
    );
    if (selected.id === DOCS.id) {
      page.dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
      await waitForSolid(() => expect(page.dialog()).toBeNull());
      await openDetails(page, DOCS.displayName);
      expect(page.dialog()?.textContent).toContain(DOCS.repoRoot);
    }

    removal.resolve();
    await waitForSolid(() => expect(lists).toBe(2));
    const title = () => page.dialog()?.querySelector("h2")?.textContent;
    const expectedTitle = selected.id === DOCS.id ? DOCS.displayName : undefined;
    expect(title()).toBe(expectedTitle);
    refreshed.resolve({ projects: [DOCS] });
    await waitForSolid(() => expect(page.rowText(SITE.displayName)).toBeUndefined());
    expect(title()).toBe(expectedTitle);
  });

  it("renames and removes a repository from its row menu; agent workspaces have none", async () => {
    const request = vi.fn(async (method: string) =>
      method === "projects.list" ? { projects: [SITE, WORKSPACE] } : {},
    );
    vi.mocked(showInputDialog).mockResolvedValueOnce(null);
    vi.mocked(showConfirmDialog).mockResolvedValueOnce(false);
    const page = createProjectsPage(request);
    await page.ready();
    await waitForSolid(() => expect(page.row("site")).toBeDefined());
    expect(page.row("main")!.querySelector('[aria-haspopup="menu"]')).toBeNull();
    const trigger = page.row("site")!.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    expect(trigger.getAttribute("aria-label")).toBe("Project actions: site");
    const choose = async (label: string) => {
      const item = () =>
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
          (entry) => entry.textContent?.trim() === label,
        );
      await vi.waitFor(() => {
        if (trigger.getAttribute("aria-expanded") !== "true") {
          trigger.click();
        }
        expect(item()).toBeTruthy();
      });
      item()!.click();
    };
    await choose("Rename");
    await waitForSolid(() =>
      expect(showInputDialog).toHaveBeenLastCalledWith(
        expect.objectContaining({ defaultValue: SITE.displayName }),
      ),
    );
    await waitForSolid(() => expect(page.model.operation).toBeNull());
    await choose("Remove");
    await waitForSolid(() =>
      expect(showConfirmDialog).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Remove site?" }),
      ),
    );
    expect(page.dialog()).toBeNull();
  });

  it("surfaces the Gateway refusal to delete a referenced clone", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "projects.remove") {
        const rejection = new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Project checkout is still referenced by session agent:main:main.",
        });
        retainGatewayResponsePayload(rejection, undefined);
        throw rejection;
      }
      return method === "projects.list" ? { projects: [SITE, DOCS] } : {};
    });
    vi.mocked(showConfirmChoiceDialog).mockResolvedValue("alternative");
    const page = createProjectsPage(request);
    await page.ready();
    await openDetails(page, "docs");
    page.button("Remove", page.dialog()!)!.click();
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("projects.remove", { id: "docs", deleteCheckout: true }),
    );
    await expectErrorToast(
      page,
      "Couldn’t delete the checkout for docs.",
      "A session, worktree, or agent workspace still uses this checkout. Choose Remove to keep it on disk, or remove the references before deleting it.",
    );
    expect(page.model.selectedId).toBe("docs");
  });

  it.each([
    ["rename", true, 1],
    ["rename", false, 2],
    ["remove", true, 1],
    ["remove", false, 2],
  ] as const)("finishes a %s whose answer was lost (saved=%s)", async (action, saved, writes) => {
    const changed = action === "rename" ? [{ ...SITE, displayName: "Website" }, DOCS] : [DOCS];
    let projects = [SITE, DOCS];
    let sent = 0;
    const request = vi.fn(async (method: string) => {
      if (method !== `projects.${action}`) {
        return { projects };
      }
      if (++sent === 1) {
        projects = saved ? changed : projects;
        throw new Error("The answer was lost.");
      }
      projects = changed;
      return { ...SITE, displayName: "Website" };
    });
    vi.mocked(showInputDialog).mockResolvedValueOnce("Website");
    vi.mocked(showConfirmDialog).mockResolvedValueOnce(true);
    const page = createProjectsPage(request);
    await page.ready();
    await openDetails(page, SITE.displayName);
    page.button(action === "rename" ? "Rename" : "Remove", page.dialog()!)!.click();
    await waitForSolid(() => expect(page.rowText(SITE.displayName)).toBeUndefined());
    await waitForSolid(() => expect(page.model.operation).toBeNull());
    expect(sent).toBe(writes);
    expect(page.toastHost.toasts).toEqual([]);
  });

  it("reports a failed checkout deletion even when the project left the list", async () => {
    let projects = [SITE, DOCS];
    const request = vi.fn(async (method: string) => {
      if (method === "projects.remove") {
        projects = [SITE];
        const failure = new GatewayRequestError({ code: "UNAVAILABLE", message: "Disk error." });
        retainGatewayResponsePayload(failure, undefined);
        throw failure;
      }
      return { projects };
    });
    vi.mocked(showConfirmChoiceDialog).mockResolvedValue("alternative");
    const page = createProjectsPage(request);
    await page.ready();
    await openDetails(page, DOCS.displayName);
    page.button("Remove", page.dialog()!)!.click();
    await expectErrorToast(page, "Couldn’t delete the checkout for docs.", "Disk error.");
  });

  it("names the folder to check when only the project's removal is certain", async () => {
    let projects = [SITE, DOCS];
    const request = vi.fn(async (method: string) => {
      if (method === "projects.remove") {
        projects = [SITE];
        throw new Error("The answer was lost.");
      }
      return { projects };
    });
    vi.mocked(showConfirmChoiceDialog).mockResolvedValue("alternative");
    const page = createProjectsPage(request);
    await page.ready();
    await openDetails(page, DOCS.displayName);
    page.button("Remove", page.dialog()!)!.click();
    await expectErrorToast(
      page,
      "docs was removed, but its folder may still be there.",
      "Check /srv/openclaw/projects/docs on the Gateway.",
    );
    expect(request.mock.calls.filter(([method]) => method === "projects.remove")).toHaveLength(1);
  });

  it("never removes another project that took the same ID meanwhile", async () => {
    let projects: ProjectRecord[] = [SITE, DOCS];
    const request = vi.fn(async (method: string) => {
      if (method === "projects.remove") {
        projects = [SITE, { ...DOCS, repoRoot: "/srv/other/docs" }];
        throw new Error("The answer was lost.");
      }
      return { projects };
    });
    vi.mocked(showConfirmChoiceDialog).mockResolvedValue("confirm");
    const page = createProjectsPage(request);
    await page.ready();
    await openDetails(page, DOCS.displayName);
    page.button("Remove", page.dialog()!)!.click();
    await waitForSolid(() =>
      expect(
        request.mock.calls.filter(([method]) => method === "projects.list").length,
      ).toBeGreaterThan(1),
    );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(request.mock.calls.filter(([method]) => method === "projects.remove")).toHaveLength(1);
  });

  it("checks but never repeats deleting a checkout whose answer was lost", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "projects.remove") {
        throw new Error("The answer was lost.");
      }
      return { projects: [SITE, DOCS] };
    });
    vi.mocked(showConfirmChoiceDialog).mockResolvedValue("alternative");
    const page = createProjectsPage(request);
    await page.ready();
    await openDetails(page, DOCS.displayName);
    page.button("Remove", page.dialog()!)!.click();
    await expectErrorToast(page, "Couldn’t delete the checkout for docs.", "The answer was lost.");
    expect(request.mock.calls.filter(([method]) => method === "projects.remove")).toHaveLength(1);
  });
});
