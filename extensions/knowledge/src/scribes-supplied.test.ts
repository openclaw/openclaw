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

const FILE_OR_ANY = new Set(["*", "read", "exec", "write", "knowledge_attach_file"]);
const usable = { eligible: true, disabled: false, blockedByAllowlist: false };
const clawhub = { status: "linked", valid: true, slug: "notes", registry: "https://clawhub.ai" };

it("suggests installed sources this agent can read; Set up asks whether each is worth learning from", async () => {
  const { render, page, calls, ui } = fixture({
    supplied: recipes("Notes A", scribe()),
    plugins: [
      { id: "notes-a", name: "Notes A", enabled: true, origin: "global" },
      { id: "field.notes", name: "Field Notes", enabled: true, origin: "global" },
      { id: "field-notes", name: "Field notes", enabled: true, origin: "global" },
      { id: "brain", name: "Brain", enabled: true, origin: "global" },
      { id: "hidden", name: "Hidden", enabled: true, origin: "global" },
      { id: "crm", name: "CRM", enabled: true, origin: "global" },
    ],
    components: {
      "field.notes": { skills: ["Local planning"] },
      "field-notes": { skills: ["dash-notes"] },
      brain: { skills: [], mcpServers: ["brain"] },
      hidden: { skills: ["hidden-notes"] },
      crm: { mcpServers: ["crm"] },
    },
    effective: [
      {
        id: "crm__search",
        source: "mcp",
        pluginId: "crm",
        mcpServer: "crm",
        mcpReadOnly: true,
        description: "Find deals.",
      },
      {
        id: "crm__delete",
        source: "mcp",
        pluginId: "crm",
        mcpServer: "crm",
        description: "Delete a deal.",
      },
      {
        id: "brain__write",
        source: "mcp",
        pluginId: "brain",
        mcpServer: "brain",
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
  for (const title of ["Notes A", "Brain", "Hidden", "drafts", "forged", "blocked"]) {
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
    expect(dialog.querySelector("textarea")!.value).toContain(`Read ${read}.`);
    expect(writes(calls).filter(([method]) => method === "cron.add")).toHaveLength(started);
    buttonNamed(dialog, "Start").click();
    await flush();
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
      message: expect.stringContaining("knowledge_scribe_checkpoint"),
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
    components: { notes: { skills: names, mcpServers: ["notes"] } },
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
      ...DRAFTED_TOOLS,
      ...Array.from({ length: 64 }, (_, index) => `notes__read_${index}`),
    ],
  });
});

it("omits workspace-host readers that skills.files.get cannot open", async () => {
  const w = fixture({
    skills: [
      {
        ...usable,
        name: "notes",
        fileHost: "workspace",
        source: "openclaw-workspace",
        filePath: "/remote/notes/SKILL.md",
        clawhub,
      },
    ],
  });
  expect(rows(await w.render(), "Learn from notes")).toHaveLength(0);
});

it("keeps progress for the same ClawHub source and starts fresh for a replacement", async () => {
  const prefix = async (link: typeof clawhub) => {
    const w = fixture({
      skills: [{ ...usable, name: "notes", filePath: "/skills/notes/SKILL.md", clawhub: link }],
      assess: () => ({ worth: true, reason: "Notes", recipe: "Read notes." }),
    });
    buttonNamed(rows(await w.render(), "Learn from notes")[0]!, "Set up…").click();
    await flush();
    const prompt = w.page.querySelector("textarea")!.value;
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
  buttonNamed(rows(await w.render(), "Learn from notes")[0]!, "Set up…").click();
  await flush();
  const dialog = w.page.querySelector("dialog")!;
  buttonNamed(dialog, "Start").click();
  await flush();
  expect(w.create).not.toHaveBeenCalled();
  expect(writes(w.calls)).toEqual([]);
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain("skills_read");
});

it("checks a new connection draft against its conversation before saving", async () => {
  const w = fixture({
    plugins: [{ id: "crm", name: "CRM", origin: "global", enabled: true }],
    effective: [{ id: "crm__search", pluginId: "crm", source: "mcp", mcpReadOnly: true }],
    assess: () => ({ worth: true, reason: "Deals", recipe: "Read deals." }),
    missingTools: ["knowledge_grep"],
  });
  buttonNamed(rows(await w.render(), "Learn from CRM")[0]!, "Set up…").click();
  await flush();
  const dialog = w.page.querySelector("dialog")!;
  w.preflight.mockResolvedValueOnce({ missing: [] });
  buttonNamed(dialog, "Start").click();
  await flush();
  expect(w.preflight).toHaveBeenCalledWith(
    "scribe_preflight",
    { agent: "main", scribe: { readsSkills: false, mcpTools: ["crm__search"] } },
    { agentId: "main", sessionKey: "agent:main:dock:new" },
  );
  expect(writes(w.calls)).toEqual([]);
  expect(dialog.textContent).toContain("knowledge_grep");
});

it.each(["changed", "reassigned", "cold", "cold-changed"] as const)(
  "confirms the approved connection when its catalog is %s",
  async (state) => {
    const tool = {
      id: "crm__search",
      pluginId: "crm",
      mcpServer: "crm",
      source: "mcp",
      mcpReadOnly: true,
    };
    const w = fixture({
      plugins: [{ id: "crm", name: "CRM", origin: "global", enabled: true }],
      effective: [tool],
      assess: () => ({ worth: true, reason: "Deals", recipe: "Read deals." }),
    });
    buttonNamed(rows(await w.render(), "Learn from CRM")[0]!, "Set up…").click();
    await flush();
    const dialog = w.page.querySelector("dialog")!;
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
    buttonNamed(dialog, "Start").click();
    await flush();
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
      toolsAllow: ["skills_read", ...DRAFTED_TOOLS],
      toolsAllowExact: true,
      scribeReaders: { pluginId: "field.notes", skills: ["notes"] },
    };
    const w = fixture({
      jobs: [{ ...fieldNotesJob, payload }],
      plugins: [{ id: "field.notes", name: "Field Notes", origin: "global", enabled: true }],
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
      plugins: [{ id: "field.notes", name: "Field Notes", enabled: true, origin: "global" }],
      jobs: [{ ...fieldNotesJob, declarationKey: `knowledge:scribe:knowledge:${id}` }],
    });
    const request = world.request.getMockImplementation()!;
    world.request.mockImplementation(async (method, params) => {
      if (method === failed) {
        throw new Error("Disconnected");
      }
      return request(method, params);
    });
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
    const request = w.request.getMockImplementation()!;
    w.request.mockImplementation(async (method, params) => {
      if (method === "cron.update") {
        throw new Error("Save failed");
      }
      return request(method, params);
    });
    const list = await w.render();
    expect(list.textContent).toContain("An administrator can pause it");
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

it("keeps a connection's drafted scribe running while its tools are not listed yet", async () => {
  const job = {
    id: "job-c",
    name: "Knowledge scribe · Learn from CRM",
    description: "Follows the knowledge-source-ingest skill from Knowledge.",
    declarationKey: "knowledge:scribe:knowledge:p-crm",
    enabled: true,
    sessionKey: "s-c",
    sessionTarget: "current",
    schedule: { kind: "cron", expr: "0 7 * * *" },
    payload: { kind: "agentTurn", message: "x", toolsAllow: [...DRAFTED_TOOLS, "crm__search"] },
    state: {},
  };
  const cold = fixture({
    jobs: [job],
    plugins: [{ id: "crm", name: "CRM", enabled: true, origin: "global" }],
    components: { crm: { mcpServers: ["crm"] } },
  });
  cold.ui.s.scribe = "knowledge:p-crm";
  const detail = await cold.render();
  expect(writes(cold.calls)).toEqual([]);
  expect(detail.textContent).not.toContain("so Knowledge paused it");
});

it("skips shadowed readers instead of assigning them to a plugin by name", async () => {
  const w = fixture({
    plugins: [{ id: "field", name: "Field", origin: "global", enabled: true }],
    components: { field: { skills: ["notes"], mcpServers: ["shared"] } },
    skills: [
      {
        name: "notes",
        filePath: "/workspace/skills/notes/SKILL.md",
        source: "openclaw-workspace",
        clawhub,
        ...usable,
      },
    ],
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
    skills: [
      {
        name: "notes",
        filePath: "/workspace/skills/notes/SKILL.md",
        source: "openclaw-workspace",
        clawhub,
        ...usable,
      },
    ],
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
    plugins: [
      {
        id: "field.notes",
        name: "Field Notes",
        installed: false,
        enabled: false,
        origin: "official",
      },
    ],
    skills: [
      {
        name: "notes",
        filePath: "/workspace/skills/notes/SKILL.md",
        source: "openclaw-workspace",
        ...usable,
      },
    ],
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
      declarationKey: "knowledge:scribe:knowledge:s-notes",
      payload: {
        ...fieldNotesJob.payload,
        scribeReaders: {
          skills: ["notes"],
          clawhub: { slug: clawhub.slug, registry: clawhub.registry },
        },
      },
    };
    const w = fixture({
      jobs: [job],
      skills: [
        {
          name: "notes",
          source: "openclaw-workspace",
          filePath: "/workspace/skills/notes/SKILL.md",
          clawhub: { ...clawhub, ...change },
          ...usable,
        },
      ],
    });
    await w.render();
    expect(writes(w.calls)).toEqual([["cron.update", { id: job.id, patch: { enabled: false } }]]);
  },
);
