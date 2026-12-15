/* @vitest-environment jsdom */

import { Check } from "typebox/value";
import { afterEach, expect, it, vi } from "vitest";
import { contract } from "./contract.js";
import { parseScribeRecipe } from "./scribe-contributions.js";
import {
  checkRunMessage,
  DRAFTED_TOOLS,
  defaultOptions,
  ongoingSetup,
  runPrompt,
  scribeDeclarationKey,
} from "./scribes-catalog.js";
import { buttonNamed, fixture, flush } from "./scribes-view.test-support.js";

afterEach(() => document.body.replaceChildren());

const WORK = 'Follow "Daily notes" in the daily-notes skill.';
const scribe = (work = WORK, extra: Record<string, unknown> = {}) => ({
  id: "daily",
  title: "Daily notes",
  skill: "daily-notes",
  blurb: "Brings your daily notes into Knowledge.",
  work,
  counts: "notes read and claims written",
  schedule: "0 * * * *",
  tools: ["exec"],
  settings: [
    {
      id: "since",
      label: "Starting from",
      line: "Notes",
      choices: [
        { value: "30d", label: "The last 30 days", words: "from the last 30 days" },
        { value: "all", label: "Every note", words: "every note" },
      ],
    },
  ],
  ...extra,
});
const recipes = (plugin: string, ...scribes: Record<string, unknown>[]) =>
  scribes.map(({ id, ...spec }) => ({
    pluginId: plugin === "Notes B" ? "notes-b" : "notes-a",
    pluginName: plugin,
    kind: "knowledge.scribe",
    version: 1,
    id,
    spec,
  }));
const parse = (plugin: string, entry: Record<string, unknown>) =>
  parseScribeRecipe(recipes(plugin, entry)[0]);
const rows = (view: HTMLElement, title: string) =>
  [...view.querySelectorAll(".scribe-row")].filter((node) => node.textContent?.includes(title));
const writes = (calls: [string, Record<string, unknown>?][]) =>
  calls.filter(([method]) => ["cron.add", "cron.update", "cron.remove"].includes(method));

it("sets up a supplied scribe as an automation keyed by its plugin, and nothing it can't read", async () => {
  const { render, page, calls } = fixture({
    supplied: recipes(
      "Notes A",
      scribe(),
      scribe(WORK, { id: "constructor", title: "Prototype" }),
      scribe(WORK, { id: "nulls", title: "No settings", settings: null }),
      scribe(WORK, { id: "everything", title: "Every tool", tools: ["*"] }),
      scribe(WORK, { id: "group", title: "Tool group", tools: ["group:fs"] }),
      scribe(WORK, { id: "late", title: "Late", schedule: "99 * * * *" }),
      scribe(WORK, { id: "padded", title: "Padded", schedule: "05 09 * * 1" }),
      scribe(WORK, {
        id: "same",
        title: "Same words",
        settings: [
          {
            id: "since",
            label: "Starting from",
            line: "Notes",
            choices: [
              { value: "recent", label: "Recent notes", words: "every note" },
              { value: "all", label: "All notes", words: "every note" },
            ],
          },
        ],
      }),
    ),
  });
  const view = await render();
  expect(view.querySelectorAll(".scribe-row")).toHaveLength(9);
  buttonNamed(rows(view, "Daily notes")[0]!, "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.textContent).toContain("Every hour, on the hour");
  expect(dialog.textContent).toContain("daily-notes skill · ships with Notes A");
  expect(dialog.textContent).toContain("Can useknowledge_status, skills_read, exec");
  expect(dialog.querySelector("details")!.open).toBe(true);
  const since = dialog.querySelector("select")!;
  since.value = "all";
  since.dispatchEvent(new Event("change"));
  buttonNamed(dialog, "Start").click();
  await flush();
  const add = calls.find(([method]) => method === "cron.add")![1]!;
  expect(add).toMatchObject({
    declarationKey: "knowledge:scribe:notes-a:daily",
    name: "Knowledge scribe · Daily notes",
    description: "Follows the daily-notes skill from Notes A.",
    schedule: { kind: "cron", expr: "0 * * * *" },
  });
  expect(add.payload).toMatchObject({
    toolsAllow: ["knowledge_status", "skills_read", "exec"],
    toolsAllowExact: true,
  });
  const message = (add.payload as { message: string }).message;
  expect(message).toContain("- Notes: every note.");
  expect(message).toContain(WORK);
});

it("keeps each plugin's automation its own through removal and offers newer instructions", async () => {
  const a = parse("Notes A", scribe());
  const job = {
    id: "job-a",
    name: "Knowledge scribe · Daily notes",
    description: "Follows the daily-notes skill from Notes A.",
    declarationKey: scribeDeclarationKey(a!.id),
    enabled: true,
    sessionKey: "s-a",
    sessionTarget: "current",
    schedule: { kind: "cron", expr: "0 * * * *" },
    payload: { kind: "agentTurn", message: runPrompt(ongoingSetup(a!, defaultOptions(a!))) },
    state: {},
  };
  const sessions = { "Scribe · Daily notes": { key: "s-a", displayName: "Scribe · Daily notes" } };
  const history = {
    "s-a": [
      { role: "user", timestamp: 2000, content: "Run" },
      { role: "assistant", timestamp: 4000, content: "Scribe status: on — 3 notes read." },
    ],
  };
  const pluginB = recipes("Notes B", scribe());
  const both = fixture({
    jobs: [job],
    sessions,
    history,
    supplied: [...recipes("Notes A", scribe()), ...pluginB],
  });
  const [ownA, freeB] = rows(await both.render(), "Daily notes");
  expect(ownA!.textContent).not.toContain("Set up…");
  expect(freeB!.textContent).toContain("Set up…");
  both.ui.s.scribe = "notes-b:daily";
  expect((await both.render()).textContent).not.toContain("3 notes read");

  const onlyB = fixture({ jobs: [job], sessions, history, supplied: pluginB });
  const [goneA, stillB] = rows(await onlyB.render(), "Daily notes");
  expect(goneA!.textContent).toContain("Its plugin isn’t available");
  expect(stillB!.textContent).toContain("Set up…");
  onlyB.ui.s.scribe = "notes-a:daily";
  const detail = (await onlyB.render()).textContent;
  expect(detail).toContain("Every hour, on the hour");
  expect(detail).toContain("daily-notes skill · ships with Notes A");

  const newer = fixture({
    jobs: [job],
    sessions,
    history,
    supplied: recipes("Notes A", scribe("Read every note.")),
  });
  newer.ui.s.scribe = "notes-a:daily";
  expect((await newer.render()).textContent).toContain("New run instructions available");

  const older = fixture({
    jobs: [
      {
        ...job,
        payload: {
          kind: "agentTurn",
          message: job.payload.message.replace(
            '; a never-written store reports "unprovisioned" and is created by your first Knowledge call.',
            ", or the store is unprovisioned (a vault that was never written reports writes off until its first write).",
          ),
        },
      },
    ],
    sessions,
    history,
    supplied: recipes("Notes A", scribe()),
  });
  older.ui.s.scribe = "notes-a:daily";
  expect((await older.render()).textContent).toContain("New run instructions available");

  const late = fixture({ jobs: [job], sessions, history, supplied: pluginB });
  late.ui.s.scribe = "notes-a:missing";
  late.ui.live = () => false;
  await late.render();
  expect(late.ui.s.scribe).toBe("notes-a:missing");
  expect([both, onlyB, newer, older, late].flatMap((world) => writes(world.calls))).toEqual([]);
});

it("keeps a saved choice whose words begin with another choice's when the instructions change", () => {
  const settings = [
    {
      id: "notes",
      label: "Notes",
      line: "Notes",
      choices: [
        { value: "plain", label: "Every note", words: "every note" },
        { value: "archived", label: "With archived", words: "every note. Include archived notes" },
      ],
    },
  ];
  const saved = parse("Notes A", scribe(WORK, { settings }));
  const next = parse("Notes A", scribe("Read every note.", { settings }));
  const message = runPrompt(
    ongoingSetup(saved!, { choices: { notes: "archived" }, schedule: "0 * * * *" }),
  );
  const check = checkRunMessage(next!, message, { kind: "cron", expr: "0 * * * *" });
  expect(check.state === "differs" && check.current).toContain("Include archived notes");
});

it("keeps each saved choice when two settings share a line and the instructions change", () => {
  const setting = (id: string, choices: [string, string][]) => ({
    id,
    label: id,
    line: "Notes",
    choices: choices.map(([value, words]) => ({ value, label: value, words })),
  });
  const settings = [
    setting("dates", [
      ["all", "all dates"],
      ["recent", "recent dates"],
    ]),
    setting("who", [
      ["everyone", "all dates"],
      ["mine", "only my notes"],
    ]),
  ];
  const saved = parse("Notes A", scribe(WORK, { settings }));
  const next = parse("Notes A", scribe("Read every note.", { settings }));
  const options = { choices: { dates: "all", who: "mine" }, schedule: "0 * * * *" };
  const check = checkRunMessage(next!, runPrompt(ongoingSetup(saved!, options)), {
    kind: "cron",
    expr: "0 * * * *",
  });
  expect(check.state === "differs" && check.current).toBe(runPrompt(ongoingSetup(next!, options)));
});

const savedJob = (
  saved: NonNullable<ReturnType<typeof parse>>,
  toolsAllow: string[],
  toolsAllowExact = true,
) => ({
  id: "job-a",
  name: "Knowledge scribe · Daily notes",
  declarationKey: scribeDeclarationKey(saved.id),
  enabled: true,
  sessionKey: "s-a",
  sessionTarget: "current",
  schedule: { kind: "cron", expr: "0 * * * *" },
  payload: {
    kind: "agentTurn",
    message: runPrompt(ongoingSetup(saved, defaultOptions(saved))),
    toolsAllow,
    ...(toolsAllowExact && { toolsAllowExact }),
  },
  state: {},
});

it.each([false, true])(
  "repairs a supplied scribe with its saved tools (exact: %s)",
  async (exact) => {
    const saved = parse("Notes A", scribe())!;
    const prior = savedJob(saved, ["read"], exact);
    const job = {
      ...prior,
      payload: { ...prior.payload, ...(exact && { toolsAllowIsDefault: true }) },
    };
    const world = fixture({
      jobs: [{ ...job, scheduledToolPolicy: { mode: "account" } }],
      supplied: recipes("Notes A", scribe()),
    });
    world.ui.s.scribe = "notes-a:daily";
    buttonNamed(await world.render(), "Repair…").click();
    buttonNamed(world.page.querySelector("dialog")!, "Repair").click();
    await vi.waitFor(() =>
      expect(writes(world.calls).some(([method]) => method === "cron.add")).toBe(true),
    );
    const created = writes(world.calls).find(([method]) => method === "cron.add")![1]!;
    expect(created.payload).toEqual({
      kind: "agentTurn",
      message: job.payload.message,
      toolsAllow: ["read"],
      ...(exact && { toolsAllowExact: true }),
    });
  },
);

it("keeps a saved grant current when the recipe lists the same tools in another order", async () => {
  const saved = parse("Notes A", scribe())!;
  const world = fixture({
    jobs: [savedJob(saved, saved.supplied!.tools.toReversed())],
    supplied: recipes("Notes A", scribe()),
  });
  world.ui.s.scribe = "notes-a:daily";
  expect((await world.render()).textContent).not.toContain("Replace with new");
});

it("asks to restore a saved grant that is no longer exact", async () => {
  const saved = parse("Notes A", scribe())!;
  const tools = [...saved.supplied!.tools];
  const sessions = { "Scribe · Daily notes": { key: "s-a", displayName: "Scribe · Daily notes" } };
  const world = fixture({
    jobs: [savedJob(saved, tools, false)],
    sessions,
    supplied: recipes("Notes A", scribe()),
  });
  world.ui.s.scribe = "notes-a:daily";
  buttonNamed(await world.render(), "Replace with new…").click();
  const confirm = [...world.page.querySelectorAll("dialog")].at(-1)!;
  expect(confirm.textContent).toContain(`Later runs can use only ${tools.join(", ")}.`);
  buttonNamed(confirm, "Replace with new").click();
  await flush();
  const update = writes(world.calls).find(([method]) => method === "cron.update")![1]!;
  expect((update.patch as { payload: unknown }).payload).toMatchObject({
    toolsAllow: tools,
    toolsAllowExact: true,
  });
});

it.each([
  ["only its tools", WORK],
  ["its tools and instructions", "Read every note."],
])("asks before a recipe that changes %s replaces the saved grant", async (_change, work) => {
  const saved = parse("Notes A", scribe())!;
  const job = savedJob(saved, [...saved.supplied!.tools]);
  const sessions = { "Scribe · Daily notes": { key: "s-a", displayName: "Scribe · Daily notes" } };
  const next = scribe(work, { tools: ["exec", "web_fetch"] });
  const world = fixture({ jobs: [job], sessions, supplied: recipes("Notes A", next) });
  world.ui.s.scribe = "notes-a:daily";
  const view = await world.render();
  if (work === WORK) {
    expect(view.textContent).not.toContain("edited by hand");
  }
  buttonNamed(view, "Replace with new…").click();
  const confirm = [...world.page.querySelectorAll("dialog")].at(-1)!;
  expect(confirm.textContent).toContain("web_fetch");
  expect(confirm.querySelector("pre") === null).toBe(work === WORK);
  buttonNamed(confirm, "Replace with new").click();
  await flush();
  const update = writes(world.calls).find(([method]) => method === "cron.update")![1]!;
  expect((update.patch as { payload: unknown }).payload).toMatchObject({
    toolsAllow: parse("Notes A", next)!.supplied!.tools,
    toolsAllowExact: true,
  });
});

it("separates a supplied conversation from the built-in Memory scribe", async () => {
  const w = fixture({ supplied: recipes("Notes A", scribe(WORK, { title: "Learn from Memory" })) });
  w.ui.s.scribe = "notes-a:daily";
  buttonNamed(await w.render(), "Set up…").click();
  buttonNamed(w.page.querySelector("dialog")!, "Start").click();
  await flush();
  expect(w.create).toHaveBeenCalledWith(
    expect.objectContaining({ displayName: expect.stringContaining("notes-a") }),
  );
});

it("keeps the approved skill on the detail and when rescheduling a pending replacement", async () => {
  const saved = parse("Notes A", scribe())!;
  const job = {
    ...savedJob(saved, [...saved.supplied!.tools]),
    description: "Follows the daily-notes skill from Notes A.",
  };
  const w = fixture({
    jobs: [job],
    sessions: { "Scribe · Daily notes": { key: "s-a", displayName: "Scribe · Daily notes" } },
    supplied: recipes("Notes A", scribe("Follow weekly-notes.", { skill: "weekly-notes" })),
  });
  w.ui.s.scribe = saved.id;
  const detail = await w.render();
  expect.soft(detail.textContent).toContain("daily-notes skill · ships with Notes A");
  detail.querySelector<HTMLButtonElement>('[aria-label="Change schedule"]')!.click();
  const dialog = w.page.querySelector("dialog")!;
  dialog.querySelector<HTMLInputElement>("#scribe-schedule-custom")!.click();
  buttonNamed(dialog, "Save schedule").click();
  await flush();
  const patch = w.calls.find(([method]) => method === "cron.update")?.[1]?.patch;
  expect(patch).toMatchObject({
    schedule: { expr: "0 9 * * *" },
    payload: { message: job.payload.message },
  });
  expect(patch).toMatchObject({ description: job.description });
});

const FILE_OR_ANY = new Set([
  "*",
  "read",
  "exec",
  "write",
  "knowledge_attach_file",
  "knowledge_merge",
  "knowledge_withdraw",
]);
const usable = { eligible: true, disabled: false, blockedByAllowlist: false };
const clawhub = { status: "linked", valid: true, slug: "notes", registry: "https://clawhub.ai" };

const crm = { id: "crm", name: "CRM", origin: "global", enabled: true };
const crmSearch = {
  id: "crm__search",
  pluginId: "crm",
  mcpServer: "crm",
  source: "mcp",
  mcpReadOnly: true,
  description: "Find deals.",
};
const field = { id: "field.notes", name: "Field Notes", enabled: true, origin: "global" };
const workspaceNotes = {
  name: "notes",
  filePath: "/workspace/skills/notes/SKILL.md",
  source: "openclaw-workspace",
  clawhub,
  ...usable,
};

function failRequest(w: ReturnType<typeof fixture>, failed: string) {
  const request = w.request.getMockImplementation()!;
  w.request.mockImplementation(async (method, params) => {
    if (method === failed) {
      throw new Error("Disconnected");
    }
    return request(method, params);
  });
}

async function openDraft(w: ReturnType<typeof fixture>, title: string) {
  buttonNamed(rows(await w.render(), `Learn from ${title}`)[0]!, "Set up…").click();
  await flush();
  return w.page.querySelector("dialog")!;
}

async function approve(dialog: HTMLDialogElement) {
  buttonNamed(dialog, "Start").click();
  await flush();
}

it("keeps long ClawHub names distinct when the plugin recipe list is unavailable", async () => {
  const names = ["a".repeat(47), "a".repeat(46) + "b"];
  const w = fixture({
    plugins: [crm],
    effective: [crmSearch],
    skills: names.map((name) => ({ ...workspaceNotes, name })),
    assess: () => ({ worth: true, reason: "Notes", recipe: "Read notes." }),
  });
  failRequest(w, "plugins.recipes");
  const view = await w.render();
  expect.soft(rows(view, "Learn from CRM")).toHaveLength(0);
  for (const name of names) {
    w.ui.s.scribe = "";
    await approve(await openDraft(w, name));
  }
  const keys = writes(w.calls).map(([, add]) => add?.declarationKey);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(2);
});

it("suggests installed sources this agent can read; Set up asks whether each is worth learning from", async () => {
  const { render, page, calls, ui } = fixture({
    supplied: recipes("Notes A", scribe()),
    plugins: [
      { id: "notes-a", name: "Notes A", enabled: true, origin: "global" },
      field,
      { id: "field-notes", name: "Field notes", enabled: true, origin: "global" },
      { id: "brain", name: "Brain", enabled: true, origin: "global" },
      { id: "hidden", name: "Hidden", enabled: true, origin: "global" },
      crm,
    ],
    effective: [
      crmSearch,
      { ...crmSearch, id: "crm__delete", mcpReadOnly: undefined, description: "Delete a deal." },
      {
        ...crmSearch,
        id: "brain__write",
        pluginId: "brain",
        mcpServer: "brain",
        mcpReadOnly: undefined,
        description: "Write a note.",
      },
    ],
    assess: ({ source, skills, tools }) =>
      source === "recipes"
        ? { worth: false, reason: "It only sets a cooking style." }
        : {
            worth: true,
            reason: `Holds ${source}.`,
            recipe: `Read ${skills[0]?.content ?? tools.map((tool) => tool.description).join(" ")}.`,
          },
    skills: [
      { name: "Local planning", pluginId: "field.notes", source: "openclaw-extra", ...usable },
      { name: "dash-notes", pluginId: "field-notes", source: "openclaw-extra", ...usable },
      {
        name: "hidden-notes",
        pluginId: "hidden",
        source: "openclaw-extra",
        ...usable,
        blockedByAgentFilter: true,
      },
      { name: "remote", fileHost: "workspace", source: "openclaw-workspace", ...usable, clawhub },
      { name: "recipes", source: "openclaw-workspace", ...usable, clawhub },
      { name: "drafts", source: "openclaw-managed", ...usable },
      { name: "forged", source: "openclaw-workspace", ...usable, clawhub: { valid: false } },
      {
        name: "blocked",
        source: "openclaw-managed",
        ...usable,
        clawhub,
        blockedByAgentFilter: true,
      },
    ].map((skill) => Object.assign(skill, { filePath: `/skills/${skill.name}/SKILL.md` })),
  });
  const view = await render();
  expect(view.textContent).toContain("Suggested for what you installed · 5");
  for (const title of ["Notes A", "Brain", "Hidden", "drafts", "forged", "blocked", "remote"]) {
    expect(rows(view, `Learn from ${title}`)).toHaveLength(0);
  }
  for (const [started, [title, read]] of [
    ["Field Notes", "Notes kept in /skills/Local planning/SKILL.md"],
    ["Field notes", "Notes kept in /skills/dash-notes/SKILL.md"],
    ["CRM", "Find deals."],
  ].entries()) {
    ui.s.scribe = "";
    buttonNamed(rows(await render(), `Learn from ${title}`)[0]!, "Set up…").click();
    await flush();
    const dialog = [...page.querySelectorAll("dialog")].at(-1)!;
    expect(dialog.textContent).toContain(`Holds ${title}.`);
    expect(dialog.textContent).not.toContain("knowledge:p-");
    expect([...dialog.querySelectorAll("details")].map((item) => item.open)).toEqual([
      false,
      false,
    ]);
    expect(dialog.querySelector("summary")!.textContent).toBe("Review permissions");
    expect(dialog.querySelector("textarea")!.value).toContain(`Read ${read}.`);
    expect(writes(calls).filter(([method]) => method === "cron.add")).toHaveLength(started);
    await approve(dialog);
  }
  ui.s.scribe = "";
  const dialogs = page.querySelectorAll("dialog").length;
  const cooking = rows(await render(), "Learn from recipes")[0]!;
  buttonNamed(cooking, "Set up…").click();
  await flush();
  expect(cooking.textContent).toContain(
    "Nothing to learn from recipes. It only sets a cooking style.",
  );
  expect(page.querySelectorAll("dialog")).toHaveLength(dialogs);
  const adds = calls.filter(([method]) => method === "cron.add").map(([, add]) => add!);
  expect(adds.map((add) => add.declarationKey)).toEqual([
    "knowledge:scribe:knowledge:p-field-dnotes",
    "knowledge:scribe:knowledge:p-field--notes",
    "knowledge:scribe:knowledge:p-crm",
  ]);
  for (const add of adds) {
    const { toolsAllow } = add.payload as { toolsAllow: string[] };
    expect(add.payload).toMatchObject({ toolsAllowExact: true });
    expect(toolsAllow.includes("skills_read")).toBe(
      add.declarationKey !== "knowledge:scribe:knowledge:p-crm",
    );
    expect(toolsAllow).toContain("knowledge_scribe_checkpoint");
    expect(add.payload).toMatchObject({
      message: expect.stringMatching(
        /knowledge_scribe_checkpoint.*knowledge_attach\b.*knowledge_create_claim\b/s,
      ),
    });
    expect(add.payload).toMatchObject({
      message: expect.stringContaining(`${String(add.declarationKey)}/`),
    });
    expect(toolsAllow.filter((tool) => FILE_OR_ANY.has(tool))).toEqual([]);
  }
  expect(
    adds.map(({ payload }) =>
      (payload as { toolsAllow: string[] }).toolsAllow.filter((tool) => tool.includes("__")),
    ),
  ).toEqual([[], [], ["crm__search"]]);
});

it("fits a large source into the assessment contract and grants only the reviewed tools", async () => {
  const names = Array.from({ length: 9 }, (_, index) => `notes-${index}`);
  const { page, render, calls, preflight } = fixture({
    skillContent: '🌊"\n'.repeat(20000),
    plugins: [{ id: "notes", name: "Notes", enabled: true, origin: "global" }],
    skills: names.map((name) => ({
      name,
      filePath: `/${name}/SKILL.md`,
      pluginId: "notes",
      eligible: true,
    })),
    effective: Array.from({ length: 65 }, (_, index) => ({
      id: `notes__read_${index}`,
      source: "mcp",
      pluginId: "notes",
      mcpServer: "notes",
      mcpReadOnly: true,
      description: "x".repeat(4001),
    })),
    assess: () => ({ worth: true, reason: "Notes", recipe: "Read notes." }),
  });
  buttonNamed(rows(await render(), "Learn from Notes")[0]!, "Set up…").click();
  await flush();
  const input = preflight.mock.calls[0]![1];
  expect(Check(contract.operations.scribe_assess.input, input)).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(input)).length).toBeLessThanOrEqual(256 * 1024);
  expect(input).toMatchObject({
    skills: names.slice(0, 8).map((name) => ({ name, content: expect.stringContaining("🌊") })),
    tools: Array.from({ length: 64 }, (_, i) => ({
      id: `notes__read_${i}`,
      description: expect.stringContaining("x"),
    })),
  });
  expect(preflight).toHaveBeenCalledWith("scribe_assess", input, {
    agentId: "main",
    sessionKey: "agent:main:main",
  });
  expect(calls.filter(([method]) => method === "skills.files.get")).toHaveLength(8);
  buttonNamed(page.querySelector("dialog")!, "Start").click();
  await flush();
  const payload = calls.find(([method]) => method === "cron.add")![1]!.payload;
  expect(payload).toMatchObject({
    toolsAllowExact: true,
    scribeReaders: { pluginId: "notes", skills: names.slice(0, 8) },
    toolsAllow: [
      "skills_read",
      "knowledge_attach",
      "knowledge_create_claim",
      "knowledge_grep",
      "knowledge_ontology",
      "knowledge_scribe_checkpoint",
      "knowledge_status",
      "knowledge_verify",
      ...Array.from({ length: 64 }, (_, index) => `notes__read_${index}`),
    ],
  });
});

it("keeps progress for the same ClawHub source and starts fresh for a replacement", async () => {
  const prefix = async (link: typeof clawhub) => {
    const w = fixture({
      skills: [{ ...usable, name: "notes", filePath: "/skills/notes/SKILL.md", clawhub: link }],
      assess: () => ({ worth: true, reason: "Notes", recipe: "Read notes." }),
    });
    const prompt = (await openDraft(w, "notes")).querySelector("textarea")!.value;
    w.page.remove();
    return /prefix "([^"]+)"/.exec(prompt)![1]!;
  };
  const original = await prefix(clawhub);
  expect(await prefix({ ...clawhub })).toBe(original);
  expect(await prefix({ ...clawhub, slug: "other" })).not.toBe(original);
  expect(await prefix({ ...clawhub, registry: "https://other.example" })).not.toBe(original);
});

it("checks draft readers before creating the automation", async () => {
  const w = fixture({
    skills: [{ ...usable, name: "notes", filePath: "/skills/notes/SKILL.md", clawhub }],
    missingTools: ["skills_read"],
    assess: () => ({ worth: true, reason: "Notes", recipe: "Read notes." }),
  });
  const dialog = await openDraft(w, "notes");
  await approve(dialog);
  expect(w.create).not.toHaveBeenCalled();
  expect(writes(w.calls)).toEqual([]);
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain("skills_read");
});

async function openConnection(missingTools: string[] = []) {
  const tool = { ...crmSearch };
  const sessions: Record<string, { key: string; displayName: string }> = {};
  const w = fixture({
    sessions,
    plugins: [crm],
    effective: [tool],
    missingTools,
    assess: () => ({ worth: true, reason: "Deals", recipe: "Read deals." }),
  });
  const dialog = await openDraft(w, "CRM");
  return { w, dialog, tool, sessions };
}

it("checks a new connection draft against its conversation before saving", async () => {
  const missing = ["knowledge_grep"];
  const { w, dialog, sessions } = await openConnection(missing);
  w.preflight.mockResolvedValueOnce({ missing: [] });
  await approve(dialog);
  expect(w.preflight).toHaveBeenCalledWith(
    "scribe_preflight",
    { agent: "main", scribe: { readsSkills: false, mcpTools: ["crm__search"] } },
    { agentId: "main", sessionKey: "agent:main:dock:new" },
  );
  expect(writes(w.calls)).toEqual([]);
  expect(dialog.textContent).toContain("knowledge_grep");

  buttonNamed(dialog, "Cancel").click();
  sessions.crm = { key: "agent:main:dock:new", displayName: "CRM" };
  missing.length = 0;
  w.preflight.mockClear();
  await approve(await openDraft(w, "CRM"));
  expect(w.preflight).toHaveBeenCalledWith("scribe_preflight", expect.anything(), {
    agentId: "main",
    sessionKey: "agent:main:dock:new",
  });
  expect(w.create).toHaveBeenCalledTimes(1);
  expect(writes(w.calls)).toMatchObject([["cron.add", { sessionKey: "agent:main:dock:new" }]]);
});

it.each(["changed", "reassigned", "cold", "cold-changed"] as const)(
  "confirms the approved connection when its catalog is %s",
  async (state) => {
    const { w, dialog, tool } = await openConnection();
    const request = w.request.getMockImplementation()!;
    w.request.mockImplementation(async (method, params) => {
      if (method === "tools.effective" && params?.sessionKey === "agent:main:dock:new") {
        const current =
          state === "changed" ? { ...tool, mcpReadOnly: false } : { ...tool, pluginId: "other" };
        return state.startsWith("cold")
          ? { groups: [], notices: [{ id: "mcp-not-yet-connected", servers: ["crm"] }] }
          : { groups: [{ tools: [current] }] };
      }
      return request(method, params);
    });
    if (state === "cold-changed") {
      tool.mcpReadOnly = false;
    }
    await approve(dialog);
    expect(w.request).toHaveBeenCalledWith("tools.effective", {
      agentId: "main",
      sessionKey: "agent:main:dock:new",
    });
    if (state === "cold") {
      expect(writes(w.calls).map(([method]) => method)).toEqual(["cron.add"]);
    } else {
      expect(writes(w.calls)).toEqual([]);
      expect(dialog.textContent).toContain(tool.id);
    }
  },
);

const fieldNotesJob = {
  id: "job-d",
  name: "Knowledge scribe · Learn from Field Notes",
  description: "Follows the knowledge-source-ingest skill from Knowledge.",
  declarationKey: "knowledge:scribe:knowledge:p-field-dnotes",
  enabled: true,
  sessionKey: "s-d",
  sessionTarget: "current",
  schedule: { kind: "cron", expr: "0 7 * * *" },
  payload: { kind: "agentTurn", message: "x", toolsAllow: DRAFTED_TOOLS },
  state: {},
};

it.each([false, true])(
  "checks the saved reader before repairing in the new conversation (blocked: %s)",
  async (blocked) => {
    const payload = {
      ...fieldNotesJob.payload,
      toolsAllow: ["skills_read", ...DRAFTED_TOOLS, "knowledge_merge"],
      toolsAllowExact: true,
      scribeReaders: { pluginId: "field.notes", skills: ["notes"] },
    };
    const w = fixture({
      jobs: [{ ...fieldNotesJob, payload }],
      plugins: [field],
      skills: Array.from({ length: 9 }, (_, i) => {
        const name = i === 8 ? "notes" : `new-${i}`;
        return { ...usable, name, pluginId: "field.notes", filePath: `/${name}/SKILL.md` };
      }),
      effective: [
        { id: "notes__later", source: "mcp", pluginId: "field.notes", mcpReadOnly: true },
      ],
      missingTools: blocked ? ["skills_read"] : [],
    });
    w.ui.s.scribe = "knowledge:p-field-dnotes";
    const detail = await w.render();
    expect(detail.textContent).not.toContain("knowledge:p-");
    const permissions = detail.querySelector("details")!;
    expect(permissions.open).toBe(false);
    expect(permissions.textContent).toContain("knowledge_merge");
    w.preflight.mockResolvedValueOnce({ missing: [] });
    buttonNamed(detail, "Repair").click();
    await flush();
    expect(w.preflight).toHaveBeenCalledWith(
      "scribe_preflight",
      { agent: "main", scribe: { readsSkills: true, mcpTools: [] } },
      { agentId: "main", sessionKey: "agent:main:dock:new" },
    );
    if (blocked) {
      expect(writes(w.calls)).toEqual([]);
      expect(detail.textContent).toContain("skills_read");
    } else {
      expect(writes(w.calls).map(([method]) => method)).toEqual(["cron.remove", "cron.add"]);
      expect(writes(w.calls)[1]?.[1]?.payload).toEqual(payload);
    }
  },
);

it.each([false, true])(
  "requires complete ClawHub inventory before pausing an absent reader (%s)",
  async (complete) => {
    const w = fixture({
      jobs: [{ ...fieldNotesJob, declarationKey: "knowledge:scribe:knowledge:s-notes" }],
    });
    const request = w.request.getMockImplementation()!;
    w.request.mockImplementation(async (method, params) =>
      method === "skills.status"
        ? { skills: [], clawhubInventoryComplete: complete }
        : request(method, params),
    );
    await w.render();
    expect(writes(w.calls)).toEqual(
      complete ? [["cron.update", { id: "job-d", patch: { enabled: false } }]] : [],
    );
  },
);

it.each(["plugins.list", "tools.effective", "skills.status"])(
  "keeps an installed source running when %s fails",
  async (failed) => {
    const id = failed === "skills.status" ? "s-notes" : "p-field-dnotes";
    const world = fixture({
      plugins: [field],
      jobs: [{ ...fieldNotesJob, declarationKey: `knowledge:scribe:knowledge:${id}` }],
    });
    failRequest(world, failed);
    world.ui.s.scribe = `knowledge:${id}`;
    const detail = await world.render();
    expect(writes(world.calls)).toEqual([]);
    expect(detail.textContent).not.toContain("so Knowledge paused it");
  },
);

it.each([false, true])(
  "reports a changed source that remains enabled (admin: %s)",
  async (canAdmin) => {
    const w = fixture({ jobs: [fieldNotesJob], canAdmin });
    failRequest(w, "cron.update");
    const list = await w.render();
    expect(list.textContent).toContain("An administrator can pause it");
    expect(list.textContent).not.toContain("Repair");
    w.ui.s.scribe = "knowledge:p-field-dnotes";
    const detail = await w.render();
    expect(detail.textContent).toContain("An administrator can pause it");
    expect(detail.textContent).not.toContain("so Knowledge paused it");
  },
);

it("pauses a drafted scribe whose source is gone, keeping its history", async () => {
  const job = { ...fieldNotesJob };
  const gone = fixture({ jobs: [job] });
  const request = gone.request.getMockImplementation()!;
  gone.request.mockImplementation(async (method, params) => {
    const result = await request(method, params);
    if (method === "cron.update") {
      Object.assign(job, params?.patch);
    }
    return result;
  });
  gone.ui.s.scribe = "knowledge:p-field-dnotes";
  const detail = await gone.render();
  expect(writes(gone.calls)).toEqual([["cron.update", { id: "job-d", patch: { enabled: false } }]]);
  expect(detail.textContent).toContain("so Knowledge paused it");
  expect(buttonNamed(detail, "Run now")).toBeUndefined();
});

it("keeps an installed connection visible before the agent has a main conversation", async () => {
  const w = fixture({ plugins: [crm], effective: [crmSearch], skills: [workspaceNotes] });
  w.ui.viewedAgent = () => "orchard";
  const request = w.request.getMockImplementation()!;
  failRequest(w, "tools.effective");
  const view = await w.render();
  const pending = rows(view, "CRM");
  expect(pending).toHaveLength(1);
  expect(pending[0]?.textContent).toContain("orchard’s main conversation");
  expect(pending[0]?.querySelector("button")).toBeNull();
  expect(rows(view, "Learn from notes")).toHaveLength(1);
  expect(w.create).not.toHaveBeenCalled();
  w.request.mockImplementation(request);
  expect(buttonNamed(rows(await w.render(), "Learn from CRM")[0]!, "Set up…").disabled).toBe(false);
});

it("keeps a connection's drafted scribe running while its tools are not listed yet", async () => {
  const job = {
    ...fieldNotesJob,
    name: "Knowledge scribe · Learn from CRM",
    declarationKey: "knowledge:scribe:knowledge:p-crm",
    payload: { ...fieldNotesJob.payload, toolsAllow: [...DRAFTED_TOOLS, "crm__search"] },
  };
  const jobs = [job];
  const cold = fixture({ jobs, plugins: [crm] });
  cold.ui.s.scribe = "knowledge:p-crm";
  const detail = await cold.render();
  expect(writes(cold.calls)).toEqual([]);
  expect(detail.textContent).not.toContain("so Knowledge paused it");

  jobs.pop();
  const off = await cold.render();
  expect(off.textContent).toContain("Learn from CRM");
  expect(off.textContent).not.toContain("Set up…");
});

it("skips shadowed readers instead of assigning them to a plugin by name", async () => {
  const w = fixture({
    plugins: [{ id: "shared", name: "Field", origin: "global", enabled: true }],
    skills: [workspaceNotes],
    effective: [
      {
        id: "shared__list",
        source: "mcp",
        mcpServer: "shared",
        pluginId: "bundle-mcp",
        mcpReadOnly: true,
      },
    ],
  });
  const view = await w.render();
  expect(rows(view, "Learn from notes")).toHaveLength(1);
  expect(rows(view, "Learn from Field")).toHaveLength(0);
});

it("discards a source assessment if the agent changed before approval", async () => {
  const answer = Promise.withResolvers<unknown>();
  const w = fixture({
    skills: [workspaceNotes],
    assess: () => answer.promise,
  });
  buttonNamed(rows(await w.render(), "Learn from notes")[0]!, "Set up…").click();
  await flush();
  expect(w.preflight).toHaveBeenCalledWith("scribe_assess", expect.anything(), {
    agentId: "main",
    sessionKey: "agent:main:main",
  });
  w.ui.viewedAgent = () => "beta";
  answer.resolve({ worth: true, reason: "Useful", recipe: "Read notes." });
  await flush();
  expect(w.page.querySelector("dialog")).toBeNull();
  expect(writes(w.calls)).toEqual([]);
});

it.each(["p-field-dnotes", "s-notes"])("pauses a replaced reader for %s", async (id) => {
  const w = fixture({
    plugins: [{ ...field, installed: false, enabled: false, origin: "official" }],
    skills: [{ ...workspaceNotes, clawhub: undefined }],
    jobs: [{ ...fieldNotesJob, declarationKey: `knowledge:scribe:knowledge:${id}` }],
  });
  await w.render();
  expect(writes(w.calls)).toEqual([["cron.update", { id: "job-d", patch: { enabled: false } }]]);
});

it.each([{ slug: "other" }, { registry: "https://other.example" }])(
  "pauses a same-name ClawHub replacement %j",
  async (change) => {
    const job = {
      ...fieldNotesJob,
      name: "Knowledge scribe · Learn from notes",
      declarationKey: "knowledge:scribe:knowledge:s-notes",
      payload: {
        ...fieldNotesJob.payload,
        scribeReaders: {
          skills: ["notes"],
          clawhub: { slug: clawhub.slug, registry: clawhub.registry },
        },
      },
    };
    const current = { ...clawhub, ...change };
    const replacement = {
      ...job,
      id: "current",
      sessionKey: "s-current",
      payload: { ...job.payload, scribeReaders: { skills: ["notes"], clawhub: current } },
    };
    const w = fixture({
      jobs: [job, replacement],
      skills: [{ ...workspaceNotes, clawhub: current }],
    });
    failRequest(w, "cron.update");
    expect((await w.render()).textContent).toContain("An older schedule is still on");
    w.ui.s.scribe = "knowledge:s-notes";
    expect((await w.render()).textContent).toContain("An older schedule is still on");
    const active = fixture({
      jobs: [job, replacement],
      skills: [{ ...workspaceNotes, clawhub: current }],
    });
    await active.render();
    expect(active.ui.announce).not.toHaveBeenCalled();
    expect(writes(active.calls)).toEqual([
      ["cron.update", { id: job.id, patch: { enabled: false } }],
    ]);
    job.enabled = false;
    const notes = rows(await active.render(), "Learn from notes");
    expect(notes).toHaveLength(2);
    const paused = notes.find((row) => row.textContent?.includes("Paused because"));
    paused!.querySelector<HTMLButtonElement>(".scribe-row-link")!.click();
    await active.render();
    expect(active.request).toHaveBeenCalledWith(
      "cron.runs",
      expect.objectContaining({ id: job.id }),
    );
  },
);

it("sets up a replacement beside its paused predecessor and keeps it after the old job is removed", async () => {
  const old = {
    ...fieldNotesJob,
    enabled: false,
    name: "Knowledge scribe · Learn from notes",
    declarationKey: "knowledge:scribe:knowledge:s-notes",
    payload: {
      ...fieldNotesJob.payload,
      scribeReaders: { skills: ["notes"], clawhub: { registry: clawhub.registry, slug: "old" } },
    },
  };
  const jobs: unknown[] = [old];
  const w = fixture({
    jobs,
    sessions: { old: { key: old.sessionKey, displayName: "Old notes" } },
    skills: [workspaceNotes],
    assess: () => ({ worth: true, reason: "Notes", recipe: "Read notes." }),
  });
  const list = await w.render();
  const notes = rows(list, "Learn from notes");
  expect(notes).toHaveLength(2);
  buttonNamed(
    notes.find((row) => row.textContent?.includes("Set up…"))!,
    "Set up…",
  ).click();
  await flush();
  await approve(w.page.querySelector("dialog")!);
  const added = writes(w.calls);
  expect(added).toMatchObject([
    [
      "cron.add",
      {
        declarationKey: expect.any(String),
        sessionKey: "agent:main:dock:new",
        payload: {
          toolsAllowExact: true,
          scribeReaders: {
            skills: ["notes"],
            clawhub: { slug: clawhub.slug, registry: clawhub.registry },
          },
        },
      },
    ],
  ]);
  const replacement = added[0]![1]!;
  expect(replacement.declarationKey).not.toBe(old.declarationKey);
  jobs.push({ ...replacement, enabled: true, id: "new", state: {} });
  w.ui.s.scribe = "";
  expect(rows(await w.render(), "Learn from notes")).toHaveLength(2);
  jobs.shift();
  const remaining = rows(await w.render(), "Learn from notes");
  expect(remaining).toHaveLength(1);
  expect(remaining[0]?.textContent).not.toContain("Set up…");
  expect(writes(w.calls)).toEqual(added);
});
