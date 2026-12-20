/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import {
  automaticMemoryPrompt,
  defaultOptions,
  runPrompt,
  scribeSetup,
  setupPrompt,
} from "./scribes-catalog.js";
import { countScribesOn } from "./scribes-view.js";
import {
  buttonNamed,
  fixture,
  flush,
  reviewJob,
  reviewSession,
} from "./scribes-view.test-support.js";

afterEach(() => document.body.replaceChildren());

it.each(["same", "paged", "tagged"])("verifies saves for %s history", async (page) => {
  const name = "Scribe · Learn from Memory";
  const prompt = { role: "user", timestamp: 2000, content: "Import from Memory" };
  const report = {
    role: "assistant",
    timestamp: 4000,
    content: "Scribe status: done — 1 claim written.",
  };
  const tagged = page === "tagged";
  const runId = "knowledge:scribe:memory:s-mem:first";
  if (tagged) {
    Object.assign(prompt, { idempotencyKey: `${runId}:user` });
    Object.assign(report, { __openclaw: { runId } });
  }
  const { render, invoke, ui, calls } = fixture({
    sessions: { [name]: { key: "s-mem", sessionId: "memory-1", displayName: name } },
    history: { "s-mem": page === "same" ? [prompt, report] : [report] },
    olderHistory: page === "same" ? undefined : { messages: [prompt] },
  });
  if (tagged) {
    await countScribesOn(ui.s.context.host, "main");
    expect(calls.some(([, params]) => params?.cursor)).toBe(false);
  }
  const write = (ms: number, id: string, kind = "claim") => ({
    at: new Date(ms).toISOString(),
    id,
    kind,
  });
  const earlier = write(1000, "old-claim");
  invoke.mockResolvedValue({ items: [earlier], nextBefore: null });
  const list = await render();
  expect(list.textContent).toContain("Done · No saves found for this run");
  expect(list.textContent).not.toContain("1 claim written");
  expect(invoke).toHaveBeenCalledWith(
    "session_activity",
    expect.objectContaining({
      sessionKey: "s-mem",
      sessionId: "memory-1",
      filter: "write",
    }),
  );
  ui.s.scribe = "memory";
  const claim = write(3000, "new-claim");
  invoke.mockResolvedValue({ items: [write(3500, "new-claim"), claim, earlier], nextBefore: null });
  const detail = await render();
  expect(detail.textContent).toContain("1 claim saved");
  expect(detail.textContent).toContain("Scribe reported: 1 claim written.");
  invoke.mockResolvedValue({ items: [write(3500, "page", "page"), claim], nextBefore: 1 });
  expect((await render()).textContent).toContain("At least 2 records saved");
  invoke.mockRejectedValue(new Error("offline"));
  expect((await render()).textContent).toContain("Couldn’t check what was saved");
  if (tagged) {
    Object.assign(prompt, { idempotencyKey: `${runId}-other:user` });
    invoke.mockClear();
    expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
    expect(invoke).not.toHaveBeenCalled();
  }
});

it("asks for the Granola plugin before the Granola scribe can start", async () => {
  const { render } = fixture({});
  const view = await render();
  const row = buttonNamed(view, "Install Granola…").closest(".scribe-row")!;
  expect(row.textContent).toContain("The Granola plugin isn’t installed");
  expect(buttonNamed(row, "Set up…").disabled).toBe(true);

  const signIn = await fixture({ granola: { installed: true, enabled: true } }).render();
  const signInRow = buttonNamed(signIn, "Connect Granola…").closest(".scribe-row")!;
  expect(signInRow.textContent).toContain("Granola is installed, but its connection isn’t ready");
  expect(buttonNamed(signInRow, "Set up…").disabled).toBe(true);
});

it("starts the Granola scribe once the plugin is connected", async () => {
  const { render, page, calls, load } = fixture({
    granola: { installed: true, enabled: true, authorized: true },
  });
  const view = await render();
  const row = [...view.querySelectorAll(".scribe-row")].find((node) =>
    node.textContent?.includes("Learn from Granola"),
  )!;
  expect(row.textContent).toContain("Granola connected");
  const setUp = buttonNamed(row, "Set up…");
  expect(setUp.disabled).toBe(false);
  setUp.click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.textContent).toContain(
    "Granola connected. This scribe reads through the Granola plugin.",
  );
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const runMessage = runPrompt(
    scribeSetup("granola", "ongoing", defaultOptions("granola"), timezone),
  );
  expect(dialog.querySelector("textarea")!.value).toBe(runMessage);
  expect(dialog.textContent).toContain("requests its first run now");
  buttonNamed(dialog, "Start").click();
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  expect(calls.some(([method]) => method === "chat.send")).toBe(false);
  expect(calls.filter(([method]) => method.startsWith("cron.") && method !== "cron.list")).toEqual([
    [
      "cron.add",
      {
        delivery: { mode: "none" },
        failureAlert: { after: 2 },
        name: "Knowledge scribe · Learn from Granola",
        sessionKey: "agent:main:dock:new",
        sessionTarget: "current",
        enabled: true,
        schedule: { kind: "cron", expr: "0 10,14,18 * * 1-5", tz: timezone },
        agentId: "main",
        declarationKey: "knowledge:scribe:granola",
        payload: { toolsAllow: ["*"], kind: "agentTurn", message: runMessage },
      },
    ],
    ["cron.run", { id: "job-new", mode: "force" }],
  ]);
});

it("starts a conversations scribe: creates its titled conversation and sends the prompt shown", async () => {
  const { render, create, calls, ui, load, page } = fixture({});
  const view = await render();
  buttonNamed(view, "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.textContent).toContain("148 sessions in your sidebar.");
  (dialog.querySelector("#scribe-often-once") as HTMLInputElement).click();
  (dialog.querySelector("#scribe-which-all") as HTMLInputElement).click();
  const select = dialog.querySelector("select")!;
  select.value = "90d";
  select.dispatchEvent(new Event("change"));
  expect(dialog.textContent).toContain("Nothing is scheduled.");
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const expected = setupPrompt(
    scribeSetup("conversations", "once", { scope: "all", since: "90d" }, timezone),
  );
  expect(dialog.querySelector(".scribe-prompt summary")?.textContent).toBe("Prompt");
  expect(dialog.querySelector("textarea")!.value).toBe(expected);
  expect(dialog.textContent).toContain("Generated from your choices.");
  buttonNamed(dialog, "Start").click();
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  expect(create).toHaveBeenCalledWith({
    agentId: "main",
    displayName: "Scribe · Learn from conversations",
    surface: "plugin-dock",
  });
  const send = calls.find(([method]) => method === "chat.send")![1]!;
  expect(send).toEqual({
    sessionKey: "agent:main:dock:new",
    agentId: "main",
    message: expected,
    toolBindings: { knowledge_scribe: "conversations" },
    idempotencyKey: expect.stringMatching(
      /^knowledge:scribe:conversations:agent:main:dock:new:[0-9a-f-]{36}$/,
    ),
  });
  expect(ui.s.scribe).toBe("conversations");
  expect(page.querySelector("dialog")).toBeNull();
});

it.each([
  ["weekly by default", undefined, "45 3 * * 0"],
  ["nightly when chosen", "#scribe-review-nightly", "45 3 * * *"],
] as const)("starts the review scribe %s", async (_name, pick, schedule) => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { render, calls, page } = fixture({});
  const view = await render();
  buttonNamed(view, "Turn on…").click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.querySelector("legend")?.textContent).toBe("How often");
  expect((dialog.querySelector("#scribe-review-weekly") as HTMLInputElement).checked).toBe(true);
  expect(dialog.textContent).toContain("Sundays at 3:45 AM.");
  expect(dialog.textContent).toContain(
    "Each run uses one agent reply to review every unlinked claim",
  );
  if (pick) {
    (dialog.querySelector(pick) as HTMLInputElement).click();
  }
  buttonNamed(dialog, "Turn on").click();
  await vi.waitFor(() => expect(calls.some(([method]) => method === "cron.run")).toBe(true));
  const add = calls.find(([method]) => method === "cron.add")![1]!;
  expect(add.schedule).toEqual({ kind: "cron", expr: schedule, tz: timezone });
  expect(add.payload).toEqual({
    toolsAllow: ["*"],
    kind: "agentTurn",
    message: runPrompt(scribeSetup("claim-consolidation", "ongoing", { schedule }, timezone)),
  });
});

it("saves a hand-edited run message and stops regenerating it until asked", async () => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { render, calls, page } = fixture({});
  const view = await render();
  buttonNamed(view, "Turn on…").click();
  const dialog = page.querySelector("dialog")!;
  const text = dialog.querySelector("textarea")!;
  const edited = `${text.value}\nAlso tidy page titles.`;
  text.value = edited;
  text.dispatchEvent(new Event("input"));
  expect(dialog.textContent).toContain("Edited by hand.");
  (dialog.querySelector("#scribe-review-nightly") as HTMLInputElement).click();
  expect(text.value, "a choice no longer overwrites the edit").toBe(edited);
  buttonNamed(dialog, "Use generated prompt").click();
  expect(text.value).toBe(
    runPrompt(scribeSetup("claim-consolidation", "ongoing", { schedule: "45 3 * * *" }, timezone)),
  );
  text.value = "  ";
  text.dispatchEvent(new Event("input"));
  expect(buttonNamed(dialog, "Turn on").disabled, "an empty prompt can't start").toBe(true);
  text.value = edited;
  text.dispatchEvent(new Event("input"));
  buttonNamed(dialog, "Turn on").click();
  await vi.waitFor(() => expect(calls.some(([method]) => method === "cron.add")).toBe(true));
  const add = calls.find(([method]) => method === "cron.add")![1]!;
  expect(add.payload).toEqual({ toolsAllow: ["*"], kind: "agentTurn", message: edited });
  expect(add.schedule).toEqual({ kind: "cron", expr: "45 3 * * *", tz: timezone });
});

it("discards a hand edit when switching between once and ongoing", async () => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const { render, page } = fixture({});
  buttonNamed(await render(), "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  const text = dialog.querySelector("textarea")!;
  text.value = "Run differently.";
  text.dispatchEvent(new Event("input"));
  (dialog.querySelector("#scribe-often-once") as HTMLInputElement).click();
  expect(text.value).toBe(
    setupPrompt(scribeSetup("conversations", "once", defaultOptions("conversations"), timezone)),
  );
  expect(dialog.textContent).toContain("Generated from your choices.");
});

it("restarts a turned-off scribe's automation in its existing conversation", async () => {
  const label = "Scribe · Learn from conversations";
  const { render, create, calls, page } = fixture({
    sessions: { [label]: { key: "s-conv", displayName: label } },
    history: {
      "s-conv": [
        {
          role: "assistant",
          content: "Scribe status: on — On",
        },
      ],
    },
  });
  const view = await render();
  buttonNamed(view, "Set up…").click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.textContent).toContain("(created if needed)");
  expect(dialog.textContent).toContain("Runs use the scribe session’s model settings.");
  buttonNamed(dialog, "Start").click();
  await vi.waitFor(() => expect(calls.some(([method]) => method === "cron.run")).toBe(true));
  expect(create).not.toHaveBeenCalled();
  expect(calls.find(([method]) => method === "cron.add")![1]!.sessionKey).toBe("s-conv");
});

it.each([false, true])(
  "keeps a fresh app-driven Memory start editable after refusal (edited=%s)",
  async (edited) => {
    const { render, request, page } = fixture({});
    const view = await render();
    request.mockImplementationOnce(async () => {
      throw new Error("missing scope: operator.write");
    });
    buttonNamed(view, "Copy memories…").click();
    const dialog = page.querySelector("dialog")!;
    expect(dialog.textContent).toContain("8 KB in Main’s workspace.");
    expect(dialog.textContent).toContain("This agent’s saved memories and MEMORY.md");
    const guidance = "Keep only notebook decisions. Preserve uncertainty.";
    if (edited) {
      const history = dialog.querySelector<HTMLInputElement>("#scribe-memory-sessions");
      expect(history).not.toBeNull();
      history!.click();
      const prompt = dialog.querySelector("textarea")!;
      prompt.value = guidance;
      prompt.dispatchEvent(new Event("input"));
    }
    buttonNamed(dialog, "Copy to Knowledge").click();
    await vi.waitFor(() =>
      expect(dialog.querySelector(".knowledge-error")?.textContent).toContain(
        "Couldn’t confirm the scribe started. Your choices and prompt are still here.",
      ),
    );
    expect(dialog.textContent).not.toContain("missing scope");
    expect(dialog.open).toBe(true);
    expect(request.mock.calls.find(([method]) => method === "chat.send")?.[1]?.message).toBe(
      edited ? guidance : automaticMemoryPrompt(),
    );
    expect(
      request.mock.calls.find(([method]) => method === "chat.send")?.[1]?.toolBindings,
    ).toEqual({
      knowledge_scribe: {
        kind: "memory",
        sources: [...defaultOptions("memory").sources, ...(edited ? ["sessions"] : [])],
        automatic: true,
        ...(edited && { instructionsFromInput: true }),
      },
    });
  },
);

it("retries a failed start in the conversation it already created", async () => {
  const { render, request, create, calls, page } = fixture({});
  const view = await render();
  buttonNamed(view, "Turn on…").click();
  const dialog = page.querySelector("dialog")!;
  request.mockImplementationOnce(async () => {
    throw new Error("Gateway restarting");
  });
  buttonNamed(dialog, "Turn on").click();
  await vi.waitFor(() =>
    expect(dialog.querySelector(".knowledge-error")?.textContent).toContain(
      "Couldn’t confirm the scribe started.",
    ),
  );
  buttonNamed(dialog, "Turn on").click();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  expect(create).toHaveBeenCalledTimes(1);
  const adds = calls.filter(([method]) => method === "cron.add");
  expect(adds.map(([, params]) => params?.sessionKey)).toEqual(["agent:main:dock:new"]);
});

it("keeps one idempotency key per dialog and gives each dialog its own", async () => {
  const { render, request, calls, page } = fixture({});
  const view = await render();
  const sendKeys = () =>
    calls.filter(([method]) => method === "chat.send").map(([, params]) => params?.idempotencyKey);
  const runOnce = (dialog: HTMLDialogElement) =>
    (dialog.querySelector("#scribe-often-once") as HTMLInputElement).click();
  buttonNamed(view, "Set up…").click();
  const first = page.querySelector("dialog")!;
  runOnce(first);
  request.mockImplementationOnce(async (method: string, params?: Record<string, unknown>) => {
    calls.push([method, params]);
    throw new Error("Gateway restarting");
  });
  buttonNamed(first, "Start").click();
  await vi.waitFor(() => expect(first.querySelector(".knowledge-error")).not.toBeNull());
  buttonNamed(first, "Start").click();
  await vi.waitFor(() => expect(first.open).toBe(false));
  buttonNamed(view, "Set up…").click();
  runOnce(page.querySelector("dialog")!);
  buttonNamed(page.querySelector("dialog")!, "Start").click();
  await vi.waitFor(() => expect(sendKeys()).toHaveLength(3));
  const [failed, retried, again] = sendKeys();
  expect(retried).toBe(failed);
  expect(again).not.toBe(failed);
  expect(String(again)).toMatch(
    /^knowledge:scribe:conversations:agent:main:dock:new:[0-9a-f-]{36}$/,
  );
});

it("disables starting without write access", async () => {
  const { render, page } = fixture({ canWrite: false });
  const view = await render();
  const setUp = buttonNamed(view, "Set up…");
  expect(setUp.disabled).toBe(true);
  setUp.disabled = false;
  setUp.click();
  const dialog = page.querySelector("dialog")!;
  expect(buttonNamed(dialog, "Start").disabled).toBe(true);
  expect(dialog.textContent).toContain("needs write access");
});

it("lets a writer without administrator access run a scribe once, but not schedule one", async () => {
  const { render, ui, page, calls } = fixture({
    canAdmin: false,
    sessions: reviewSession,
    jobs: [{ ...reviewJob, scheduledToolPolicy: { mode: "account" } }],
  });
  const view = await render();
  expect(calls.some(([method]) => method === "cron.remove" || method === "cron.add")).toBe(false);
  expect(view.textContent).toContain("Managing a scribe’s automation requires admin access");
  const setUp = buttonNamed(view, "Set up…");
  expect(setUp.disabled).toBe(false);
  setUp.click();
  const dialog = page.querySelector("dialog")!;
  expect(buttonNamed(dialog, "Start").disabled).toBe(true);
  expect(dialog.textContent).toContain("requires admin access");
  (dialog.querySelector("#scribe-often-once") as HTMLInputElement).click();
  expect(buttonNamed(dialog, "Start").disabled).toBe(false);
  dialog.remove();
  ui.s.scribe = "claim-consolidation";
  const detail = await render();
  for (const name of ["Run now", "Disable", "Remove automation…", "Upgrade automation…"]) {
    expect(buttonNamed(detail, name).disabled, name).toBe(true);
  }
  expect(buttonNamed(detail, "Change…")).toBeUndefined();
});

it.each([false, true])(
  "runs, disables, enables and removes a scribe automation (running=%s)",
  async (running) => {
    const job = {
      ...reviewJob,
      state: { ...reviewJob.state, runningAtMs: running ? 1_793_080_000_000 : undefined },
    };
    const { render, ui, calls, open, load, page } = fixture({
      sessions: reviewSession,
      jobs: [job],
    });
    ui.s.scribe = "claim-consolidation";
    let view = await render();
    expect(view.textContent).toContain("1 recent run, all succeeded");
    expect(view.querySelector(".scribe-run span")?.textContent).toBe(
      "Scribe reported: 9 filed · 2 pages created",
    );
    expect(view.textContent).toContain("Alert after 2 failed runs");
    expect(view.textContent).toMatch(/Weekly on Sunday, 3:45\sAM/);
    buttonNamed(view, "Run now").click();
    await flush();
    expect(calls.at(-1)).toEqual(["cron.run", { id: "job-review", mode: "force" }]);
    expect(ui.announce).toHaveBeenCalledWith("Run requested for Knowledge Consolidation.");
    const disable = buttonNamed(view, running ? "Stop and disable" : "Disable");
    expect(disable).toBeDefined();
    disable.click();
    await flush();
    expect(calls.at(-1)).toEqual([
      "cron.update",
      { id: "job-review", patch: { enabled: false }, expectedConfigRevision: "rev-7" },
    ]);
    expect(ui.announce).toHaveBeenCalledWith("Automation disabled for Knowledge Consolidation.");
    job.enabled = false;
    job.state.runningAtMs = undefined;
    view = await render();
    expect(view.querySelector(".scribe-status")?.textContent).toContain("Disabled");
    buttonNamed(view, "Enable").click();
    await flush();
    expect(calls.at(-1)).toEqual([
      "cron.update",
      { id: job.id, patch: { enabled: true }, expectedConfigRevision: "rev-7" },
    ]);
    expect(ui.announce).toHaveBeenCalledWith("Automation enabled for Knowledge Consolidation.");
    expect(calls.filter(([method]) => method === "cron.run")).toHaveLength(1);
    job.enabled = true;
    view = await render();
    buttonNamed(view, "Open session").click();
    expect(open).toHaveBeenCalledWith({ sessionKey: "s-review", agentId: "main" });
    buttonNamed(view, "Remove automation…").click();
    const confirm = page.querySelector("dialog")!;
    buttonNamed(confirm, "Remove automation").click();
    await vi.waitFor(() =>
      expect(calls.at(-1)).toEqual([
        "cron.remove",
        { id: "job-review", expectedConfigRevision: "rev-7" },
      ]),
    );
    expect(load).toHaveBeenCalled();
  },
);

const currentReview = (schedule: "45 3 * * 0" | "45 3 * * *" = "45 3 * * 0") =>
  runPrompt(scribeSetup("claim-consolidation", "ongoing", { schedule }, "UTC"));
const earlierReview = () =>
  currentReview()
    .replace(/\n\nSettings:\n- Each run: [^\n]+/, "")
    .replace(
      /Follow every step of [^\n]+ even when no claim is left to link\./,
      'Follow the "Scribe runs" section of the knowledge-claim-consolidation skill: consolidate every claim that names no page until none is left to decide.',
    )
    .replace("; Timelines retired and left; pages reviewed, changed and left unchanged", "");

it("upgrades an automation an agent turn created only when the administrator chooses to", async () => {
  const turnCreated = {
    ...reviewJob,
    enabled: false,
    sessionKey: "s-review",
    sessionTarget: "current",
    scheduledToolPolicy: { mode: "account" },
    payload: {
      kind: "agentTurn",
      message: earlierReview(),
      thinking: "high",
      toolsAllow: ["read"],
    },
    idleOnly: true,
  };
  const generatedTools = {
    ...turnCreated,
    id: "job-other",
    configRevision: "rev-3",
    sessionKey: "s-elsewhere",
    payload: { kind: "agentTurn", message: "x", toolsAllow: ["*"], toolsAllowIsDefault: true },
  };
  const { render, calls, ui, page } = fixture({
    sessions: reviewSession,
    jobs: [turnCreated, generatedTools],
  });
  const writes = () =>
    calls.filter(([method]) => ["cron.add", "cron.update", "cron.remove"].includes(method));
  expect((await render()).querySelector(".scribe-row")?.textContent).toContain("Upgrade available");
  expect(writes()).toEqual([]);
  ui.s.scribe = "claim-consolidation";
  const view = await render();
  expect(view.querySelector(".scribe-update")?.textContent).toContain(
    "Its scheduled runs can't read channel plugins such as Slack.",
  );
  buttonNamed(view, "Upgrade automation…").click();
  const confirm = page.querySelector("dialog")!;
  expect(confirm.textContent).toContain("Runs then use your model account");
  buttonNamed(confirm, "Upgrade").click();
  await vi.waitFor(() => expect(confirm.open).toBe(false));
  expect(writes()).toEqual([
    ["cron.remove", { id: "job-review", expectedConfigRevision: "rev-7" }],
    ["cron.remove", { id: "job-other", expectedConfigRevision: "rev-3" }],
    [
      "cron.add",
      {
        delivery: { mode: "none" },
        failureAlert: { after: 2 },
        idleOnly: true,
        name: "Knowledge scribe · Knowledge Consolidation",
        sessionKey: "s-review",
        sessionTarget: "current",
        enabled: false,
        schedule: reviewJob.schedule,
        agentId: "main",
        declarationKey: "knowledge:scribe:claim-consolidation",
        payload: {
          thinking: "high",
          toolsAllow: ["read"],
          kind: "agentTurn",
          message: currentReview(),
        },
      },
    ],
  ]);
  expect(calls.some(([method]) => method === "chat.send")).toBe(false);
  expect(ui.announce).toHaveBeenCalledWith("Knowledge Consolidation: automation upgraded.");
});

it("never updates an automation changed to another payload kind", async () => {
  const script = {
    ...reviewJob,
    sessionKey: "s-review",
    sessionTarget: "session:s-review",
    payload: { kind: "script", script: "return { notify: 'checked' }" },
  };
  const { render, calls } = fixture({ sessions: reviewSession, jobs: [script] });
  await render();
  expect(
    calls.some(([method]) => ["cron.add", "cron.update", "cron.remove"].includes(method)),
  ).toBe(false);
});

function earlierAutomationJob() {
  return {
    ...reviewJob,
    sessionKey: "s-review",
    sessionTarget: "session:s-review",
    payload: { kind: "agentTurn", message: earlierReview() },
  };
}

it("tries a failed update once per automation revision", async () => {
  const { render, calls, request, ui } = fixture({
    sessions: reviewSession,
    jobs: [earlierAutomationJob()],
  });
  const answer = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) => {
    if (method === "cron.update") {
      calls.push([method, params]);
      throw new Error("offline");
    }
    return answer(method, params);
  });
  await render();
  await render();
  expect(ui.announce).toHaveBeenCalledWith(
    "Knowledge Consolidation: the update failed. Error: offline If its automation is gone, set it up again from Scribes.",
  );
  expect(calls.filter(([method]) => method === "cron.update")).toHaveLength(1);
});

it("updates an administrator's earlier automation in place", async () => {
  const label = "Scribe · Learn from Memory";
  const { render, calls } = fixture({
    sessions: { ...reviewSession, [label]: { key: "memory", displayName: label } },
    jobs: [earlierAutomationJob()],
    history: { memory: [statusLine("done", "Checked.")] },
    olderHistory: { messages: [userText("Import")] },
  });
  await render();
  expect(calls.filter(([, params]) => params?.cursor === "older")).toHaveLength(1);
  expect(calls.filter(([method]) => method === "cron.update")).toEqual([
    [
      "cron.update",
      {
        id: "job-review",
        patch: {
          name: "Knowledge scribe · Knowledge Consolidation",
          sessionKey: "s-review",
          sessionTarget: "current",
          enabled: true,
          schedule: reviewJob.schedule,
          payload: { kind: "agentTurn", message: currentReview() },
        },
        expectedConfigRevision: "rev-7",
      },
    ],
  ]);
  expect(calls.some(([method]) => method === "cron.remove" || method === "cron.add")).toBe(false);
});

it("offers an edited run message the current one and replaces it on confirm", async () => {
  const differing = `${earlierReview()}\nAlso tidy page titles.`;
  const job = {
    ...reviewJob,
    sessionKey: "s-review",
    sessionTarget: "current",
    payload: { kind: "agentTurn", message: differing },
  };
  const { render, ui, calls, page, load } = fixture({
    sessions: reviewSession,
    jobs: [job],
    runs: [{ ...child, summary: "Scribe status: no_change" }],
    history: {
      [child.runId]: [userText(differing), statusLine("failed", "Offline")],
    },
  });
  expect((await render()).querySelector(".scribe-row")?.textContent).toContain(
    "New run instructions",
  );
  expect(calls.some(([method]) => method === "cron.update")).toBe(false);
  ui.s.scribe = "claim-consolidation";
  const view = await render();
  expect(view.querySelector(".scribe-update")?.textContent).toContain(
    "differs from what this version of Knowledge generates",
  );
  expect(buttonNamed(view, "Open run")).toBeTruthy();
  expect(statusText(view)).toContain("Failing · Recent runs: 1 of 1 failed");
  expect(view.querySelector(".scribe-run")?.textContent).toContain("Offline");
  buttonNamed(view, "Replace with new…").click();
  const confirm = page.querySelector("dialog")!;
  const changed = [...confirm.querySelectorAll("pre del, pre ins")].map((line) => line.textContent);
  expect(changed).toEqual([
    "+ Settings:\n",
    "+ - Each run: retire 15 written Timelines and review 6 pages.\n",
    "+ \n",
    expect.stringMatching(/^− 2\. Follow the "Scribe runs"/),
    expect.stringMatching(/^− 3\. End your reply .*withdrawn and left>`\.\n$/),
    expect.stringMatching(/^\+ 2\. Follow every step/),
    expect.stringMatching(/^\+ 3\. End your reply .*left unchanged>`\.\n$/),
    "− Also tidy page titles.\n",
  ]);
  buttonNamed(confirm, "Replace with new").click();
  await vi.waitFor(() => expect(confirm.open).toBe(false));
  expect(calls.findLast(([method]) => method === "cron.update")![1]).toMatchObject({
    id: "job-review",
    patch: { payload: { kind: "agentTurn", message: currentReview() } },
  });
  expect(ui.announce).toHaveBeenCalledWith("Knowledge Consolidation: run message replaced.");
  expect(load).toHaveBeenCalled();
});

it("reports a skipped run that could not complete as failed", async () => {
  const { render, ui } = fixture({
    sessions: reviewSession,
    jobs: [reviewJob],
    runs: [
      {
        ts: 1_793_000_000_000,
        status: "skipped",
        completionStatus: "failed",
        error: "agent tool caller authority is no longer active: synthetic-private-detail",
      },
    ],
  });
  ui.errorText = (error) => String(error).replace("synthetic-private-detail", "[redacted]");
  ui.s.scribe = "claim-consolidation";
  const view = await render();
  expect(view.textContent).toContain("Recent runs: 1 of 1 failed");
  const details = view.querySelector<HTMLDetailsElement>(".scribe-run details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toBe("Show details");
  expect(details.querySelector("p")?.textContent).toBe(
    "agent tool caller authority is no longer active: [redacted]",
  );
  expect(view.textContent).not.toContain("synthetic-private-detail");
  expect(view.querySelector(".scribe-run button")).toBeNull();
  expect(view.querySelector(".scribe-run .scribe-chip-warn")?.textContent).toBe("Failing");
});

it("counts a finished run whose reply reports a failure as failed", async () => {
  const { render, ui } = fixture({
    sessions: reviewSession,
    jobs: [reviewJob],
    runs: [
      {
        ts: 1_793_000_000_000,
        status: "ok",
        summary: "Stopped before reading.\nScribe status: failed — the checkpoint needs a repair",
      },
      { ts: 1_792_000_000_000, status: "ok", summary: "Scribe status: on — 2 pages reviewed" },
    ],
  });
  ui.s.scribe = "claim-consolidation";
  const view = await render();
  expect(view.textContent).toContain("1 of 2 recent runs failed");
  expect(view.textContent).not.toContain("all succeeded");
  const [reported, healthy] = view.querySelectorAll(".scribe-run");
  expect(reported!.textContent).toContain("the checkpoint needs a repair");
  expect(reported!.querySelector(".scribe-chip-warn")?.textContent).toBe("Failing");
  expect(healthy!.querySelector(".scribe-chip-warn")).toBeNull();
});

it.each([true, false])(
  "repairs a failing scribe by declaring its automation on (existing conversation: %s)",
  async (existing) => {
    const failing = {
      ...reviewJob,
      enabled: false,
      sessionKey: "s-review",
      sessionTarget: "current",
      payload: { kind: "agentTurn", message: currentReview() },
      state: { ...reviewJob.state, autoDisabled: { reason: "consecutive-failures" } },
    };
    const { render, ui, calls, create } = fixture({
      sessions: existing ? reviewSession : {},
      jobs: [failing],
    });
    ui.s.scribe = "claim-consolidation";
    const view = await render();
    buttonNamed(view, "Repair").click();
    await vi.waitFor(() => expect(calls.at(-1)?.[0]).toBe(existing ? "cron.update" : "cron.add"));
    if (existing) {
      expect(create).not.toHaveBeenCalled();
      expect(calls.at(-1)![1]).toEqual({
        id: "job-review",
        patch: {
          name: "Knowledge scribe · Knowledge Consolidation",
          sessionKey: "s-review",
          sessionTarget: "current",
          enabled: true,
          schedule: reviewJob.schedule,
          payload: { kind: "agentTurn", message: currentReview() },
        },
        expectedConfigRevision: "rev-7",
      });
    } else {
      expect(create).toHaveBeenCalledTimes(1);
      expect(calls.slice(-2)).toEqual([
        ["cron.remove", { id: "job-review", expectedConfigRevision: "rev-7" }],
        [
          "cron.add",
          expect.objectContaining({
            sessionKey: "agent:main:dock:new",
            enabled: true,
            failureAlert: { after: 2 },
            payload: { toolsAllow: ["*"], kind: "agentTurn", message: currentReview() },
          }),
        ],
      ]);
    }
    expect(calls.some(([method]) => method === "chat.send")).toBe(false);
    expect(ui.announce).toHaveBeenCalledWith("Repaired Knowledge Consolidation and turned it on.");
  },
);

it("repairs an archived scribe by restoring its conversation and turning it on", async () => {
  const { render, ui, calls } = fixture({
    sessions: {
      "Scribe · Knowledge Consolidation": {
        key: "s-review",
        sessionId: "sid-review",
        displayName: "Scribe · Knowledge Consolidation",
        archived: true,
      },
    },
    jobs: [{ ...reviewJob, enabled: false }],
  });
  ui.s.scribe = "claim-consolidation";
  const view = await render();
  expect(view.querySelector(".scribe-chip-warn")?.textContent).toBe("Session unavailable");
  expect(buttonNamed(view, "Run now")).toBeUndefined();
  buttonNamed(view, "Repair").click();
  await vi.waitFor(() => expect(calls.at(-1)?.[0]).toBe("cron.update"));
  expect(calls.slice(-2)).toEqual([
    [
      "sessions.patch",
      { key: "s-review", agentId: "main", archived: false, expectedSessionId: "sid-review" },
    ],
    [
      "cron.update",
      { id: "job-review", patch: { enabled: true }, expectedConfigRevision: "rev-7" },
    ],
  ]);
  expect(calls.some(([method]) => method === "chat.send")).toBe(false);
});

it("repairs a scribe whose conversation is gone into a new one, replacing a turn's automation", async () => {
  const elsewhere = {
    ...reviewJob,
    id: "job-elsewhere",
    enabled: false,
    sessionKey: "s-gone",
    sessionTarget: "current",
    scheduledToolPolicy: { mode: "account" },
  };
  const { render, calls, ui, page } = fixture({ jobs: [elsewhere] });
  ui.s.scribe = "claim-consolidation";
  buttonNamed(await render(), "Repair…").click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.textContent).toContain(
    "Runs then use your model account, and Recent runs starts over.",
  );
  expect(calls.some(([method]) => method === "cron.remove")).toBe(false);
  buttonNamed(dialog, "Repair").click();
  await vi.waitFor(() => expect(calls.some(([method]) => method === "cron.add")).toBe(true));
  expect(calls.find(([method]) => method === "cron.remove")![1]).toEqual({
    id: "job-elsewhere",
    expectedConfigRevision: "rev-7",
  });
  expect(calls.find(([method]) => method === "cron.add")![1]).toMatchObject({
    sessionKey: "agent:main:dock:new",
    enabled: true,
  });
});

const userText = (content: string) => ({ role: "user", content });
const statusLine = (state: string, summary: string) => ({
  role: "assistant",
  content: `Done.\nScribe status: ${state} — ${summary}`,
});

it.each([
  { second: "daily-notes", automatic: undefined, edit: "unmarked" },
  { second: "lancedb", automatic: undefined, edit: "restored" },
  { second: "sessions", automatic: true, edit: "unchanged" },
  { second: "sessions", automatic: true, edit: "edited" },
  { second: "sessions", automatic: true, edit: "reset" },
  { second: "sessions", automatic: true, edit: "restored" },
  { second: "sessions", automatic: true, edit: "missing" },
  { second: "sessions", automatic: "true", edit: "unchanged" },
] as const)(
  "restarts MEMORY.md and $second with prior automatic=$automatic and prompt $edit",
  async ({ second, automatic, edit }) => {
    const label = "Scribe · Learn from Memory";
    const sources = ["memory-md", second] as const;
    const custom =
      edit === "restored"
        ? "Keep durable notebook decisions.\n".repeat(300) +
          "\nNever save phone numbers or home addresses."
        : "Review only the notebook naming decisions.\nPreserve uncertainty.";
    const metadata = {
      id: "memory-prompt",
      ...(edit !== "unmarked" && { knowledgeMemorySources: [...sources, "dreams"] }),
      ...(automatic !== undefined ? { knowledgeMemoryAutomatic: automatic } : {}),
      ...(automatic === true && (edit === "restored" || edit === "missing")
        ? { knowledgeMemoryInstructionsFromInput: true }
        : {}),
    };
    const originalText =
      edit === "missing"
        ? ""
        : edit === "restored"
          ? custom
          : setupPrompt(scribeSetup("memory", "once", { sources: ["memory-md"] }, "UTC"));
    const originalInput = {
      ...userText(edit === "restored" ? originalText.slice(0, 8_000) : originalText),
      idempotencyKey: "knowledge:scribe:memory:s-mem:first:user",
      __openclaw: {
        ...metadata,
        ...(edit === "restored" ? { truncated: true } : {}),
      },
    };
    const before = structuredClone(originalInput);
    const { render, ui, calls, create, page } = fixture({
      sessions: { [label]: { key: "s-mem", sessionId: "memory-session", displayName: label } },
      fullMessages: {
        "memory-prompt": {
          ok: true,
          message: {
            ...userText(originalText),
            idempotencyKey: originalInput.idempotencyKey,
            __openclaw: metadata,
          },
        },
      },
      history: {
        "s-mem": [
          originalInput,
          statusLine("failed", "Store was not writable"),
          userText("What went wrong?"),
        ],
      },
    });
    ui.s.scribe = "memory";
    const view = await render();
    expect(view.querySelector(".scribe-chip-warn")?.textContent).toBe("Failing");
    expect(buttonNamed(view, "Repair")).toBeUndefined();
    buttonNamed(view, "Start again…").click();
    const dialog = page.querySelector("dialog")!;
    expect(dialog.querySelector<HTMLInputElement>("#scribe-memory-saved")?.checked).toBe(
      second === "lancedb",
    );
    const history = dialog.querySelector<HTMLInputElement>("#scribe-memory-sessions");
    if (second === "sessions") {
      expect(history?.checked).toBe(true);
    }
    if (automatic === "true") {
      expect(dialog.querySelector("textarea")!.value).toBe("");
      expect(buttonNamed(dialog, "Copy to Knowledge").disabled).toBe(true);
      expect(calls.some(([method]) => method === "chat.message.get")).toBe(false);
      buttonNamed(dialog, "Use generated prompt").click();
    }
    if (automatic === undefined) {
      expect(dialog.querySelector("textarea")!.value).toBe(originalText);
      expect(dialog.textContent).toContain("Restored from your previous import");
    }
    if (edit === "unmarked") {
      expect(dialog.querySelector("input:checked")).toBeNull();
      expect(buttonNamed(dialog, "Copy to Knowledge").disabled).toBe(true);
      dialog.querySelector<HTMLInputElement>("#scribe-memory-md")!.click();
      dialog.querySelector<HTMLInputElement>("#scribe-memory-daily")!.click();
      expect(dialog.querySelector("textarea")!.value).toBe(originalText);
      const restored = dialog.querySelector("textarea")!;
      restored.value = `${originalText}\nOnly durable facts.`;
      restored.dispatchEvent(new Event("input"));
      expect(dialog.textContent).toContain("Edited by hand.");
      restored.value = originalText;
      restored.dispatchEvent(new Event("input"));
      expect(dialog.textContent).toContain("Restored from your previous import.");
    }
    if (edit === "restored") {
      expect(custom.length).toBeGreaterThan(8_000);
      expect(dialog.querySelector("textarea")!.value).toBe(custom);
      expect(calls.filter(([method]) => method === "chat.message.get")).toEqual([
        [
          "chat.message.get",
          {
            sessionKey: "s-mem",
            agentId: "main",
            sessionId: "memory-session",
            messageId: "memory-prompt",
          },
        ],
      ]);
      dialog.querySelector<HTMLInputElement>("#scribe-memory-daily")!.click();
      expect(dialog.querySelector("textarea")!.value).toBe(custom);
    }
    if (edit === "missing") {
      expect(dialog.querySelector("textarea")!.value).toBe("");
      expect(buttonNamed(dialog, "Copy to Knowledge").disabled).toBe(true);
    }
    if (automatic === true && edit === "unchanged") {
      expect(dialog.querySelector("textarea")!.value).not.toContain(
        "knowledge_memory_import_progress",
      );
    }
    if (edit === "edited" || edit === "reset" || edit === "missing") {
      const text = dialog.querySelector("textarea")!;
      text.value = custom;
      text.dispatchEvent(new Event("input"));
      if (edit === "reset") {
        buttonNamed(dialog, "Use generated prompt").click();
      }
    }
    buttonNamed(dialog, "Copy to Knowledge").click();
    await vi.waitFor(() => expect(calls.at(-1)?.[0]).toBe("chat.send"));
    expect(create).not.toHaveBeenCalled();
    const expectedSources =
      edit === "restored"
        ? second === "lancedb"
          ? (["memory-md", "lancedb", "daily-notes"] as const)
          : (["memory-md", "daily-notes", "sessions"] as const)
        : sources;
    expect(calls.at(-1)![1]).toEqual({
      sessionKey: "s-mem",
      agentId: "main",
      message:
        edit === "edited" || edit === "restored" || edit === "missing"
          ? custom
          : automatic === undefined
            ? originalText
            : automaticMemoryPrompt(),
      toolBindings: {
        knowledge_scribe: {
          kind: "memory",
          sources: expectedSources,
          automatic: true,
          ...(automatic === undefined ||
          edit === "edited" ||
          edit === "restored" ||
          edit === "missing"
            ? { instructionsFromInput: true }
            : {}),
        },
      },
      idempotencyKey: expect.stringMatching(/^knowledge:scribe:memory:s-mem:[0-9a-f-]{36}$/),
    });
    expect(originalInput).toEqual(before);
  },
);

it.each(["refused", "incomplete", "missing-id", "legacy-refused", "legacy-internal"] as const)(
  "does not resume with %s restored instructions",
  async (failure) => {
    const label = "Scribe · Learn from Memory";
    const metadata = {
      id: "marked-prompt",
      knowledgeMemorySources: ["memory-md", "sessions"],
      ...(!failure.startsWith("legacy-") && {
        knowledgeMemoryAutomatic: true,
        knowledgeMemoryInstructionsFromInput: true,
      }),
    };
    const { render, ui, page, calls } = fixture({
      sessions: { [label]: { key: "s-mem", sessionId: "memory-session", displayName: label } },
      history: {
        "s-mem": [
          {
            ...userText("Keep the visible prefix."),
            idempotencyKey: "knowledge:scribe:memory:s-mem:original:user",
            __openclaw: {
              ...metadata,
              id: failure === "missing-id" ? undefined : metadata.id,
              truncated: true,
            },
          },
          statusLine("failed", "Interrupted"),
        ],
      },
      fullMessages: {
        "marked-prompt": failure.endsWith("refused")
          ? new Error("Access denied")
          : {
              ok: true,
              message: {
                ...userText("Still incomplete."),
                ...(failure === "legacy-internal" && {
                  provenance: { kind: "internal_system", sourceTool: "restart" },
                }),
                __openclaw: {
                  ...metadata,
                  ...(failure === "incomplete" && { truncated: true }),
                },
              },
            },
      },
    });
    ui.s.scribe = "memory";
    buttonNamed(await render(), "Start again…").click();
    const dialog = page.querySelector("dialog")!;
    const edit = dialog.querySelector("textarea")!;
    expect(edit.value).toBe("");
    expect(buttonNamed(dialog, "Copy to Knowledge").disabled).toBe(true);
    expect(dialog.textContent).toContain("Couldn’t restore the complete prompt.");
    dialog.querySelector<HTMLInputElement>("#scribe-memory-daily")!.click();
    expect(edit.value).toBe("");
    expect(buttonNamed(dialog, "Copy to Knowledge").disabled).toBe(true);
    expect(calls.some(([method]) => method === "chat.send")).toBe(false);
    if (failure === "missing-id") {
      expect(calls.some(([method]) => method === "chat.message.get")).toBe(false);
    } else {
      expect(calls.filter(([method]) => method === "chat.message.get")).toEqual([
        [
          "chat.message.get",
          {
            sessionKey: "s-mem",
            agentId: "main",
            sessionId: "memory-session",
            messageId: "marked-prompt",
          },
        ],
      ]);
    }
    if (failure.endsWith("refused")) {
      edit.value = "Keep only decisions. Never save contact details.";
      edit.dispatchEvent(new Event("input"));
    } else {
      buttonNamed(dialog, "Use generated prompt").click();
    }
    buttonNamed(dialog, "Copy to Knowledge").click();
    await vi.waitFor(() => expect(calls.at(-1)?.[0]).toBe("chat.send"));
    expect(calls.at(-1)![1]?.message).toBe(
      failure.endsWith("refused")
        ? "Keep only decisions. Never save contact details."
        : automaticMemoryPrompt(),
    );
    const bindings = calls.at(-1)![1]?.toolBindings;
    expect(bindings).toEqual({
      knowledge_scribe: {
        kind: "memory",
        sources: ["memory-md", "daily-notes", "sessions"],
        automatic: true,
        ...(failure.endsWith("refused") ? { instructionsFromInput: true } : {}),
      },
    });
  },
);

it.each([false, true])("requires a new Memory choice (retired automatic=%s)", async (retired) => {
  const label = "Scribe · Learn from Memory";
  const text = setupPrompt(scribeSetup("memory", "once", defaultOptions("memory"), "UTC"));
  const { render, ui, page, calls } = fixture({
    sessions: {
      [label]: { key: "s-mem", sessionId: "retired-memory-session", displayName: label },
    },
    fullMessages: {
      "retired-prompt": {
        ok: true,
        message: {
          ...userText("Keep notebook decisions."),
          __openclaw: {
            id: "retired-prompt",
            knowledgeMemorySources: ["dreams"],
            knowledgeMemoryAutomatic: true,
            knowledgeMemoryInstructionsFromInput: true,
          },
        },
      },
    },
    history: {
      "s-mem": [
        retired
          ? {
              ...userText("Keep notebook decisions."),
              idempotencyKey: "knowledge:scribe:memory:s-mem:retired:user",
              __openclaw: {
                id: "retired-prompt",
                knowledgeMemorySources: ["dreams"],
                knowledgeMemoryAutomatic: true,
                knowledgeMemoryInstructionsFromInput: true,
              },
            }
          : userText(text),
        statusLine("failed", "Interrupted"),
      ],
    },
  });
  ui.s.scribe = "memory";
  buttonNamed(await render(), "Start again…").click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.querySelector("input:checked")).toBeNull();
  const edit = dialog.querySelector("textarea")!;
  if (retired) {
    expect(edit.value).toBe("Keep notebook decisions.");
    expect(dialog.querySelector("#scribe-memory-sessions")).not.toBeNull();
    expect(dialog.textContent).not.toContain("Dreaming diary");
    expect(buttonNamed(dialog, "Copy to Knowledge").disabled).toBe(true);
  }
  edit.value = "Please continue.";
  edit.dispatchEvent(new Event("input"));
  const submit = buttonNamed(dialog, "Copy to Knowledge");
  expect(submit.disabled).toBe(true);
  const daily = dialog.querySelector<HTMLInputElement>("#scribe-memory-daily")!;
  daily.click();
  expect(submit.disabled).toBe(false);
  daily.click();
  dialog.querySelector<HTMLInputElement>("#scribe-memory-md")!.click();
  submit.click();
  await vi.waitFor(() => expect(calls.at(-1)?.[0]).toBe("chat.send"));
  expect(calls.at(-1)![1]?.toolBindings).toEqual({
    knowledge_scribe: {
      kind: "memory",
      sources: ["memory-md"],
      automatic: true,
      instructionsFromInput: true,
    },
  });
});

it.each([
  { history: "empty", messages: [] },
  {
    history: "an old result",
    messages: [{ ...statusLine("done", "One file read."), timestamp: 1000 }],
  },
])("keeps Memory import controls when history shows $history", async ({ messages }) => {
  const label = "Scribe · Learn from Memory";
  const runId = "knowledge:scribe:memory:memory:attempt";
  const session = { key: "memory", displayName: label, status: "running", activeRunIds: [runId] };
  const { render, ui } = fixture({ sessions: { [label]: session }, history: { memory: messages } });
  ui.s.scribe = "memory";
  const active = await render();
  expect(active.querySelector(".scribe-status")?.textContent).toBe("Copying memories");
  expect(buttonNamed(active, "Stop").disabled).toBe(false);
  expect(buttonNamed(active, "Copy memories…")).toBeUndefined();
  Object.assign(session, { status: "killed", activeRunIds: [], lastRunId: runId, startedAt: 2000 });
  expect(buttonNamed(await render(), "Start again…").disabled).toBe(false);
});

it("keeps restarted import ownership separate from questions and cancelled retries", async () => {
  const label = "Scribe · Learn from Memory";
  const originalRunId = "knowledge:scribe:memory:memory:first";
  const runId = "resumed-execution";
  const continuation = { source: "restart", runId, sourceRunIds: [originalRunId] };
  const session = {
    key: "memory",
    displayName: label,
    status: "running",
    activeRunIds: [runId],
    lastRunId: runId,
  };
  const messages: unknown[] = [
    { ...userText("Read these files"), idempotencyKey: `${originalRunId}:user` },
  ];
  const pendingInputs: unknown[] = [];
  const world = {
    sessions: { [label]: session },
    history: { memory: messages },
    pendingInputs,
    olderHistory: undefined as { messages: unknown[]; olderCursor?: string } | undefined,
    continuation: continuation as typeof continuation | undefined,
    inFlightRun: { runId, startedAt: 2000 },
  };
  const { render, ui, calls } = fixture(world);
  ui.s.scribe = "memory";
  const active = await render();
  expect(active.querySelector(".scribe-status")?.textContent).toBe("Copying memories");
  buttonNamed(active, "Stop").click();
  await vi.waitFor(() =>
    expect(calls).toContainEqual(["chat.abort", expect.objectContaining({ runId })]),
  );
  messages.push({
    ...statusLine("done", "One file read."),
    timestamp: 3000,
    __openclaw: { runId, continuation },
  });
  world.continuation = undefined;
  Object.assign(session, { status: "done", activeRunIds: [] });
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  messages.push(userText("Explain that status line"), {
    ...statusLine("failed", "Quoted example only."),
    __openclaw: { runId: "unrelated-question" },
  });
  session.lastRunId = "unrelated-question";
  const detail = await render();
  expect(detail.querySelector(".scribe-status")?.textContent).toBe("Done");
  expect(detail.textContent).not.toContain("Quoted example only.");
  pendingInputs.push({
    runId: "knowledge:scribe:memory:memory:retry",
    state: "cancelled",
    endCause: "user-stop",
    acceptedAt: 4000,
    message: userText("Read these files again"),
  });
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Available");

  messages.splice(0, messages.length, {
    ...statusLine("done", "Unconfirmed report."),
    __openclaw: {
      runId: "missing-lineage",
      continuation: {
        source: "restart",
        runId: "missing-lineage",
        sourceRunIds: ["unseen-predecessor"],
      },
    },
  });
  pendingInputs.length = 0;
  world.olderHistory = { messages: [], olderCursor: "earlier" };
  const missing = await render();
  expect(missing.querySelector(".scribe-status")?.textContent).toBe("Available");
  expect(buttonNamed(missing, "Stop")).toBeUndefined();
  expect(calls).toContainEqual(["chat.history", expect.objectContaining({ cursor: "older" })]);
});

it("stops only the waiting Memory import from its notice", async () => {
  const label = "Scribe · Learn from Memory";
  const runId = "knowledge:scribe:memory:memory:attempt";
  const session = {
    key: "memory",
    sessionId: "memory-1",
    displayName: label,
    status: "running",
    activeRunIds: ["followup", runId],
  };
  const inFlightRun = { runId, startedAt: 1000 };
  const timeout = {
    role: "assistant",
    timestamp: 2000,
    stopReason: "aborted",
    errorMessage: "No response (first-event timeout).",
  };
  const start = userText("Import from Memory");
  const messages = [start, statusLine("done", "One file read."), start, timeout];
  const { render, ui, calls, load, request, invoke } = fixture({
    canAdmin: false,
    inFlightRun,
    sessions: { [label]: session },
    history: { memory: messages },
  });
  ui.s.scribe = "memory";
  const view = await render();
  expect(view.textContent).toContain("The assistant didn’t reply in time.");
  expect(view.textContent).toContain("Scribe reported: One file read.");
  expect(buttonNamed(view, "Start again…")).toBeUndefined();
  expect(buttonNamed(view, "Copy memories…")).toBeUndefined();
  const stop = buttonNamed(view, "Stop");
  expect(stop).toBeDefined();
  stop.click();
  expect(calls.at(-1)).toEqual([
    "chat.abort",
    { agentId: "main", sessionKey: session.key, runId, userInitiated: true },
  ]);
  await vi.waitFor(() => expect(load).toHaveBeenCalled());
  Object.assign(session, { status: "killed", activeRunIds: [], lastRunId: runId });
  const stopped = await render();
  expect(stopped.querySelector(".scribe-status")?.textContent).toBe("Stopped");
  expect(buttonNamed(stopped, "Start again…").disabled).toBe(false);
  messages.push(statusLine("done", "One file read."));
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  messages.push(statusLine("failed", "Store was not writable."));
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Failing");
  messages.splice(-2);
  Object.assign(inFlightRun, { runId: `${runId}-retry`, startedAt: 3000 });
  Object.assign(session, { status: "running", activeRunIds: [inFlightRun.runId] });
  const retry = await render();
  expect(retry.querySelector(".scribe-status")?.textContent).toBe("Copying memories");
  request.mockResolvedValueOnce({ ok: true, aborted: false, runIds: [] });
  buttonNamed(retry, "Stop").click();
  await flush();
  expect(ui.s.context.host.ui.showToast).toHaveBeenLastCalledWith({
    message: "Nothing was stopped. Open the session to see what happened.",
    severity: "info",
    placement: "action",
  });
  const failed = "Couldn’t stop copying memories. Try again or open the session.";
  const uncertain = "Open the session to check whether copying stopped.";
  for (const [error, message] of [
    [{ gatewayCode: "INVALID_REQUEST" }, failed],
    [{ requestSent: false }, failed],
    [{ gatewayCode: "UNAVAILABLE", details: { errorKind: "state_contention" } }, uncertain],
    [new Error("Disconnected"), uncertain],
  ] as const) {
    const pending = Promise.withResolvers<never>();
    const current = await render();
    request.mockClear().mockReturnValueOnce(pending.promise);
    load.mockClear();
    buttonNamed(current, "Stop").click();
    await render();
    pending.reject(error);
    await flush();
    expect(ui.s.context.host.ui.showToast).toHaveBeenLastCalledWith({
      message,
      severity: "error",
      placement: "action",
    });
    expect(request.mock.calls.filter(([method]) => method === "chat.abort")).toHaveLength(1);
    expect(load).toHaveBeenCalledTimes(1);
  }
  Object.assign(session, { status: "running", activeRunIds: ["question"], lastRunId: undefined });
  const question = { ...userText("What did you find?"), timestamp: 2000 };
  messages.push(statusLine("done", "One file read."), question, timeout);
  expect((await render()).textContent).not.toContain("Waiting for a reply");
  Object.assign(session, { status: "done", activeRunIds: [], lastRunId: "question" });
  const importTurn = { __openclaw: { runId: inFlightRun.runId }, timestamp: 4000 };
  messages.push({ ...statusLine("failed", "Store was not writable."), ...importTurn });
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Failing");
  invoke.mockResolvedValue({
    items: [{ id: "question", kind: "claim", at: new Date(3000).toISOString() }],
    nextBefore: null,
  });
  messages.push({ ...statusLine("done", "One file read."), ...importTurn });
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  expect(invoke).not.toHaveBeenCalled();
});

it("reports an interrupted Stop once on the replacement view without sending it again", async () => {
  const label = "Scribe · Learn from Memory";
  const runId = "knowledge:scribe:memory:memory:attempt";
  const session = { key: "memory", displayName: label, activeRunIds: [runId] };
  const world = { sessions: { [label]: session }, recoveryStorage: sessionStorage };
  const view = new AbortController();
  const first = fixture({ ...world, signal: view.signal });
  first.ui.s.scribe = "memory";
  const stop = Promise.withResolvers<never>();
  const card = await first.render();
  first.request.mockReturnValueOnce(stop.promise);
  buttonNamed(card, "Stop").click();
  const refreshed = await first.render();
  view.abort();
  stop.reject(new Error("Disconnected"));
  await flush();
  expect(first.ui.s.context.host.ui.showToast).not.toHaveBeenCalled();
  expect(buttonNamed(refreshed, "Stop").disabled).toBe(true);
  Object.assign(session, { activeRunIds: [], lastRunId: runId, status: "killed" });
  const next = fixture(world);
  await next.render();
  expect(next.ui.s.context.host.ui.showToast).toHaveBeenCalledTimes(1);
  next.ui.s.scribe = "memory";
  await next.render();
  expect(next.ui.s.context.host.ui.showToast).toHaveBeenCalledExactlyOnceWith({
    message: "Open the session to check whether copying stopped.",
    severity: "error",
    placement: "action",
  });
  expect(next.calls.some(([method]) => method === "chat.abort")).toBe(false);
});

it("keeps the latest import result through later questions until another import starts", async () => {
  const label = "Scribe · Learn from Memory";
  const session = { key: "memory", displayName: label, status: "done", lastRunId: "question" };
  const start = (attempt: string) => ({
    ...userText("Read these files"),
    __openclaw: { idempotencyKey: `knowledge:scribe:memory:memory:${attempt}:user` },
  });
  const question = userText("What did you find?");
  const report = { ...statusLine("done", "One file read."), timestamp: 1000 };
  const messages = [
    start("first"),
    report,
    question,
    { role: "assistant", content: "A greenhouse." },
  ];
  const { render, ui, calls } = fixture({
    sessions: { [label]: session },
    history: { memory: messages },
    olderHistory: { messages: [start("first")], olderCursor: "earlier" },
  });
  ui.s.scribe = "memory";
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  messages.pop();
  Object.assign(session, { status: "killed", startedAt: 2000 });
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  messages.shift();
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  expect(calls).toContainEqual(["chat.history", expect.objectContaining({ cursor: "older" })]);
  messages.push(start("retry"));
  Object.assign(session, {
    status: "running",
    activeRunIds: ["knowledge:scribe:memory:memory:retry"],
  });
  const retry = await render();
  expect(retry.querySelector(".scribe-status")?.textContent).toBe("Copying memories");
  expect(retry.textContent).toContain("One file read.");
  messages.pop();
  Object.assign(session, { status: "killed", activeRunIds: [] });
  Object.assign(report, { __openclaw: { runId: "knowledge:scribe:memory:memory:first" } });
  calls.length = 0;
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  const example = statusLine("failed", "Example only.");
  messages.unshift(start("first"));
  messages.push(example, question);
  const detail = await render();
  expect(detail.querySelector(".scribe-status")?.textContent).toBe("Done");
  expect(detail.textContent).not.toContain("Example only.");
  messages.pop();
  Object.assign(example, { timestamp: 1500 });
  session.lastRunId = "knowledge:scribe:memory:memory:retry";
  const stopped = await render();
  expect(stopped.querySelector(".scribe-status")?.textContent).toBe("Stopped");
  expect(stopped.textContent).toContain("One file read.");
  session.lastRunId = "question";
  messages.push(start("retry"), question);
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Available");
  expect(calls.some(([, params]) => params?.cursor === "older")).toBe(false);
});

it("keeps an untagged Memory result when a question quotes a failure", async () => {
  const label = "Scribe · Learn from Memory";
  const session = { key: "memory", displayName: label, lastRunId: "question" };
  const question = userText("Show an example of a failure.");
  const { ui, render } = fixture({
    sessions: { [label]: session },
    history: {
      memory: [
        userText("Import from Memory"),
        statusLine("done", "One file read."),
        question,
        statusLine("failed", "Example only."),
      ],
    },
  });
  ui.s.scribe = "memory";
  const detail = await render();
  expect(detail.querySelector(".scribe-status")?.textContent).toBe("Done");
  expect(detail.textContent).not.toContain("Example only.");
  Object.assign(question, { idempotencyKey: "question" });
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
});

it.each([0, 2, 3])("keeps the retry after a question with %i older messages", async (cut) => {
  const label = "Scribe · Learn from Memory";
  const session = { key: "memory", displayName: label, lastRunId: "question" };
  const retry = userText(
    setupPrompt(scribeSetup("memory", "once", defaultOptions("memory"), "UTC")),
  );
  const previous = [userText("Import from Memory"), statusLine("failed", "First attempt."), retry];
  const latest = [
    statusLine("done", "Retry finished."),
    { ...userText("What changed?"), idempotencyKey: "question" },
    { role: "assistant", content: "Nothing else." },
  ];
  const messages = [...previous, ...latest];
  const { ui, render } = fixture({
    sessions: { [label]: session },
    history: { memory: messages.slice(cut) },
    olderHistory: cut ? { messages: messages.slice(0, cut) } : undefined,
  });
  ui.s.scribe = "memory";
  const card = await render();
  expect(card.querySelector(".scribe-status")?.textContent).toBe("Done");
  expect(card.textContent).toContain("Retry finished.");
  retry.content = "Retry";
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(0);
  expect((await render()).textContent).toContain("First attempt.");
});

it("recognizes an untagged import prompt across a page boundary", async () => {
  const label = "Scribe · Learn from Memory";
  const session = { key: "memory", displayName: label, lastRunId: "question" };
  const question = { ...userText("What changed?"), idempotencyKey: "question" };
  const messages = [
    userText(setupPrompt(scribeSetup("memory", "once", defaultOptions("memory"), "UTC"))),
  ];
  const { ui, render } = fixture({
    sessions: { [label]: session },
    history: { memory: [statusLine("done", "One file read."), question] },
    olderHistory: { messages },
  });
  ui.s.scribe = "memory";
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  messages.push(userText("Show a status example."));
  expect((await render()).textContent).not.toContain("One file read.");
});

it.each(["failed", "done", "tagged"])("keeps a paged Memory retry result (%s)", async (kind) => {
  const label = "Scribe · Learn from Memory";
  const lastRunId = "knowledge:scribe:memory:memory:retry";
  const session = { key: "memory", sessionId: "s", displayName: label, lastRunId, status: "done" };
  const failed = kind === "failed";
  const report = { ...statusLine(failed ? "failed" : "done", "Retry result."), timestamp: 4000 };
  if (kind === "tagged") {
    Object.assign(report, { __openclaw: { runId: lastRunId } });
  }
  const { ui, render, invoke } = fixture({
    sessions: { [label]: session },
    history: { memory: [report] },
    olderHistory: {
      messages: [
        userText("Import"),
        statusLine("failed", "First attempt."),
        { ...userText("Retry"), timestamp: 2000 },
      ],
    },
  });
  invoke.mockResolvedValue({ items: [], nextBefore: null });
  ui.s.scribe = "memory";
  const card = await render();
  expect(card.querySelector(".scribe-status")?.textContent).toBe(failed ? "Failing" : "Done");
  expect(card.textContent).toContain(failed ? "Retry result." : "No saves found for this run");
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(failed ? 1 : 0);
});

it("keeps a completed retry report without guessing saves beyond the two pages", async () => {
  const label = "Scribe · Learn from Memory";
  const session = {
    key: "memory",
    sessionId: "s",
    displayName: label,
    status: "done",
    lastRunId: "knowledge:scribe:memory:memory:retry",
    startedAt: 2000,
  };
  const { ui, render, invoke, calls, request } = fixture({
    sessions: { [label]: session },
    history: { memory: [{ ...statusLine("done", "Retry finished."), timestamp: 4000 }] },
    olderHistory: { messages: [{ role: "toolResult" }], olderCursor: "earlier" },
  });
  ui.s.scribe = "memory";
  const card = await render();
  expect(card.querySelector(".scribe-status")?.textContent).toBe("Done");
  expect(card.textContent).toContain("Scribe reported: Retry finished.");
  expect(card.textContent).toContain("Couldn’t check what was saved");
  expect(invoke).not.toHaveBeenCalled();
  expect(calls.filter(([, params]) => params?.cursor)).toHaveLength(1);
  const answer = request.getMockImplementation()!;
  request.mockImplementation((method, params) =>
    params?.cursor ? Promise.reject(new Error("offline")) : answer(method, params),
  );
  expect((await render()).textContent).toContain("Scribe reported: Retry finished.");
  session.startedAt = 5000;
  expect((await render()).textContent).not.toContain("Retry finished.");
});

it("counts the Memory failure whose prompt is on the previous page", async () => {
  const label = "Scribe · Learn from Memory";
  const session = { key: "memory", displayName: label, lastRunId: "question" };
  const prompt = { ...userText("Import"), idempotencyKey: "knowledge:scribe:memory:memory:first" };
  const messages = [statusLine("failed", "Store was not writable."), userText("Why?")];
  const previous: unknown[] = [prompt];
  const { ui, render, calls, scribesTab } = fixture({
    sessions: { [label]: session },
    history: { memory: messages },
    olderHistory: { messages: previous, olderCursor: "earlier" },
  });
  const count = await countScribesOn(ui.s.context.host, "main");
  expect((await render()).textContent).toContain("Failing");
  expect(scribesTab.querySelector(".knowledge-tab-count")?.textContent).toBe("1");
  expect(count).toBe(1);
  expect(calls.filter(([, params]) => params?.cursor)).toHaveLength(2);
  previous.push(messages.shift());
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(1);
  expect((await render()).textContent).toContain("Store was not writable.");
  prompt.idempotencyKey = "question";
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(0);
});

it("excludes a completed Memory import from the count when stopped after its report", async () => {
  const label = "Scribe · Learn from Memory";
  const runId = "knowledge:scribe:memory:memory:first";
  const report = { ...statusLine("done", "Checked."), timestamp: 2000 };
  const session = {
    key: "memory",
    displayName: label,
    status: "killed",
    lastRunId: runId,
    startedAt: 1000,
  };
  const { ui, render, calls, scribesTab } = fixture({
    sessions: { [label]: session },
    history: { memory: [report] },
    olderHistory: { messages: [{ ...userText("Import"), idempotencyKey: runId }] },
  });
  const count = await countScribesOn(ui.s.context.host, "main");
  expect(buttonNamed(await render(), "Details")).toBeDefined();
  expect(scribesTab.querySelector(".knowledge-tab-count")).toBeNull();
  expect(count).toBe(0);
  session.startedAt = 3000;
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(1);
  expect(calls.filter(([, params]) => params?.cursor)).toHaveLength(2);
  Object.assign(session, { status: "failed", lastRunId: runId + "-retry" });
  ui.s.scribe = "memory";
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Failing");
  Object.assign(session, { status: "killed", lastRunId: runId, startedAt: undefined });
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(0);
  expect((await render()).querySelector(".scribe-status")?.textContent).toBe("Done");
  Object.assign(report, { __openclaw: { runId } });
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(0);
});

it("skips the older page when the completed result cannot change the count", async () => {
  const label = "Scribe · Learn from Memory";
  const lastRunId = "knowledge:scribe:memory:memory:first";
  const session = { key: "memory", displayName: label, lastRunId };
  const previous: unknown[] = [{ ...userText("Import"), idempotencyKey: lastRunId }];
  const { ui, render, calls, scribesTab } = fixture({
    sessions: { [label]: session },
    history: { memory: [statusLine("done", "Checked.")] },
    olderHistory: { messages: previous, olderCursor: "earlier" },
  });
  const olderReads = () =>
    calls.filter(([method, params]) => method === "chat.history" && params?.cursor).length;
  await countScribesOn(ui.s.context.host, "main");
  ui.s.scribe = "claim-consolidation";
  await render();
  expect(olderReads()).toBe(0);
  ui.s.scribe = "";
  await render();
  expect(olderReads()).toBe(1);
  session.lastRunId = "question";
  previous.push(statusLine("failed", "First attempt."), {
    ...userText("Show an example."),
    idempotencyKey: "question",
  });
  expect((await render()).textContent).toContain("Failing");
  expect(scribesTab.querySelector(".knowledge-tab-count")?.textContent).toBe("1");
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(1);
  expect(olderReads()).toBe(3);
});

it("targets only a confirmed running import when two are active", async () => {
  const label = "Scribe · Learn from Memory";
  const runId = "knowledge:scribe:memory:memory:running";
  const session = { key: "memory", displayName: label, activeRunIds: [runId + "-queued", runId] };
  const inFlightRun = { runId: runId + "-stale", startedAt: 1000 };
  const { ui, render, calls } = fixture({ sessions: { [label]: session }, inFlightRun });
  ui.s.scribe = "memory";
  expect(buttonNamed(await render(), "Stop")).toBeUndefined();
  inFlightRun.runId = runId;
  buttonNamed(await render(), "Stop").click();
  expect(calls.at(-1)).toEqual(["chat.abort", expect.objectContaining({ runId })]);
});

it("confirms stopping an import queued behind a running question", async () => {
  const label = "Scribe · Learn from Memory";
  const runId = "knowledge:scribe:memory:memory:queued";
  const instructions =
    "Keep durable notebook decisions.\n".repeat(300) +
    "\nNever save phone numbers or home addresses.";
  const messageId = "pending:queued-memory-input";
  const messages = [
    userText('Run the Knowledge scribe "Learn from Memory" once? What would failure look like?'),
  ];
  const session = {
    key: "memory",
    sessionId: "queued-memory-session",
    displayName: label,
    status: "running",
    activeRunIds: ["question", runId],
  };
  const sources = ["memory-md", "sessions"];
  const pendingInputs = [
    {
      runId,
      state: "queued",
      acceptedAt: 2000,
      message: {
        ...userText(instructions.slice(0, 8_000)),
        __openclaw: {
          id: messageId,
          truncated: true,
          knowledgeMemorySources: sources,
          knowledgeMemoryAutomatic: true,
          knowledgeMemoryInstructionsFromInput: true,
        },
      },
    },
  ];
  const { render, ui, calls, page, create } = fixture({
    sessions: { [label]: session },
    history: { memory: messages },
    pendingInputs,
    fullMessages: {
      [messageId]: {
        ok: true,
        message: {
          ...userText(instructions),
          __openclaw: {
            id: messageId,
            knowledgeMemorySources: sources,
            knowledgeMemoryAutomatic: true,
            knowledgeMemoryInstructionsFromInput: true,
          },
        },
      },
    },
    inFlightRun: { runId: "question", startedAt: 1000 },
  });
  ui.s.scribe = "memory";
  buttonNamed(await render(), "Stop").click();
  expect(calls.at(-1)).toEqual(["chat.abort", expect.objectContaining({ runId })]);
  await flush();
  expect(ui.s.context.host.ui.showToast).toHaveBeenCalledWith({
    message: "Stopped copying memories.",
    severity: "info",
    placement: "action",
  });
  session.activeRunIds = ["question"];
  Object.assign(pendingInputs[0]!, { state: "cancelled", endCause: "user-stop" });
  const view = await render();
  expect(view.querySelector(".scribe-status")?.textContent).toBe("Available");
  expect(buttonNamed(view, "Stop")).toBeUndefined();
  expect(buttonNamed(view, "Start again…").disabled).toBe(false);
  Object.assign(session, { status: "done", activeRunIds: [], lastRunId: "question" });
  expect(buttonNamed(await render(), "Start again…").disabled).toBe(false);
  messages.push(statusLine("failed", "Example only."));
  expect((await render()).textContent).not.toContain("Example only.");
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(0);
  messages.push(userText("What else?"), { role: "assistant", content: "Nothing else." });
  Object.assign(session, { lastRunId: "another-question" });
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(0);
  session.status = "failed";
  const failedQuestion = await render();
  expect(failedQuestion.querySelector(".scribe-status")?.textContent).toBe("Available");
  expect(buttonNamed(failedQuestion, "Start again…").disabled).toBe(false);
  buttonNamed(failedQuestion, "Start again…").click();
  expect(page.querySelector("textarea")!.value).toBe(instructions);
  buttonNamed(page.querySelector("dialog")!, "Copy to Knowledge").click();
  await vi.waitFor(() => expect(calls.at(-1)?.[0]).toBe("chat.send"));
  expect(calls.at(-1)![1]).toMatchObject({
    sessionKey: "memory",
    message: instructions,
    toolBindings: {
      knowledge_scribe: { kind: "memory", sources, automatic: true, instructionsFromInput: true },
    },
  });
  expect(create).not.toHaveBeenCalled();
});

it.each([true, false])("retains cancelled input (automatic=%s)", async (automatic) => {
  const label = "Scribe · Learn from Memory";
  const session = {
    key: "memory",
    sessionId: "cancelled-memory-session",
    displayName: label,
    activeRunIds: ["question"],
  };
  const runId = "knowledge:scribe:memory:memory:retry";
  const report = { ...statusLine("failed", "Store was not writable."), timestamp: 1000 };
  const prompt = {
    ...userText("Import"),
    idempotencyKey: "knowledge:scribe:memory:memory:first",
    timestamp: 500,
    __openclaw: { knowledgeMemorySources: ["memory-md"], knowledgeMemoryAutomatic: true },
  };
  const sources = automatic ? ["memory-md", "sessions"] : ["memory-md"];
  const custom = "Keep only notebook decisions.\nPreserve who said them.";
  const messageId = "pending:cancelled-memory-input";
  const metadata = {
    id: messageId,
    knowledgeMemorySources: sources,
    ...(automatic && {
      knowledgeMemoryAutomatic: true,
      knowledgeMemoryInstructionsFromInput: true,
    }),
  };
  const { ui, render, calls, page } = fixture({
    sessions: { [label]: session },
    fullMessages: {
      [messageId]: {
        ok: true,
        message: { ...userText(custom), timestamp: 2000, __openclaw: metadata },
      },
    },
    history: { memory: [prompt, report, userText("Why?")] },
    pendingInputs: [
      {
        id: "cancelled-memory-input",
        runId,
        state: "cancelled",
        acceptedAt: 2000,
        endCause: "user-stop",
        message: { ...userText(custom), timestamp: 2000, __openclaw: metadata },
      },
    ],
  });
  ui.s.scribe = "memory";
  const status = async () => (await render()).querySelector(".scribe-status")?.textContent;
  expect(await status()).toBe("Available");
  Object.assign(session, { activeRunIds: [], lastRunId: "question", status: "done" });
  expect(await status()).toBe("Available");
  Object.assign(session, { status: "failed" });
  expect(await status()).toBe("Available");
  ui.s.scribe = "";
  const details = buttonNamed(await render(), "Details");
  expect(details).toBeDefined();
  details.click();
  expect((await render()).textContent).toContain("Store was not writable.");
  report.timestamp = 3000;
  const failed = await render();
  expect(failed.querySelector(".scribe-status")?.textContent).toBe("Failing");
  expect(calls.filter(([method]) => method === "chat.history")).toHaveLength(6);
  buttonNamed(failed, "Start again…").click();
  const dialog = page.querySelector("dialog")!;
  if (automatic) {
    expect(dialog.querySelector<HTMLInputElement>("#scribe-memory-sessions")?.checked).toBe(true);
    expect(dialog.querySelector("textarea")!.value).toBe(custom);
  }
  buttonNamed(dialog, "Copy to Knowledge").click();
  await vi.waitFor(() => expect(calls.at(-1)?.[0]).toBe("chat.send"));
  expect(calls.at(-1)![1]?.toolBindings).toEqual({
    knowledge_scribe: {
      kind: "memory",
      sources,
      ...(automatic && { automatic: true, instructionsFromInput: true }),
    },
  });
  if (automatic) {
    expect(calls.at(-1)![1]?.message).toBe(custom);
  }
});

it("recovers a conversation whose start never arrived or whose once turn stopped", async () => {
  const memoryLabel = "Scribe · Learn from Memory";
  const reviewLabel = "Scribe · Knowledge Consolidation";
  const setup = scribeSetup("memory", "once", { sources: ["memory-md"] }, "UTC");
  const { render, ui, calls, create, page } = fixture({
    sessions: {
      [reviewLabel]: { key: "s-review-empty", displayName: reviewLabel },
      [memoryLabel]: { key: "s-mem-stopped", displayName: memoryLabel, status: "interrupted" },
    },
    history: {
      "s-mem-stopped": [
        {
          ...userText(setupPrompt(setup)),
          __openclaw: { knowledgeMemorySources: setup.options.sources },
        },
      ],
    },
  });
  const view = await render();
  buttonNamed(view, "Turn on…").click();
  buttonNamed(page.querySelector("dialog")!, "Turn on").click();
  await vi.waitFor(() => expect(calls.at(-1)?.[0]).toBe("cron.run"));
  expect(create).not.toHaveBeenCalled();
  expect(calls.find(([method]) => method === "cron.add")![1]!.sessionKey).toBe("s-review-empty");
  ui.s.scribe = "memory";
  const detail = await render();
  expect(detail.querySelector(".scribe-chip-warn")?.textContent).toBe("Failing");
  expect(buttonNamed(detail, "Repair")).toBeUndefined();
  buttonNamed(detail, "Start again…").click();
  const dialog = page.querySelector("dialog")!;
  const saved = dialog.querySelector<HTMLInputElement>("#scribe-memory-saved");
  expect(saved?.checked).toBe(false);
  saved!.click();
  buttonNamed(dialog, "Copy to Knowledge").click();
  await vi.waitFor(() =>
    expect(calls.at(-1)).toMatchObject([
      "chat.send",
      {
        sessionKey: "s-mem-stopped",
        toolBindings: { knowledge_scribe: { sources: ["memory-md", "lancedb"] } },
      },
    ]),
  );
  expect(create).not.toHaveBeenCalled();
});

it.each([
  [
    "ownerless",
    "Couldn’t start the run because OpenClaw couldn’t determine which agent should run this automation. Open Automations and select an agent for it.",
  ],
  [
    "invalid-spec",
    "OpenClaw couldn’t start the run with this automation’s current settings. Review its settings in Automations.",
  ],
])("shows recovery guidance for a %s Run now refusal", async (reason, copy) => {
  const { render, ui, request, load } = fixture({
    sessions: reviewSession,
    jobs: [reviewJob],
  });
  ui.s.scribe = "claim-consolidation";
  const view = await render();
  const answer = request.getMockImplementation()!;
  request.mockImplementation(async (method: string, params?: Record<string, unknown>) =>
    method === "cron.run" ? { ok: true, ran: false, reason } : answer(method, params),
  );
  buttonNamed(view, "Run now").click();
  await vi.waitFor(() => expect(view.querySelector(".knowledge-error")?.textContent).toBe(copy));
  expect(ui.announce).not.toHaveBeenCalledWith("Run requested for Knowledge Consolidation.");
  expect(load).not.toHaveBeenCalled();
});

const reviewAt = reviewJob.state.lastRunAtMs;
const nextReview = reviewAt + 200;
const receipt = {
  runId: "review",
  sessionKey: "s-review",
  sessionId: "sid",
  runAtMs: reviewAt,
  ts: reviewAt + 100,
  status: "ok",
  summary: "Scribe status: on — 9 claims written",
};
const child = { ...receipt, sessionKey: "agent:main:cron:job-review:run:sid" };
const nextRun = { ...child, runId: "next", runAtMs: nextReview, ts: nextReview + 100 };
const reviewWrites = (...offsets: number[]) => ({
  items: offsets.map((ms) => ({
    id: String(ms),
    kind: "claim",
    at: new Date(reviewAt + ms).toISOString(),
  })),
  nextBefore: null,
});
const source = { kind: "cron", jobId: reviewJob.id };
const turn = { startedAtMs: reviewAt + 10, endedAtMs: reviewAt + 50 };
const scheduled = {
  ...statusLine("on", "Filed"),
  timestamp: reviewAt + 75,
  openclawAutomation: { ...source, turn },
};
const later = {
  ...statusLine("failed", "Later"),
  timestamp: nextReview,
  openclawAutomation: source,
};
const statusText = (view: HTMLElement) => view.querySelector(".scribe-status")?.textContent;

function reviewHistory(runs?: unknown[], history?: Record<string, unknown[]>) {
  const state = { ...reviewJob.state, lastDurationMs: 100 };
  const job = { ...reviewJob, state, sessionKey: receipt.sessionKey, sessionTarget: "current" };
  const page = fixture({ sessions: reviewSession, jobs: [job], runs, history, canAdmin: false });
  page.ui.s.scribe = "claim-consolidation";
  page.invoke.mockResolvedValue(reviewWrites());
  return { job, ...page };
}

it("keeps the final failure over a successful summary as the run moves into older history", async () => {
  const failure = { ...scheduled, ...statusLine("failed", "Source offline") };
  const messages: unknown[] = [failure];
  const run = { ...receipt };
  const runs = [run];
  const { job, render, calls, request, ui } = reviewHistory(runs, { "s-review": messages });
  const view = await render();
  expect(statusText(view)).toContain("Failing · Recent runs: 1 of 1 failed");
  expect(view.querySelector(".scribe-run")?.textContent).toContain("Source offline");
  expect(calls.filter(([method]) => method === "cron.runs")).toHaveLength(1);

  const recent = { ...userText("Later"), timestamp: nextReview };
  messages.splice(0, 1, ...Array.from({ length: 100 }, () => recent));
  const answer = request.getMockImplementation()!;
  let readable = true;
  request.mockImplementation(async (method, params) => {
    if (method !== "cron.history" || params?.runId !== run.runId) {
      return answer(method, params);
    }
    if (!params?.cursor) {
      return { messages, nextCursor: "older" };
    }
    if (!readable || params.cursor !== "older") {
      throw new Error("Unavailable");
    }
    return { messages: [failure] };
  });
  request.mockClear();
  expect(await countScribesOn(ui.s.context.host, "main")).toBe(1);
  const reads = request.mock.calls.map(([method]) => method);
  expect(reads).not.toContain("cron.runs");
  expect(reads).not.toContain("chat.history");
  expect(reads).not.toContain("cron.history");

  runs.unshift({ ...nextRun });
  job.state.lastRunAtMs = nextReview;
  const newer = await render();
  expect(statusText(newer)).toMatch(/^On.*No saves found for this run.*1 of 2 recent runs failed/);
  expect(newer.querySelectorAll(".scribe-run")[1]?.textContent).toContain("Source offline");
  readable = false;
  run.summary = "Truncated";
  const incomplete = await render();
  expect(statusText(incomplete)).not.toContain("all succeeded");
  expect(incomplete.querySelectorAll(".scribe-run")[1]?.textContent).toContain("Unavailable");
});

it("orders manual replies against the scheduled turn and counts only its writes", async () => {
  const messages: unknown[] = [
    { ...userText("Check manually"), timestamp: reviewAt + 1 },
    { ...statusLine("failed", "Manual check"), timestamp: reviewAt + 5 },
    scheduled,
    later,
  ];
  const { render, invoke } = reviewHistory([{ ...receipt }], { "s-review": messages });
  invoke.mockResolvedValue(reviewWrites(5, 60));
  const view = await render();
  expect(statusText(view)).toContain("On · No saves found for this run");
  expect(view.textContent).toContain("Scribe reported: Filed");
  messages.length = 0;
  const fallback = await render();
  expect(statusText(fallback)).toContain("Couldn’t check what was saved");
  expect(fallback.textContent).toContain("Scribe reported: 9 claims written");
  expect(invoke).toHaveBeenCalledTimes(1);

  const warning = { ...statusLine("needs attention", "Check settings"), timestamp: reviewAt + 90 };
  messages.push(scheduled, { ...userText("Check again"), timestamp: reviewAt }, warning);
  expect(statusText(await render())).toContain("Needs attention");
  messages.splice(0, 2, { ...scheduled, openclawAutomation: source });
  messages.push({ ...userText("Any news?"), timestamp: nextReview });
  expect(statusText(await render())).toContain("Needs attention · Couldn’t check what was saved");
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("matches retained replies by job and time after retargeting", async () => {
  const run = { ...receipt, sessionKey: "s-old", summary: "Checked" };
  const messages: unknown[] = [
    { ...scheduled, content: "Checked" },
    { ...statusLine("failed", "Manual check"), timestamp: reviewAt + 80 },
    { ...later, timestamp: reviewAt + 90, openclawAutomation: { ...source, jobId: "other" } },
    later,
  ];
  const { render, invoke } = reviewHistory([run], { [run.runId]: messages });
  const unmatched = await render();
  expect(statusText(unmatched)).toBe("On");
  expect(unmatched.querySelector(".scribe-run")?.textContent).toContain("Unavailable");
  messages[0] = scheduled;
  invoke.mockResolvedValue(reviewWrites(5, 40, 60));
  expect(statusText(await render())).toContain("On · 1 claim saved");
});

it("keeps verified saves after a chat reset and shows a failed delivery in both views", async () => {
  const run = { ...receipt, summary: "Truncated", completionStatus: "succeeded" };
  const { job, ui, render, invoke } = reviewHistory([run], { [run.runId]: [scheduled, later] });
  invoke.mockResolvedValue(reviewWrites(5, 40, 60));
  expect(statusText(await render())).toContain("On · 1 claim saved");
  job.sessionTarget = reviewJob.sessionTarget;
  run.completionStatus = "failed";
  expect(statusText(await render())).toContain("Failing · 1 claim saved");
  ui.s.scribe = "";
  const list = await render();
  expect(list.querySelector(".scribe-row .scribe-chip-warn")?.textContent).toBe("Failing");
});

it("counts a quiet success over stale job errors without fetching an unpublished reply", async () => {
  const run = { ...receipt, summary: undefined, result: { outcome: "no_change" } };
  const runs: unknown[] = [run];
  const { job, render, calls } = reviewHistory(runs);
  job.state.lastRunStatus = "error";
  const view = await render();
  expect(statusText(view)).toMatch(/^On.*1 recent run, all succeeded/);
  expect(view.querySelector(".scribe-run")?.textContent).not.toContain("Unavailable");
  expect(calls.some(([method]) => method === "cron.history")).toBe(false);
  runs[0] = { ...run, status: undefined };
  expect(statusText(await render())).toMatch(/^Failing.*1 of 1 failed/);
});

it("keeps the settled run across cancellation but clears its details on a settled skip", async () => {
  const { job, render, invoke } = reviewHistory([
    { ts: nextReview + 100, runAtMs: nextReview, status: "skipped", completionStatus: "failed" },
    { ...child, usage: { total_tokens: 7000 } },
  ]);
  invoke.mockResolvedValue(reviewWrites(-1, 50, 101));
  const view = await render();
  expect(statusText(view)).toMatch(/^On.*1 claim saved.*1 of 2 recent runs failed/);
  expect(view.querySelectorAll(".scribe-run")).toHaveLength(2);
  expect(view.textContent).toContain("Scribe reported: 9 claims written");
  expect(view.textContent).toContain("7k tokens");
  job.state = { ...job.state, lastRunAtMs: nextReview, lastRunStatus: "skipped" };
  expect((await render()).textContent).not.toMatch(/1 claim saved|7k tokens/);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("keeps failed run-history reads distinct from an empty history and recovers on reopen", async () => {
  const manual = { ...statusLine("failed", "Manual check"), timestamp: reviewAt - 50 };
  const { job, render, request, calls, invoke } = reviewHistory(undefined, {
    "s-review": [
      { ...userText("Check manually"), timestamp: reviewAt - 100 },
      manual,
      scheduled,
      later,
    ],
  });
  job.sessionTarget = reviewJob.sessionTarget;
  invoke.mockResolvedValue(reviewWrites(40, 60));
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (method, params) => {
    if (method === "cron.runs") {
      throw new Error("History unavailable");
    }
    return original(method, params);
  });
  const failed = await render();
  expect(failed.querySelector(".scribe-history")?.textContent).toContain(
    "Couldn’t load recent runs.",
  );
  expect(failed.querySelector(".scribe-history")?.textContent).not.toContain(
    "No recent runs to show.",
  );
  expect(statusText(failed)).toContain("On · 1 claim saved");
  job.state.lastRunAtMs = nextReview + 100;
  expect(statusText(await render())).toBe("On");
  job.state.lastRunAtMs = reviewAt;
  job.state.lastRunStatus = "skipped";
  expect(statusText(await render())).not.toContain("claim saved");
  job.state.lastRunStatus = "ok";
  job.sessionTarget = "current";
  expect(statusText(await render())).toContain("On · 1 claim saved");
  request.mockImplementation(original);
  const reopened = await render();
  expect(reopened.querySelector(".scribe-history")?.textContent).toContain(
    "9 filed · 2 pages created",
  );
  expect(statusText(reopened)).toContain("On · 1 claim saved");
  expect(calls.some(([method]) => method === "cron.run")).toBe(false);
});

it("changes a scribe's schedule on its automation", async () => {
  const job = {
    ...reviewJob,
    sessionTarget: "current",
    sessionKey: "s-review",
    schedule: { kind: "cron", expr: "45 3 * * 0", tz: "America/Los_Angeles" },
    payload: { kind: "agentTurn", message: currentReview(), model: "provider/model" },
  };
  const { render, ui, calls, page } = fixture({ sessions: reviewSession, jobs: [job] });
  ui.s.scribe = "claim-consolidation";
  buttonNamed(await render(), "Change…").click();
  const dialog = page.querySelector("dialog")!;
  const save = buttonNamed(dialog, "Save schedule");
  expect(dialog.querySelector<HTMLInputElement>("input:checked")?.id).toBe(
    "scribe-schedule-45-3-0",
  );
  expect(save.disabled).toBe(true);
  dialog.querySelector<HTMLInputElement>("#scribe-schedule-45-3-")!.click();
  expect(dialog.textContent).toContain("New schedule: Daily, 3:45 AM · America/Los_Angeles.");
  save.click();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  expect(calls.filter(([method]) => method === "cron.update")).toEqual([
    [
      "cron.update",
      {
        id: "job-review",
        patch: {
          name: "Knowledge scribe · Knowledge Consolidation",
          sessionKey: "s-review",
          sessionTarget: "current",
          enabled: true,
          schedule: { kind: "cron", expr: "45 3 * * *", tz: "America/Los_Angeles" },
          payload: { kind: "agentTurn", message: currentReview("45 3 * * *") },
        },
        expectedConfigRevision: "rev-7",
      },
    ],
  ]);
  expect(calls.some(([method]) => method === "chat.send")).toBe(false);
  expect(ui.announce).toHaveBeenCalledWith("Knowledge Consolidation: schedule changed.");
});

const conversationsRun = (scope: "active" | "all") =>
  runPrompt(
    scribeSetup("conversations", "ongoing", { ...defaultOptions("conversations"), scope }, "UTC"),
  );
const conversations = {
  id: "conversations",
  label: "conversations",
  schedule: { kind: "cron", expr: "0 4 * * *", tz: "America/Los_Angeles" },
} as const;

function settingsFixture(
  {
    id,
    label,
    schedule,
  }: { id: string; label: string; schedule: { kind: string; expr: string; tz: string } },
  message: string,
  extra = {},
) {
  const displayName = `Scribe · Learn from ${label}`;
  const sessionKey = `s-${id}`;
  const job = {
    ...reviewJob,
    id: `job-${id}`,
    declarationKey: `knowledge:scribe:${id}`,
    sessionTarget: "current",
    sessionKey,
    schedule: { ...schedule },
    payload: { kind: "agentTurn", message },
    ...extra,
  };
  const host = fixture({
    sessions: { [displayName]: { key: sessionKey, displayName } },
    jobs: [job],
  });
  host.ui.s.scribe = id;
  const update = (next: string) => [
    "cron.update",
    {
      id: `job-${id}`,
      patch: {
        name: `Knowledge scribe · Learn from ${label}`,
        sessionKey,
        sessionTarget: "current",
        enabled: true,
        schedule: { ...schedule },
        payload: { kind: "agentTurn", message: next },
      },
      expectedConfigRevision: "rev-7",
    },
  ];
  return { ...host, update };
}

const mailRun = (sent: boolean) =>
  runPrompt(scribeSetup("mail", "ongoing", { ...defaultOptions("mail"), sent }, "UTC"));
const notionRun = (coverage: "edited" | "created") =>
  runPrompt(scribeSetup("notion", "ongoing", { ...defaultOptions("notion"), coverage }, "UTC"));

it.each([
  {
    ...conversations,
    before: conversationsRun("active"),
    after: conversationsRun("all"),
    summary: "Active conversations",
    checked: "scribe-which-active",
    change: "scribe-which-all",
  },
  {
    id: "mail",
    label: "Mail",
    schedule: { kind: "cron", expr: "0 8,12,16 * * 1-5", tz: "UTC" },
    before: mailRun(true),
    after: mailRun(false),
    summary: "Mail you received and sent",
    checked: "scribe-mail-sent",
    change: "scribe-mail-sent",
  },
  {
    id: "notion",
    label: "Notion",
    schedule: { kind: "cron", expr: "0 6 * * *", tz: "UTC" },
    before: notionRun("edited"),
    after: notionRun("created"),
    summary: "Pages you edited (Business or Enterprise plan)",
    checked: "scribe-notion-edited",
    change: "scribe-notion-created",
  },
] as const)("changes $id settings on the existing automation", async (scenario) => {
  const { id, before, after, summary, checked, change } = scenario;
  const { render, ui, calls, page, update } = settingsFixture(scenario, before);
  const view = await render();
  expect(view.textContent).toContain(`Settings${summary}Change…`);
  view.querySelector<HTMLButtonElement>('button[aria-label="Change settings"]')!.click();
  const dialog = page.querySelector("dialog")!;
  const save = buttonNamed(dialog, "Save settings");
  expect(dialog.querySelector<HTMLInputElement>("input:checked")?.id).toBe(checked);
  const choice = dialog.querySelector<HTMLInputElement>(`#${change}`)!;
  if (id === "notion") {
    expect(choice.checked).toBe(false);
  }
  expect(save.disabled).toBe(true);
  choice.click();
  expect(save.disabled).toBe(false);
  save.click();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  const writes = calls.filter(
    ([method]) => method.startsWith("cron.") && method !== "cron.list" && method !== "cron.runs",
  );
  expect(writes).toEqual([update(after)]);
  if (id === "conversations") {
    expect(ui.announce).toHaveBeenCalledWith("Learn from conversations: settings changed.");
  }
});

it("offers a reset instead of settings for a run message edited by hand", async () => {
  const edited = `${conversationsRun("all")}\nSkip work chats.`;
  const { render, calls, page, update } = settingsFixture(conversations, edited);
  const view = await render();
  expect(view.textContent).toContain("Run message edited by hand, so its settings can't be read");
  expect(view.querySelector('button[aria-label="Change settings"]')).toBeNull();
  view.querySelector<HTMLButtonElement>('button[aria-label="Reset run message"]')!.click();
  const dialog = page.querySelector("dialog")!;
  expect(dialog.textContent).toContain("− Skip work chats.");
  buttonNamed(dialog, "Reset").click();
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  expect(calls.filter(([method]) => method === "cron.update")).toEqual([
    update(conversationsRun("active")),
  ]);
});

it("asks for the upgrade before changing a turn-created scribe's settings", async () => {
  const { render, calls } = settingsFixture(conversations, conversationsRun("active"), {
    scheduledToolPolicy: { mode: "account" },
  });
  const view = await render();
  expect(view.textContent).toContain("SettingsUpgrade the automation to change its settings here");
  expect(view.querySelector('button[aria-label="Change settings"]')).toBeNull();
  expect(view.querySelector('button[aria-label="Reset run message"]')).toBeNull();
  expect(calls.some(([method]) => method === "cron.update" || method === "cron.remove")).toBe(
    false,
  );
});

it.each([
  ["Learn from Memory", "Copy memories…", "Copy to Knowledge", "knowledge_memory_import_progress"],
  ["Learn from chat history", "Set up…", "Start", "skills_read"],
  ["Knowledge Consolidation", "Turn on…", "Turn on", "skills_read"],
])("does not start %s without its required tools", async (title, setup, start, missing) => {
  const { render, page, calls, create } = fixture({ missingTools: [missing] });
  const view = await render();
  const row = [...view.querySelectorAll(".scribe-row")].find((node) =>
    node.textContent?.includes(title),
  )!;
  buttonNamed(row, setup).click();
  const dialog = page.querySelector("dialog")!;
  buttonNamed(dialog, start).click();
  await flush();
  expect(calls.filter(([method]) => method === "chat.send" || method === "cron.add")).toEqual([]);
  expect(create).not.toHaveBeenCalled();
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain(missing);
});
