import fs from "node:fs/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { listWorkshopChanges } from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as drafts from "./drafts.js";
import * as library from "./library.js";
import { setWorkshopRuntime } from "./runtime.js";
import * as skillsRoot from "./skills-root.js";
import { useWorkshopPluginScope } from "./test-support.js";
import { registerSkillWorkshopTool } from "./tool-factory.js";
import { createSkillWorkshopTool, type SkillWorkshopToolOptions } from "./tool.js";

const { run, scoped } = useWorkshopPluginScope();
const { listWorkshopArchive } = scoped(library);
const { resolveWorkshopDraftsDir } = scoped(skillsRoot);
let runtimeConfig: OpenClawConfig = {};
const recordUsed = vi.fn<PluginRuntime["skills"]["recordUsed"]>(() => true);
const setRuntimeConfigSnapshot = (config: OpenClawConfig) => {
  runtimeConfig = config;
};
const workshopPluginConfig = (settings: Record<string, unknown>): OpenClawConfig => ({
  plugins: { entries: { "skill-workshop": { config: settings } } },
});

let state: OpenClawTestState;

beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only" });
  setRuntimeConfigSnapshot({});
  recordUsed.mockClear();
  run(() =>
    setWorkshopRuntime({
      config: { current: () => runtimeConfig },
      skills: { recordUsed },
    } as unknown as PluginRuntime),
  );
  await workshop()("create", {
    content: "---\nname: deploy\ndescription: Deploy staging\n---\n\n1. Run make deploy.\n",
  });
});

afterEach(async () => {
  await state.cleanup();
});

const patch = { old_text: "make deploy", new_text: "make ship" };
const supportFile = { file_path: "references/old.md", content: "stale notes\n" };

function workshop(options: Omit<SkillWorkshopToolOptions, "config" | "agentId"> = {}) {
  const tool = run(() => createSkillWorkshopTool({ config: {}, agentId: "main", ...options }));
  return async (action: string, params: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const result = await run(() =>
      tool.execute(action, { action, name: "deploy", ...params }, signal),
    );
    return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  };
}

describe("skill_workshop", () => {
  it("describes user-owned skill edits and undo when the tool is discovered", () => {
    const tool = run(() => createSkillWorkshopTool({ config: {}, agentId: "main" }));
    expect(tool.description).toContain("ordinary files: edit them directly when asked");
    expect(tool.description).toContain("never through skill_workshop");
    expect(tool.description).toContain("Undo right after a 💾 Learned notice");
    expect(tool.description).toContain("archive it if the notice says it was created");
  });

  it("requires viewing an existing skill before a background run edits or archives it", async () => {
    const tool = workshop({ runId: "review-run", reviewOf: "agent:main:main" });

    await expect(tool("patch", patch)).rejects.toThrow("View it first");
    await tool("view");
    const retried = workshop({
      sessionKey: "agent:main:internal-session-effects:skill-workshop-review_1",
      runId: "review-run",
      reviewOf: "agent:main:telegram:direct:42",
    });
    await retried("patch", { ...patch, reason: "renamed target" });
    await expect(retried("archive")).rejects.toThrow(/archive needs absorbed_into .* or a reason/);

    expect(recordUsed).not.toHaveBeenCalled();
    expect(await listWorkshopChanges("main", { runId: "review-run" })).toMatchObject([
      {
        action: "patch",
        actor: "review",
        summary: "renamed target",
        sessionKey: "agent:main:telegram:direct:42",
      },
    ]);
  });

  it("gates remove_file behind a prior view in background runs", async () => {
    await workshop()("write_file", supportFile);
    const tool = workshop({ runId: "review-remove-run", reviewOf: "agent:main:main" });
    const remove = { file_path: supportFile.file_path };
    await expect(tool("remove_file", remove)).rejects.toThrow("View it first");
    const [entry] = await listWorkshopArchive({}, "main");
    await tool("view", { version: entry?.versions[0]?.id });
    await expect(tool("remove_file", remove)).rejects.toThrow("View it first");
    await tool("view");
    expect(await tool("remove_file", remove)).toContain('Updated "deploy"');
  });

  it("does not write once the invoking run is aborted", async () => {
    const aborted = AbortSignal.abort(new Error("run aborted"));
    await expect(workshop()("patch", patch, aborted)).rejects.toThrow("run aborted");
    expect(await listWorkshopChanges("main", {})).toHaveLength(1);
  });
  it("removes one support file as an undoable change and never removes SKILL.md", async () => {
    const tool = workshop({ runId: "fg-run" });
    await tool("write_file", supportFile);

    await expect(tool("remove_file", { file_path: "SKILL.md" })).rejects.toThrow(
      "SKILL.md cannot be removed. Archive the skill",
    );
    await expect(tool("remove_file", { file_path: "references/nope.md" })).rejects.toThrow(
      "references/nope.md does not exist",
    );

    await tool("remove_file", { file_path: supportFile.file_path });
    expect(await tool("view")).not.toContain("references/old.md");
    expect(recordUsed.mock.calls).toEqual([
      [expect.objectContaining({ skillName: "deploy", skillSource: "workspace" })],
    ]);

    await tool("restore");
    expect(await tool("view", { file_path: supportFile.file_path })).toContain("stale notes\n");
    expect((await listWorkshopChanges("main", { runId: "fg-run" })).map((c) => c.action)).toEqual([
      "restore",
      "remove_file",
      "write_file",
    ]);
  });
  it("saves a background review's change as a draft in propose mode and leaves skills unchanged", async () => {
    setRuntimeConfigSnapshot(workshopPluginConfig({ autonomous: { mode: "propose" } }));
    const review = workshop({ runId: "propose-run", reviewOf: "agent:main:main" });
    await review("view");
    await expect(review("patch", patch)).rejects.toThrow(
      "Learning is in propose mode; save this change with action=draft instead.",
    );
    const drafted = await review("draft", {
      content: "---\nname: deploy\ndescription: Deploy staging\n---\n\n1. Run make ship.\n",
      reason: "target was renamed",
    });
    const id = /Saved draft (\S+) for "deploy"/.exec(drafted)?.[1];
    expect(id).toBeDefined();
    await expect(review("discard", { draft: id })).rejects.toThrow(
      "Background reviews may not discard drafts.",
    );
    expect(await review("view")).toContain("1. Run make deploy.");
    expect(await listWorkshopChanges("main", { runId: "propose-run" })).toEqual([]);

    const foreground = workshop();
    expect(await foreground("list")).toContain(`- ${id} (deploy): target was renamed`);
    expect(await foreground("view", { draft: id })).toContain("1. Run make ship.");
    expect(await foreground("discard", { draft: id })).toBe(`Discarded draft ${id}.`);
    expect(await foreground("list")).not.toContain("Drafts waiting");
  });

  it("stops draft saves and discards whose run is aborted while they prepare", async () => {
    const content = "---\nname: deploy\ndescription: Deploy staging\n---\n\n1. Run make ship.\n";
    const draftsDir = resolveWorkshopDraftsDir({}, "main");
    const draftIds = async () =>
      (await fs.readdir(draftsDir).catch(() => [] as string[])).toSorted((a, b) =>
        a.localeCompare(b),
      );

    const saving = new AbortController();
    const save = workshop()("draft", { content }, saving.signal);
    saving.abort(new Error("run aborted"));
    await expect(save).rejects.toThrow("run aborted");
    expect(await draftIds()).toEqual([]);

    const id = /Saved draft (\S+) for/.exec(await workshop()("draft", { content }))?.[1];
    const discarding = new AbortController();
    const discard = workshop()("discard", { draft: id }, discarding.signal);
    discarding.abort(new Error("run aborted"));
    await expect(discard).rejects.toThrow("run aborted");
    expect(await draftIds()).toEqual([id]);
  });

  it("shows the other learned skills on create so the agent can merge duplicates", async () => {
    const result = await workshop()("create", {
      name: "staging-deploy",
      content: "---\nname: staging-deploy\ndescription: Deploy to staging\n---\n\n1. Run it.\n",
    });
    expect(result).toContain('Created "staging-deploy"');
    expect(result).toContain("- deploy: Deploy staging");
    expect(result).not.toContain("- staging-deploy:");
  });

  it("registers skill_workshop as read-only for subagent, cron, and hook runs while allowing primary, account-named DM, ACP, and Workshop review runs", async () => {
    const registerTool = vi.fn<OpenClawPluginApi["registerTool"]>();
    const api = createTestPluginApi({ id: "skill-workshop", registerTool });
    registerSkillWorkshopTool(api);
    const registered = registerTool.mock.calls[0]?.[0] as OpenClawPluginToolFactory<2> | undefined;
    expect(registered?.contextVersion).toBe(2);

    const callFactory = (ctx: Partial<OpenClawPluginToolContext<2>>) => {
      const tool = run(() =>
        registered!.create({
          config: runtimeConfig,
          agentId: "main",
          assertInvocationCurrent: () => {},
          ...ctx,
        }),
      );
      if (!tool || Array.isArray(tool)) {
        throw new Error("Expected a single skill_workshop tool instance");
      }
      return async (action: string, params: Record<string, unknown> = {}) => {
        const result = await run(() =>
          tool.execute("call-1", {
            action,
            ...(action === "list" ? {} : { name: "deploy" }),
            ...params,
          }),
        );
        return (result.content as Array<{ text?: string }>)[0]?.text ?? "";
      };
    };

    for (const [ctx, label] of [
      [{ sessionKey: "agent:main:subagent:child-1" }, "subagent"],
      [{ sessionKey: "agent:main:cron:job-1:run:run-1" }, "cron"],
      [{ sessionKey: "agent:main:main", scheduledRun: true, runTrigger: "cron" }, "cron"],
      [{ sessionKey: "agent:main:hook:webhook-1" }, "hook"],
      [{ sessionKey: "agent:main:main", scheduledRun: true, runTrigger: "event" }, "hook"],
    ] as const) {
      const restricted = callFactory(ctx);
      expect(await restricted("list")).toContain("- deploy:");
      expect(await restricted("view")).toContain("1. Run make deploy.");
      await expect(restricted("patch", patch)).rejects.toThrow(`not ${label} runs`);
      await expect(restricted("archive", { reason: "cleanup" })).rejects.toThrow(
        `not ${label} runs`,
      );
    }

    const dmAccountNamedSubagent = callFactory({
      sessionKey: "agent:main:telegram:subagent:direct:123",
      runTrigger: "user",
    });
    expect(
      await dmAccountNamedSubagent("patch", { old_text: "make deploy", new_text: "make dm-ship" }),
    ).toContain('Patched "deploy"');

    const acpTool = callFactory({ sessionKey: "agent:main:acp:live-1" });
    expect(
      await acpTool("patch", { old_text: "make dm-ship", new_text: "make acp-ship" }),
    ).toContain('Patched "deploy"');

    const workshopReview = callFactory({
      sessionKey: "agent:main:main",
      scheduledRun: true,
      backgroundRun: { sourceSessionKey: "agent:main:main", ownerPluginId: "skill-workshop" },
    });
    expect(await workshopReview("view")).toContain("make acp-ship");
    expect(
      await workshopReview("patch", { old_text: "make acp-ship", new_text: "make reviewed-ship" }),
    ).toContain('Patched "deploy"');
  });
});

describe("Workshop draft revisions", () => {
  const { applyWorkshopDraft, listWorkshopDrafts } = scoped(drafts);
  const ctx = { config: {}, agentId: "main", actor: "user" as const };
  const content = "---\nname: deploy\ndescription: Deploy staging\n---\n\n1. Run make ship.\n";
  async function save(runId: string, proposal = content) {
    await workshop({ runId })("draft", { content: proposal });
    const [draft] = await listWorkshopDrafts({}, "main");
    if (!draft) {
      throw new Error("Expected a draft");
    }
    return draft.id;
  }

  it.each(["patch", "write_file"])("uses the result of %s, not the previous view", async (edit) => {
    const runId = "own-" + edit;
    const tool = workshop({ runId });
    await tool("view");
    await tool(edit, edit === "patch" ? patch : { file_path: "SKILL.md", content });
    await applyWorkshopDraft(ctx, await save(runId, content + "Check it.\n"));
    expect(await tool("view")).toContain("Check it.");
  });

  it("keeps a later restore even when it matches the agent's first view", async () => {
    const tool = workshop({ runId: "external-restore" });
    await tool("view");
    await tool("patch", patch);
    const id = await save("external-restore", content + "Check it.\n");
    await workshop()("restore");
    await expect(applyWorkshopDraft(ctx, id)).rejects.toThrow("save a new draft");
    expect(await workshop()("view")).toContain("make deploy");
    expect(await listWorkshopDrafts({}, "main")).toMatchObject([{ id }]);
  });

  it("applies a draft of the earlier edit after the same agent restores the original", async () => {
    const tool = workshop({ runId: "own-restore" });
    await tool("patch", patch);
    await tool("view");
    await tool("restore");
    expect(await applyWorkshopDraft(ctx, await save("own-restore"))).toHaveLength(1);
    expect(await tool("view")).toContain("make ship");
  });

  it("does not replace an observed revision with another editor's text at save", async () => {
    await workshop({ runId: "seen" })("view");
    await workshop()("patch", patch);
    await expect(applyWorkshopDraft(ctx, await save("seen", content + "Later.\n"))).rejects.toThrow(
      "discard this draft",
    );
  });

  it("keeps a skill recreated by someone else after this run archived it", async () => {
    const tool = workshop({ runId: "other-recreate" });
    await tool("view");
    await tool("archive");
    const replacement = content + "New instructions.\n";
    await workshop()("create", { content: replacement });
    const id = await save("other-recreate");
    await expect(applyWorkshopDraft(ctx, id)).rejects.toThrow("changed");
    expect(await workshop()("view")).toContain("New instructions.");
    expect(await listWorkshopDrafts({}, "main")).toMatchObject([{ id }]);
  });

  it("forgets archived text and tracks a new creation by the same agent", async () => {
    const tool = workshop({ runId: "recreate" });
    await tool("view");
    await tool("archive");
    await tool("create", { content });
    await workshop()("patch", { old_text: "make ship", new_text: "make deploy" });
    await expect(applyWorkshopDraft(ctx, await save("recreate"))).rejects.toThrow("changed");
  });
});
