import type { SkillsWorkshopListResult, SkillWorkshopChange } from "@openclaw/gateway-protocol";
import { getByRole, queryByRole } from "@solidjs/testing-library";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import type { ApplicationContext } from "../../app/context.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createContext, createRuntimeConfigStub } from "./skill-workshop-page.test-support.ts";
import { SkillWorkshopPage } from "./skill-workshop-page.tsx";

const SKILL = "actual-budget-operations";
const VERSION = "20260929T010000000Z-patch";
const mutationAccess = { methods: ["skills.workshop.archive", "skills.workshop.restore"] };
const skillRead = { content: "Synthetic procedure", files: ["SKILL.md"] };
const skillTarget = { agentId: "research", name: SKILL };
const change: SkillWorkshopChange = {
  id: "change-1",
  agentId: "research",
  skillName: SKILL,
  action: "patch",
  actor: "review",
  summary: "tightened reconciliation step",
  versionId: VERSION,
  createdAtMs: Date.now() - 60_000,
};
const skill: SkillsWorkshopListResult["skills"][number] = {
  name: SKILL,
  description: "Use when reconciling Actual Budget accounts",
  updatedAtMs: change.createdAtMs,
  sizeBytes: 900,
  files: ["SKILL.md"],
  useCount: 3,
};
function archived(name = SKILL, id = VERSION, live = true) {
  return { name, live, versions: [{ id, action: change.action, createdAtMs: change.createdAtMs }] };
}
const list: SkillsWorkshopListResult = {
  agentId: "research",
  mode: "auto",
  root: "/agents/research/workshop-skills",
  skills: [skill],
  archived: [archived()],
};
type RequestParams = { agentId: string; name?: string; versionId?: string; filePath?: string };
type Replies = Record<string, object | ((params: RequestParams) => unknown)>;
function gateway(overrides: Replies = {}, changes: SkillWorkshopChange[] = [change]) {
  const entries: Replies = {
    list,
    changes: { changes },
    restore: { change: { ...change, action: "restore" } },
    archive: { change: { ...change, action: "archive" } },
    ...overrides,
  };
  const replies: Replies = {};
  for (const [key, value] of Object.entries(entries)) {
    replies[key === "config.get" ? key : `skills.workshop.${key}`] = value;
  }
  return vi.fn((method: string, params: RequestParams) => {
    const reply = replies[method];
    return reply
      ? Promise.resolve(typeof reply === "function" ? reply(params) : reply)
      : Promise.reject(new Error(`unexpected ${method}`));
  });
}
async function mount(
  input: ApplicationContext | ReturnType<typeof gateway>,
  options?: Parameters<typeof createContext>[1],
) {
  const context = typeof input === "function" ? createContext(input, options) : input;
  const mounted = mountSolid(() => <SkillWorkshopPage />, {
    wrapper: createSolidApplicationContextProvider(context).wrapper,
  });
  return waitForSolid(() => mounted.container);
}
const text = (page: HTMLElement, selector: string) => page.querySelector(selector)?.textContent;
const loading = (page: HTMLElement) => page.querySelector(".settings-loading-skeleton");
const waitText = (page: HTMLElement, value: string) =>
  waitForSolid(() => expect(page.textContent).toContain(value));
const button = (page: HTMLElement, name: string, pressed?: boolean) =>
  queryByRole<HTMLButtonElement>(page, "button", { name, pressed });
const title = (page: HTMLElement) => text(page, ".sw-detail h1");
const summary = (page: HTMLElement) => text(page, ".plugin-catalog-detail__summary");
/** Learned skills lists every skill; a row opens that skill's page. */
async function openSkill(page: HTMLElement, name: string) {
  const view = await waitForSolid(() => {
    const match = queryByRole<HTMLButtonElement>(page, "button", { name: /^Learned skills/ });
    expect(match).not.toBeNull();
    return match!;
  });
  view.click();
  const row = await waitForSolid(() => {
    const match = Array.from(
      page.querySelectorAll<HTMLButtonElement>(".sw-grid .sw-row__main"),
    ).find((entry) => entry.querySelector(".sw-row__name")?.textContent === name);
    expect(match).toBeDefined();
    return match!;
  });
  row.click();
}
/** Learning mode and the learning session sit behind the header gear. */
const openLearning = (page: HTMLElement) => click(page, "Skill Workshop learning mode");
async function click(page: HTMLElement, label: string | RegExp) {
  const control = await waitForSolid(() =>
    getByRole<HTMLButtonElement>(page, "button", { name: label }),
  );
  control.click();
  return control;
}

type Reply = SkillsWorkshopListResult | typeof skillRead | { change: SkillWorkshopChange };
it.each(["list", "file", "mutation"])("ignores a retired %s failure", async (kind) => {
  const previous = createDeferredCore<Reply>();
  const selected = createDeferredCore<Reply>();
  const request = gateway({
    list:
      kind === "file"
        ? { ...list, skills: [skill, { ...skill, name: "release-notes" }] }
        : kind === "list"
          ? ({ agentId }) => (agentId === "research" ? previous.promise : selected.promise)
          : list,
    read: ({ name }) =>
      kind !== "file" ? skillRead : name === SKILL ? previous.promise : selected.promise,
    archive: previous.promise,
    restore: selected.promise,
    changes: { changes: kind === "mutation" ? [change] : [] },
  });
  const context = createContext(request, kind === "mutation" ? mutationAccess : undefined);
  const page = await mount(context);
  if (kind === "mutation") {
    await openSkill(page, SKILL);
    await click(page, "Archive");
    flush();
  }
  if (kind === "file") {
    await openSkill(page, "release-notes");
    selected.resolve({ ...skillRead, content: "Release notes procedure" });
    await waitText(page, "Release notes procedure");
  } else {
    context.agentSelection.set("scout");
    flush();
  }
  const restoreButton = kind === "mutation" ? await click(page, "Undo") : null;
  if (kind === "mutation") {
    flush();
    expect(restoreButton?.disabled).toBe(true);
  }
  previous.reject(new Error("Retired read failed"));
  await previous.promise.catch(() => undefined);
  flush();
  expect(page.textContent).not.toContain("Retired read failed");
  if (kind === "list") {
    expect(loading(page)).not.toBeNull();
    selected.resolve({ ...list, agentId: "scout", skills: [], archived: [] });
    await waitForSolid(() => expect(loading(page)).toBeNull());
  } else if (kind === "file") {
    expect(title(page)).toBe("release-notes");
  } else {
    expect(restoreButton?.disabled).toBe(true);
    selected.resolve({ change });
    await waitForSolid(() => expect(button(page, "Undo")?.disabled).toBe(false));
    expect(request).toHaveBeenCalledWith("skills.workshop.restore", {
      ...skillTarget,
      agentId: "scout",
      versionId: VERSION,
    });
  }
});

it.each(["config", "library"])("retries %s only on request", async (source) => {
  const config = source === "config";
  const firstRead = createDeferredCore<unknown>();
  const retry = createDeferredCore<unknown>();
  const read = vi.fn().mockReturnValueOnce(firstRead.promise).mockReturnValue(retry.promise);
  const context = createContext(
    gateway({ [config ? "config.get" : "list"]: read, read: skillRead }),
    config ? { methods: ["config.patch"] } : undefined,
  );
  if (config) {
    const runtimeConfig = createRuntimeConfigCapability(context.gateway);
    onTestFinished(() => runtimeConfig.dispose());
    Object.assign(context, { runtimeConfig });
  }
  const page = await mount(context);
  await waitForSolid(() => expect(read).toHaveBeenCalledOnce());
  firstRead.reject(new Error("Read unavailable"));
  await waitText(page, "Read unavailable");
  expect(read).toHaveBeenCalledOnce();
  await click(page, "Retry");
  if (!config) {
    await waitForSolid(() => expect(loading(page)).not.toBeNull());
    expect(page.textContent).not.toContain("Read unavailable");
  }
  retry.resolve(config ? { config: {}, hash: "recovered", valid: true, issues: [] } : list);
  if (config) {
    await openLearning(page);
    await waitForSolid(() => expect(button(page, "Auto", true)).not.toBeNull());
  } else {
    await waitText(page, change.summary);
  }
  expect(page.textContent).not.toContain("Read unavailable");
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([
  { reason: "retained version", versionId: VERSION, scopes: ["operator.admin"], action: "patch" },
  { reason: "pruned version", versionId: "pruned", scopes: ["operator.admin"], action: "patch" },
  { reason: "no admin scope", versionId: VERSION, scopes: ["operator.read"], action: "patch" },
  { reason: "undo restore", versionId: undefined, scopes: ["operator.admin"], action: "restore" },
] as const)("gates undo: $reason", async ({ versionId, scopes, action }) => {
  const request = gateway({ read: skillRead }, [{ ...change, versionId, action }]);
  const page = await mount(request, { ...mutationAccess, scopes: [...scopes] });
  // Workshop History is read-only; the row opens the skill's own History.
  await waitText(page, change.summary);
  expect(button(page, "History", true)).not.toBeNull();
  expect(button(page, "Undo")).toBeNull();
  await click(page, new RegExp(SKILL));
  const timeline = await waitForSolid(() => {
    const result = page.querySelector<HTMLElement>(".sw-timeline");
    expect(result).not.toBeNull();
    return result!;
  });
  if (action === "restore") {
    await click(timeline, "Undo");
    await waitForSolid(() =>
      expect(request).toHaveBeenCalledWith("skills.workshop.archive", {
        ...skillTarget,
        undoRestoreChangeId: change.id,
      }),
    );
  } else if (versionId === VERSION && scopes.some((scope) => scope === "operator.admin")) {
    expect(button(timeline, "Undo")?.disabled).toBe(false);
  } else {
    expect(button(timeline, "Undo")).toBeNull();
  }
  getByRole<HTMLAnchorElement>(page, "link", { name: "Skill workshop" }).click();
  await click(page, /^Learned skills/);
  await waitForSolid(() => expect(page.querySelector(".sw-grid .sw-row")).not.toBeNull());
  expect(button(page, "Undo")).toBeNull();
});

it.each([
  {
    opens: "Drafts 1",
    drafts: [{ id: "d-1", skillName: SKILL, createdAtMs: 1 }],
    changes: [change],
  },
  { opens: "History", drafts: [], changes: [change] },
  { opens: "Learned skills 1", drafts: [], changes: [] },
])("opens on $opens: the view that needs the person", async ({ opens, drafts, changes }) => {
  const page = await mount(gateway({ list: { ...list, drafts }, read: skillRead }, changes));
  await waitForSolid(() => expect(button(page, opens, true)).not.toBeNull());
});

it("clears a loaded-skill search when the selected agent changes", async () => {
  const request = gateway(
    {
      list: {
        ...list,
        skills: [skill, { ...skill, name: "release-notes", description: "Group entries" }],
      },
      read: skillRead,
    },
    [],
  );
  const context = createContext(request);
  const page = await mount(context);
  const search = await waitForSolid(() => {
    const input = page.querySelector<HTMLInputElement>('input[type="search"]');
    expect(input).not.toBeNull();
    return input!;
  });
  const rows = () =>
    Array.from(page.querySelectorAll(".sw-grid .sw-row__name"), (name) => name.textContent);
  const type = (value: string) => {
    search.value = value;
    search.dispatchEvent(new Event("input", { bubbles: true }));
  };
  type("nothing-like-this");
  await waitText(page, "No skills match your search.");
  context.agentSelection.set("scout");
  await waitForSolid(() => expect(rows().toSorted()).toEqual([SKILL, "release-notes"].toSorted()));
  expect(page.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe("");
});

describe("without the skill-workshop plugin", () => {
  const pluginMethods = ["plugins.list", "plugins.setEnabled"];
  function pluginGateway(
    initial: { enabled: boolean } | null,
    setEnabled: () => Promise<unknown> = () => createDeferredCore<unknown>().promise,
  ) {
    let entry = initial;
    return vi.fn(async (method: string, params?: unknown) => {
      if (method === "plugins.list") {
        return {
          plugins: entry ? [{ id: "skill-workshop", name: "Skill Workshop", ...entry }] : [],
          diagnostics: [],
          mutationAllowed: true,
        };
      }
      if (method === "plugins.setEnabled") {
        expect(params).toEqual({ pluginId: "skill-workshop", enabled: true });
        const result = await setEnabled();
        entry = { enabled: true };
        return result;
      }
      throw new Error(`unexpected ${method}`);
    });
  }
  const workshopCalls = (request: ReturnType<typeof vi.fn>) =>
    request.mock.calls.filter(([method]) => String(method).startsWith("skills.workshop."));

  it("offers to turn the plugin on, then sends one enable request", async () => {
    const request = pluginGateway({ enabled: false });
    const page = await mount(request, { withoutPlugin: true, methods: pluginMethods });

    await waitText(page, "Skill Workshop is off");
    const enable = await waitForSolid(() =>
      getByRole<HTMLButtonElement>(page, "button", { name: "Turn on Skill Workshop" }),
    );
    enable.focus();
    enable.click();
    // Busy, but still focusable so keyboard users keep their place.
    await waitForSolid(() => expect(enable.getAttribute("aria-disabled")).toBe("true"));
    expect(enable.disabled).toBe(false);
    expect(document.activeElement).toBe(enable);
    expect(enable.textContent).toBe("Turning on…");
    enable.click();
    flush();
    expect(request.mock.calls.filter(([method]) => method === "plugins.setEnabled")).toHaveLength(
      1,
    );
    expect(workshopCalls(request)).toEqual([]);
  });

  it("keeps the button and summarizes an enable failure with collapsed details", async () => {
    const request = pluginGateway({ enabled: false }, () =>
      Promise.reject(new Error('plugin "skill-workshop" could not be enabled (plugins disabled)')),
    );
    const page = await mount(request, { withoutPlugin: true, methods: pluginMethods });

    const enable = await click(page, "Turn on Skill Workshop");
    await waitText(page, "Couldn’t turn on Skill Workshop. Try again.");
    expect(enable.getAttribute("aria-disabled")).toBeNull();
    const details = page.querySelector("details");
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("could not be enabled (plugins disabled)");
  });

  it("offers a reload when the Gateway turned it on but never published it here", async () => {
    const timers: Array<{ run: () => void; delay?: number }> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay?: number) => {
      if (delay === 15_000) {
        timers.push({ run, delay });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(run, delay);
    }) as typeof setTimeout);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const request = pluginGateway({ enabled: false }, () => Promise.resolve({ ok: true }));
    const page = await mount(request, { withoutPlugin: true, methods: pluginMethods });

    await click(page, "Turn on Skill Workshop");
    await waitForSolid(() => expect(timers).toHaveLength(1));
    expect(text(page, ".sw-plugin-off button")).toBe("Turning on…");
    timers.shift()?.run();
    await waitText(page, "Skill Workshop is on. Reload to open it.");
    expect(button(page, "Reload")).not.toBeNull();
    expect(button(page, "Turn on Skill Workshop")).toBeNull();
  });

  it("summarizes a failed plugin check and retries it", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("catalog offline"))
      .mockResolvedValue({ plugins: [], diagnostics: [], mutationAllowed: true });
    const page = await mount(request, { withoutPlugin: true, methods: pluginMethods });

    await waitText(page, "Couldn’t check whether Skill Workshop is on.");
    expect(page.querySelector("details")?.textContent).toContain("catalog offline");
    await click(page, "Retry");
    await waitText(page, "Skill Workshop is not part of this OpenClaw install.");
  });

  it("tells operators without admin access who can turn it on", async () => {
    const request = pluginGateway({ enabled: false });
    const page = await mount(request, {
      withoutPlugin: true,
      methods: pluginMethods,
      scopes: ["operator.read"],
    });

    await waitText(page, "An admin can turn it on from Plugins.");
    expect(button(page, "Turn on Skill Workshop")).toBeNull();
    // Non-admins are not told to turn it on themselves.
    expect(page.textContent).not.toContain("Turn it on to let");
  });

  it("does not offer the button when plugins are turned off on the Gateway", async () => {
    const request = pluginGateway({ enabled: false });
    const runtimeConfig = createRuntimeConfigStub({
      sourceConfig: { plugins: { enabled: false } },
    });
    const page = await mount(request, {
      withoutPlugin: true,
      methods: pluginMethods,
      runtimeConfig,
    });

    await waitText(page, "Plugins are turned off on this Gateway.");
    expect(button(page, "Turn on Skill Workshop")).toBeNull();
    expect(runtimeConfig.ensureLoaded).toHaveBeenCalled();
    expect(request.mock.calls.some(([method]) => method === "plugins.setEnabled")).toBe(false);
  });

  it.each([
    [null, "Skill Workshop is not part of this OpenClaw install."],
    [{ enabled: true }, "Skill Workshop is turned on but did not load."],
  ])("explains a plugin that cannot be turned on (%j)", async (entry, expected) => {
    const request = pluginGateway(entry);
    const page = await mount(request, { withoutPlugin: true, methods: pluginMethods });

    await waitText(page, expected);
    expect(button(page, "Turn on Skill Workshop")).toBeNull();
    expect(workshopCalls(request)).toEqual([]);
  });
});

it.each(["Archive", "Restore"] as const)(
  "shows the %s move before the reply and rolls it back on refusal",
  async (label) => {
    const archive = label === "Archive";
    const write = createDeferredCore<object>();
    const request = gateway(
      {
        list: {
          ...list,
          skills: archive ? [skill] : [],
          archived: archive ? [] : [archived(SKILL, VERSION, false)],
        },
        read: skillRead,
        [archive ? "archive" : "restore"]: write.promise,
      },
      [],
    );
    const context = createContext(request, { ...mutationAccess, search: `?skill=${SKILL}` });
    const page = await mount(context);
    const control = await click(page, label);
    await waitForSolid(() => expect(control.getAttribute("aria-busy")).toBe("true"));
    control.click();
    expect(
      request.mock.calls.filter(([method]) => method === "skills.workshop." + label.toLowerCase()),
    ).toHaveLength(1);
    expect(title(page)).toBe(SKILL);
    getByRole(page, "link", { name: /skill workshop/i }).click();
    await click(page, /^Learned skills/);
    const destination = archive ? "Archived 1" : "Active 1";
    await waitForSolid(() => expect(button(page, destination, true)).not.toBeNull());
    expect(text(page, ".sw-grid")).toContain(archive ? "Archiving…" : "Restoring…");
    write.reject(new Error("Could not save the skill"));
    await waitText(page, "Could not save the skill");
    expect(button(page, archive ? "Active 1" : "Archived 1", true)).not.toBeNull();
    expect(text(page, ".sw-grid")).toContain(SKILL);
    await click(page, new RegExp(SKILL));
    await waitForSolid(() => expect(button(page, label)?.disabled).toBe(false));
  },
);

it("keeps newer Workshop navigation and ignores a pre-archive Retry after settlement", async () => {
  const other = { ...skill, name: "release-notes" };
  const original = { ...list, skills: [skill, other], archived: [] };
  const saved = { ...list, skills: [other], archived: [archived(SKILL, VERSION, false)] };
  const retry = createDeferredCore<SkillsWorkshopListResult>();
  const move = createDeferredCore<object>();
  const readList = vi
    .fn()
    .mockResolvedValueOnce(original)
    .mockReturnValueOnce(retry.promise)
    .mockResolvedValue(saved);
  const request = gateway({ list: readList, read: skillRead, archive: move.promise }, []);
  const runtimeConfig = createRuntimeConfigStub();
  runtimeConfig.state.lastError = "Configuration unavailable";
  const context = createContext(request, {
    ...mutationAccess,
    search: `?skill=${SKILL}`,
    runtimeConfig,
  });
  const page = await mount(context);
  await click(page, "Retry");
  await click(page, "Archive");
  getByRole(page, "link", { name: /skill workshop/i }).click();
  expect(context.router.getState().location.search).toBe("");
  await click(page, "Active 1");
  await click(page, /release-notes/);
  move.resolve({ change });
  await waitForSolid(() => expect(button(page, "Archive")?.disabled).toBe(false));
  expect(title(page)).toBe(other.name);
  retry.resolve(original);
  await retry.promise;
  getByRole(page, "link", { name: /skill workshop/i }).click();
  await waitForSolid(() => expect(button(page, "Active 1", true)).not.toBeNull());
  expect(text(page, ".sw-grid")).not.toContain(SKILL);
  await click(page, "Archived 1");
  await click(page, new RegExp(SKILL));
  await waitForSolid(() => expect(button(page, "Restore")?.disabled).toBe(false));
  expect(request).toHaveBeenCalledWith("skills.workshop.read", {
    ...skillTarget,
    filePath: "SKILL.md",
    versionId: VERSION,
  });
});

it.each(["succeeds", "fails"] as const)(
  "archives another skill while the first archive is held and then %s",
  async (outcome) => {
    const other = { ...skill, name: "release-notes", useCount: 2 };
    const third = { ...skill, name: "review-changes", useCount: 1 };
    let inventory: SkillsWorkshopListResult = {
      ...list,
      skills: [skill, other, third],
      archived: [],
    };
    const firstWrite = createDeferredCore<object>();
    const request = gateway(
      {
        list: () => inventory,
        read: ({ name }) => ({ ...skillRead, content: `Instructions for ${name}` }),
        archive: ({ name }) => {
          if (name === SKILL) {
            return firstWrite.promise;
          }
          inventory = {
            ...inventory,
            skills: inventory.skills.filter((entry) => entry.name !== name),
            archived: [archived(other.name, "other-version", false)],
          };
          return { change };
        },
      },
      [],
    );
    const page = await mount(request, mutationAccess);
    await openSkill(page, SKILL);
    const busy = await click(page, "Archive");
    await waitForSolid(() => expect(busy.getAttribute("aria-busy")).toBe("true"));
    busy.click();
    const back = () => getByRole(page, "link", { name: /skill workshop/i }).click();
    back();
    await click(page, "Active 2");
    await openSkill(page, other.name);
    await waitText(page, `Instructions for ${other.name}`);
    expect(button(page, "Archive")?.disabled).toBe(false);
    await click(page, "Archive");
    await waitForSolid(() => expect(button(page, "Restore")?.disabled).toBe(false));
    expect(title(page)).toBe(other.name);
    expect(
      request.mock.calls
        .filter(([method]) => method === "skills.workshop.archive")
        .map(([, params]) => params.name),
    ).toEqual([SKILL, other.name]);

    // The completed second write stays inspectable and navigation stays usable.
    await click(page, "History 1");
    back();
    await click(page, "Active 1");
    await openSkill(page, third.name);
    await click(page, "Instructions");
    await waitText(page, `Instructions for ${third.name}`);
    if (outcome === "succeeds") {
      inventory = {
        ...inventory,
        skills: [third],
        archived: [archived(SKILL, VERSION, false), archived(other.name, "other-version", false)],
      };
      firstWrite.resolve({ change });
    } else {
      firstWrite.reject(new Error("First archive failed"));
      await waitText(page, "First archive failed");
    }
    await waitForSolid(() => expect(button(page, "Archive")?.disabled).toBe(false));
    expect(title(page)).toBe(third.name);
    back();
    await waitForSolid(() =>
      expect(button(page, outcome === "succeeds" ? "Active 1" : "Active 2", true)).not.toBeNull(),
    );
    expect([...page.querySelectorAll(".sw-row__name")].map((entry) => entry.textContent)).toEqual(
      outcome === "succeeds" ? [third.name] : [SKILL, third.name],
    );
    await click(page, outcome === "succeeds" ? "Archived 2" : "Archived 1");
    await openSkill(page, other.name);
    await waitForSolid(() => expect(button(page, "Restore")?.disabled).toBe(false));
    expect(request).toHaveBeenCalledWith("skills.workshop.read", {
      agentId: "research",
      name: other.name,
      filePath: "SKILL.md",
      versionId: "other-version",
    });
  },
);

it("keeps both accepted archives when their inventory replies arrive out of order", async () => {
  const other = { ...skill, name: "release-notes" };
  const third = { ...skill, name: "review-changes" };
  const original = { ...list, skills: [skill, other, third], archived: [] };
  const stale = {
    ...list,
    skills: [skill, third],
    archived: [archived(other.name, "other-version", false)],
  };
  const saved = {
    ...stale,
    skills: [third],
    archived: [archived(SKILL, VERSION, false), ...stale.archived],
  };
  const firstWrite = createDeferredCore<object>();
  const olderRead = createDeferredCore<SkillsWorkshopListResult>();
  const readList = vi
    .fn()
    .mockResolvedValueOnce(original)
    .mockReturnValueOnce(olderRead.promise)
    .mockResolvedValue(saved);
  const request = gateway(
    {
      list: readList,
      read: skillRead,
      archive: ({ name }) => (name === SKILL ? firstWrite.promise : { change }),
    },
    [],
  );
  const page = await mount(request, mutationAccess);
  const back = () => getByRole(page, "link", { name: /skill workshop/i }).click();
  await openSkill(page, SKILL);
  await click(page, "Archive");
  back();
  await click(page, "Active 2");
  await openSkill(page, other.name);
  await click(page, "Archive");
  await waitForSolid(() => expect(readList).toHaveBeenCalledTimes(2));
  firstWrite.resolve({ change });
  await waitForSolid(() => expect(readList).toHaveBeenCalledTimes(3));
  olderRead.resolve(stale);
  await waitForSolid(() => expect(button(page, "Restore")?.disabled).toBe(false));
  expect(title(page)).toBe(other.name);
  back();
  await waitForSolid(() => expect(button(page, "Archived 2", true)).not.toBeNull());
  await click(page, "Active 1");
  expect(text(page, ".sw-grid")).toContain(third.name);
  expect(text(page, ".sw-grid")).not.toContain(SKILL);
  await click(page, "Archived 2");
  await openSkill(page, SKILL);
  await waitForSolid(() => expect(button(page, "Restore")?.disabled).toBe(false));
});

it("does not offer Archive again when the write succeeds but the inventory read fails", async () => {
  const inventory = vi
    .fn()
    .mockResolvedValueOnce(list)
    .mockRejectedValueOnce(new Error("Inventory unavailable"))
    .mockResolvedValue({ ...list, skills: [], archived: [archived(SKILL, VERSION, false)] });
  const request = gateway({ list: inventory, read: skillRead }, []);
  const context = createContext(request, { ...mutationAccess, search: `?skill=${SKILL}` });
  const page = await mount(context);
  await click(page, "Archive");
  await waitText(page, "Inventory unavailable");
  expect(button(page, "Archive")).toBeNull();
  expect(context.router.getState().location.search).toBe(`?skill=${SKILL}`);
  await click(page, "Retry");
  await waitForSolid(() => expect(button(page, "Restore")?.disabled).toBe(false));
  expect(title(page)).toBe(SKILL);
});

it("opens an archived skill from a chat link", async () => {
  const versionId = "20260930T010000000Z-archive";
  const request = gateway({
    list: { ...list, archived: [...list.archived, archived("release-notes", versionId, false)] },
    read: ({ agentId, name, filePath, versionId: id }) => ({
      ...skillRead,
      content: `---\ndescription: >\n  Archived release\n  notes\n---\n${agentId}:${name}/${filePath}@${id}`,
    }),
    changes: { changes: [] },
  });
  const page = await mount(request, { search: "?skill=release-notes" });
  await waitText(page, `research:release-notes/SKILL.md@${versionId}`);
  expect(summary(page)).toBe("Archived release notes");
  await waitForSolid(() => expect(page.querySelector(".sw-sort")).toBeNull());
});

it.each([
  ["padded opening delimiter", "--- \n"],
  ["leading BOM", "\uFEFF---\n"],
  ["key starting with dashes", "---\nname: orchard\n---style: ripe\n"],
])("shows only the Instructions body for a %s", async (_label, opening) => {
  const content = `${opening}description: Saved summary\n---\n    example line\n\n# Procedure`;
  const page = await mount(gateway({ read: { ...skillRead, content } }), {
    search: `?skill=${SKILL}`,
  });
  await waitText(page, "Procedure");
  const body = page.querySelector(".sw-detail__body .sw-markdown");
  expect(body?.querySelector("pre code")?.textContent).toBe("example line\n");
  expect(body?.querySelector("h1")?.textContent).toBe("Procedure");
  expect(body?.textContent).not.toContain("Saved summary");
});

it("compares saved metadata against today's", async () => {
  const read = ({ versionId }: RequestParams) => ({
    ...skillRead,
    content: `---\ndescription: ${versionId ? "Before" : skill.description}\n---\n`,
  });
  const page = await mount(gateway({ read }));
  await openSkill(page, SKILL);
  await click(page, "Compare");
  await waitForSolid(() => expect(summary(page)).toBe("Before"));
  const diffText = (kind: "remove" | "add") =>
    Array.from(
      page.querySelectorAll(`.sw-diff__line--${kind} .sw-diff__text`),
      (line) => line.textContent,
    );
  expect(diffText("remove")).toContain("description: Before");
  expect(diffText("add")).toContain(`description: ${skill.description}`);
});

it.each([
  { accepted: true, label: "Propose", mode: "propose" },
  { accepted: false, label: "Off", mode: "off" },
])("sets learning mode $mode (accepted: $accepted)", async ({ accepted, label, mode }) => {
  const patch = createDeferredCore<boolean>();
  const runtimeConfig = createRuntimeConfigStub({
    sourceConfig: {
      plugins: { entries: { "skill-workshop": { config: { autonomous: { mode: "auto" } } } } },
    },
    patch: vi.fn(() => patch.promise),
  });
  runtimeConfig.state.lastError = "Mode update refused";
  const page = await mount(gateway({ read: skillRead }), {
    methods: ["config.patch"],
    runtimeConfig,
  });
  await openLearning(page);
  button(page, label)!.click();
  await waitForSolid(() =>
    expect(button(page, label, true)?.getAttribute("aria-disabled")).toBe("true"),
  );
  expect(runtimeConfig.patch.mock.lastCall?.[0].raw).toEqual({
    plugins: { entries: { "skill-workshop": { config: { autonomous: { mode } } } } },
  });
  patch.resolve(accepted);
  if (accepted) {
    await waitForSolid(() => expect(runtimeConfig.refresh).toHaveBeenCalled());
  } else {
    await waitForSolid(() => {
      expect(button(page, "Auto", true)?.getAttribute("aria-disabled")).toBeNull();
      expect(page.textContent).toContain("Mode update refused");
    });
  }
});

const draftAccess = {
  methods: [
    ...mutationAccess.methods,
    "skills.workshop.applyDraft",
    "skills.workshop.discardDraft",
  ],
};
const draftFor = (skillName: string) => ({
  id: `${skillName}-1a2b3c4d`,
  skillName,
  summary: "match transfers before categorizing",
  createdAtMs: 1,
});

it("reviews a draft as a diff against the live skill, applies it, and follows the skill", async () => {
  const draft = draftFor(SKILL);
  let drafts = [draft];
  const request = gateway({
    list: () => ({ ...list, drafts }),
    read: (params: RequestParams & { draftId?: string }) =>
      params.draftId
        ? { ...skillRead, content: "Synthetic procedure\nMatch transfers first." }
        : skillRead,
    applyDraft: () => {
      drafts = [];
      return { changes: [] };
    },
  });
  const context = createContext(request, draftAccess);
  const page = await mount(context);
  await click(page, "Drafts 1");
  // The selected draft opens its diff in place on the list.
  await waitForSolid(() => {
    expect(text(page, ".sw-list__rows .sw-tag")).toBe("Update");
    expect(text(page, ".sw-diff__key--remove")).toBe("Live skill");
    expect(text(page, ".sw-diff__line--add")).toContain("Match transfers first.");
  });
  await click(page, "Open draft");
  await waitForSolid(() => expect(summary(page)).toBe(draft.summary));
  await click(page, "Apply");

  await waitForSolid(() =>
    expect(request).toHaveBeenCalledWith("skills.workshop.applyDraft", {
      agentId: "research",
      name: SKILL,
      draftId: draft.id,
    }),
  );
  await waitForSolid(() => {
    expect(context.router.getState().location.search).toBe(`?skill=${SKILL}`);
    expect(title(page)).toBe(SKILL);
    expect(button(page, "Apply")).toBeNull();
  });
  getByRole<HTMLAnchorElement>(page, "link", { name: "Skill workshop" }).click();
  // Back on the start page the queue stays open, now empty.
  await waitForSolid(() => expect(button(page, "Drafts 0", true)).not.toBeNull());
});

it("keeps unchanged draft instructions neutral while support files still need review", async () => {
  const request = gateway({
    list: { ...list, drafts: [draftFor(SKILL)] },
    read: (params: RequestParams & { draftId?: string }) => ({
      ...skillRead,
      files: params.draftId ? ["SKILL.md", "references/rollback.md"] : ["SKILL.md"],
      content:
        params.filePath === "references/rollback.md"
          ? "Rollback with make undo."
          : skillRead.content,
    }),
  });
  const page = await mount(request, draftAccess);
  await click(page, "Drafts 1");
  await waitText(page, "This version matches today’s instructions.");
  expect(page.textContent).not.toContain("Discard it.");
  await click(page, "Open draft");
  await click(page, "references/rollback.md");
  await waitText(page, "Rollback with make undo.");
  expect(button(page, "Apply")?.disabled).toBe(false);
  expect(button(page, "Discard")?.disabled).toBe(false);
  expect(request).not.toHaveBeenCalledWith("skills.workshop.applyDraft", expect.anything());
  expect(request).not.toHaveBeenCalledWith("skills.workshop.discardDraft", expect.anything());
});

it("keeps standalone draft Markdown intact and strips metadata from its skill instructions", async () => {
  const draft = draftFor("new-skill");
  const notes = "references/notes.md";
  const request = gateway({
    list: { ...list, skills: [], archived: [], drafts: [draft] },
    read: ({ filePath }: RequestParams) => ({
      files: ["SKILL.md", notes],
      content:
        filePath === notes
          ? "---\nx\n\n---"
          : "--- \ndescription: Draft summary\n---\n    run check",
    }),
  });
  const page = await mount(request, { search: `?draft=${draft.id}` });
  const preview = ".sw-detail--draft .sw-markdown";
  await waitForSolid(() => expect(text(page, `${preview} pre code`)).toBe("run check\n"));
  expect(text(page, preview)).not.toContain("Draft summary");
  await click(page, notes);
  await waitForSolid(() => {
    const blocks = page.querySelectorAll(`${preview} > *`);
    expect(Array.from(blocks, (block) => [block.tagName, block.textContent])).toEqual([
      ["HR", ""],
      ["P", "x"],
      ["HR", ""],
    ]);
  });
  expect(request).toHaveBeenCalledWith("skills.workshop.read", {
    agentId: "research",
    name: draft.skillName,
    draftId: draft.id,
    filePath: notes,
  });
});

it("shows only the drafts list on the Drafts tab of an agent with no learned skills", async () => {
  const request = gateway({
    list: { ...list, skills: [], archived: [], drafts: [draftFor("new-skill")] },
    read: { ...skillRead, name: "new-skill" },
  });
  const page = await mount(request);
  await click(page, "Drafts 1");

  await waitForSolid(() => expect(text(page, ".sw-list__rows .sw-tag")).toBe("New skill"));
  expect(text(page, ".sw-list__rows")).not.toMatch(/No archived skills|No active skills/);
});

it.each([
  { label: "with learned skills", skills: [skill], archived: list.archived },
  { label: "in an otherwise empty Workshop", skills: [], archived: [] },
])("keeps the Drafts list open after discarding its last draft $label", async (fixture) => {
  let drafts = [draftFor(SKILL)];
  const request = gateway({
    list: () => ({ ...list, ...fixture, drafts }),
    read: skillRead,
    discardDraft: () => {
      drafts = [];
      return { changes: [] };
    },
  });
  const page = await mount(request, draftAccess);
  await click(page, "Drafts 1");
  await click(page, "Discard");

  await waitForSolid(() => {
    expect(button(page, "Drafts 0", true)).not.toBeNull();
    expect(text(page, ".sw-list__rows")).toContain("No drafts yet.");
    expect(page.querySelector(".sw-detail")).toBeNull();
    expect(page.textContent).not.toContain("Select a skill to view it.");
  });
});

it("names the open page in the URL so Back returns to the list and a reload keeps the page", async () => {
  const draft = draftFor(SKILL);
  const request = gateway({ list: { ...list, drafts: [draft] }, read: skillRead });
  const context = createContext(request, draftAccess);
  const page = await mount(context);
  await openSkill(page, SKILL);
  await waitForSolid(() => expect(title(page)).toBe(SKILL));
  expect(context.navigate).toHaveBeenLastCalledWith("skill-workshop", {
    search: `?skill=${SKILL}`,
  });

  // Back: the router drops the query and notifies the page.
  context.navigate("skill-workshop", { search: "" });
  await waitForSolid(() => expect(page.querySelector(".sw-detail")).toBeNull());
  expect(page.querySelector(".sw-library")).not.toBeNull();

  // A reload on a draft page opens that draft again.
  const reloaded = await mount(
    createContext(request, { ...draftAccess, search: `?draft=${draft.id}` }),
  );
  await waitForSolid(() => expect(summary(reloaded)).toBe(draft.summary));
});

it("shows the list for a page link whose skill is gone", async () => {
  const context = createContext(gateway({ read: skillRead }), { search: "?skill=missing-skill" });
  const page = await mount(context);
  await waitForSolid(() => expect(page.querySelector(".sw-library")).not.toBeNull());
  expect(page.querySelector(".sw-detail")).toBeNull();
  expect(context.replace).toHaveBeenCalledWith("skill-workshop", { search: "" });
});

it("keeps inline Apply in Drafts and rejects a discarded draft in history", async () => {
  const discarded = draftFor(SKILL);
  const applied = { ...discarded, id: "another-draft", summary: "another draft", createdAtMs: 2 };
  let drafts = [discarded, applied];
  const context = createContext(
    gateway({
      list: () => ({ ...list, drafts }),
      read: skillRead,
      applyDraft: () => {
        drafts = [discarded];
        return { changes: [] };
      },
      discardDraft: () => {
        drafts = [];
        return { changes: [] };
      },
    }),
    draftAccess,
  );
  const page = await mount(context);
  await waitForSolid(() => {
    const row = Array.from(page.querySelectorAll<HTMLElement>(".sw-row--draft")).find((entry) =>
      entry.textContent?.includes(applied.summary),
    );
    expect(row).toBeDefined();
    return getByRole<HTMLButtonElement>(row!, "button", { name: "Apply" });
  }).then((apply) => apply.click());
  await waitForSolid(() => expect(button(page, "Drafts 1", true)).not.toBeNull());
  expect(context.router.getState().location.search).toBe("");
  await click(page, "Open draft");
  await waitForSolid(() => expect(summary(page)).toBe(discarded.summary));
  const draftSearch = context.router.getState().location.search;
  getByRole<HTMLAnchorElement>(page, "link", { name: "Skill workshop" }).click();
  await click(page, "Discard");
  await waitForSolid(() => expect(button(page, "Drafts 0", true)).not.toBeNull());
  await openSkill(page, SKILL);
  getByRole<HTMLAnchorElement>(page, "link", { name: "Skill workshop" }).click();

  context.navigate("skill-workshop", { search: draftSearch });

  await waitForSolid(() => expect(context.router.getState().location.search).toBe(""));
  expect(page.querySelector(".sw-detail")).toBeNull();
});

it("opens the default view when an Auto-mode draft link is missing", async () => {
  const context = createContext(gateway({ read: skillRead }), { search: "?draft=missing-draft" });
  const page = await mount(context);
  await waitForSolid(() => expect(button(page, "History", true)).not.toBeNull());
  expect(context.router.getState().location.search).toBe("");
  expect(page.querySelector(".sw-detail")).toBeNull();
});
