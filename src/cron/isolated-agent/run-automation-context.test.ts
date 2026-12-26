import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeCronJob } from "../delivery.test-helpers.js";
import { stampSkillReferenceSemantics } from "../skill-reference-semantics.js";
import type { CronStoredJob } from "../types.js";
import { prepareCronAutomationPrompt } from "./run-automation-context.js";

const manualSkill = {
  name: "manual_skill",
  skillName: "manual-skill",
  description: "Manual only",
  modelVisible: false,
  skillFile: "/workspace/skills/manual-skill/SKILL.md",
};
const normalSkill = {
  name: "normal_skill",
  skillName: "normal-skill",
  description: "Normal",
  skillFile: "/workspace/skills/normal-skill/SKILL.md",
};
const hiddenSkill = {
  name: "hidden_skill",
  skillName: "hidden-skill",
  description: "Not allowlisted",
  modelVisible: false,
  skillFile: "/workspace/skills/hidden-skill/SKILL.md",
};

const prepareSkillCommandsMock = vi.hoisted(() => vi.fn());
const skillFilterMock = vi.hoisted(() => vi.fn());

// mock-isolation: discovery inputs only; production helper/candidate/dual-catalog run real.
vi.mock("../../skills/discovery/command-specs.js", () => ({
  buildWorkspaceSkillCommandSpecs: vi.fn(() => []),
  prepareWorkspaceSkillCommandSpecs: prepareSkillCommandsMock,
}));

// mock-isolation: allowlist resolution covered by filter tests; supplies helper's filter.
vi.mock("../../skills/discovery/agent-filter.js", () => ({
  resolveEffectiveAgentSkillFilter: skillFilterMock,
}));

// mock-isolation: remote skill connections need live nodes; expansion never reads them.
vi.mock("../../skills/runtime/remote-skills.js", () => ({
  prepareRemoteSkillConnections: vi.fn(async () => {}),
}));

// mock-isolation: scratch state is covered by scratch-store tests; here it only adds filesystem state.
vi.mock("../scratch-read.js", () => ({
  readCronScratchSnapshot: vi.fn(async () => undefined),
}));

// mock-isolation: conversation context shape is covered by run-current-context tests.
vi.mock("./run-current-context.js", () => ({
  buildCurrentConversationContextBlock: vi.fn(
    async () => "Conversation context mentions $manual-skill literally.",
  ),
}));

function makeJob(
  message: string,
  sessionTarget: CronStoredJob["sessionTarget"] = "isolated",
  savedMessage: string = message,
): CronStoredJob {
  return {
    ...makeCronJob({
      name: "Daily",
      sessionTarget,
      payload: { kind: "agentTurn", message },
    }),
    skillReferenceSemantics: stampSkillReferenceSemantics(savedMessage),
  };
}

function prepare(
  message: string,
  overrides: Partial<Parameters<typeof prepareCronAutomationPrompt>[0]> = {},
) {
  return prepareCronAutomationPrompt({
    cfg: {},
    job: makeJob(message),
    agentId: "main",
    runSessionKey: "agent:main:cron:job-1",
    message,
    storePath: "/tmp/sessions.json",
    cronStorePath: "/tmp/jobs.json",
    assertCurrent: () => {},
    baseSessionKey: "agent:main:main",
    formattedTime: "2026-12-22T09:00:00Z",
    timeLine: "Current time: 2026-12-22",
    workspaceDir: "/workspace",
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  skillFilterMock.mockReturnValue(["manual-skill", "normal-skill"]);
  prepareSkillCommandsMock.mockImplementation(
    async (_workspaceDir: string, options: { includeAllowlistHidden?: boolean }) =>
      options.includeAllowlistHidden
        ? [manualSkill, normalSkill, hiddenSkill]
        : [manualSkill, normalSkill],
  );
});

describe("prepareCronAutomationPrompt explicit skill references", () => {
  it("expands an explicit manual-only skill reference with its SKILL.md path", async () => {
    const { commandBody } = await prepare("Run $manual-skill now.");
    expect(commandBody).toContain(
      "Use the following explicitly referenced skills for this request. Read each skill's SKILL.md before acting:\n" +
        "- manual-skill (SKILL.md: /workspace/skills/manual-skill/SKILL.md)",
    );
    expect(commandBody).toContain("User request:\nRun $manual-skill now.");
  });

  it("expands a normal skill reference by name only", async () => {
    const { commandBody } = await prepare("Run $normal-skill now.");
    expect(commandBody).toContain("- normal-skill\n");
    expect(commandBody).not.toContain("normal-skill (SKILL.md:");
  });

  it("deduplicates repeated references", async () => {
    const { commandBody } = await prepare("$manual-skill then $manual-skill again");
    expect(commandBody.match(/^- manual-skill \(SKILL\.md:/gmu)).toHaveLength(1);
  });

  it("expands a leading slash skill invocation", async () => {
    const { commandBody } = await prepare("/manual_skill do it");
    expect(commandBody).toContain(
      "- manual-skill (SKILL.md: /workspace/skills/manual-skill/SKILL.md)",
    );
  });

  it("rejects a skill outside the agent allowlist instead of silently skipping it", async () => {
    await expect(prepare("Run $hidden-skill now.")).rejects.toThrow(
      'Skill "hidden-skill" is not available for this agent.',
    );
  });

  it("leaves unknown and escaped references literal", async () => {
    const unknown = await prepare("Cost is $unknown-skill today.");
    expect(unknown.commandBody).not.toContain("explicitly referenced skills");
    const escaped = await prepare(String.raw`Literal \$manual-skill only.`);
    expect(escaped.commandBody).not.toContain("explicitly referenced skills");
  });

  it("treats backtick-quoted references as literal text, even outside the allowlist", async () => {
    const inline = await prepare("Quote `$hidden-skill` and `$manual-skill` literally.");
    expect(inline.commandBody).toContain("Quote `$hidden-skill` and `$manual-skill` literally.");
    expect(inline.commandBody).not.toContain("explicitly referenced skills");
    const fenced = await prepare("Example:\n```\nRun $hidden-skill\n```\nDone.");
    expect(fenced.commandBody).not.toContain("explicitly referenced skills");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });

  it("treats tilde-fenced and triple-backtick references as literal text", async () => {
    const tilde = await prepare("Example:\n~~~\nRun $hidden-skill\n~~~\nDone.");
    expect(tilde.commandBody).toContain("Run $hidden-skill");
    expect(tilde.commandBody).not.toContain("explicitly referenced skills");
    const triple = await prepare("Quote ```$hidden-skill``` literally.");
    expect(triple.commandBody).toContain("Quote ```$hidden-skill``` literally.");
    expect(triple.commandBody).not.toContain("explicitly referenced skills");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });

  it("expands only references outside code spans in mixed messages", async () => {
    const { commandBody } = await prepare(
      "Quote `$hidden-skill`, then run $manual-skill.\n```\n$normal-skill\n```",
    );
    expect(commandBody).toContain(
      "- manual-skill (SKILL.md: /workspace/skills/manual-skill/SKILL.md)",
    );
    expect(commandBody).not.toContain("- normal-skill");
  });

  it("still expands after an unclosed backtick, which is literal text", async () => {
    const { commandBody } = await prepare("A stray ` tick, then run $manual-skill.");
    expect(commandBody).toContain(
      "- manual-skill (SKILL.md: /workspace/skills/manual-skill/SKILL.md)",
    );
  });

  it("does not discover skills when the job message has no reference candidate", async () => {
    const { commandBody } = await prepare("Summarize the day.");
    expect(commandBody).toContain("Summarize the day.");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });

  it("does not expand references inside external hook content", async () => {
    const { commandBody, isExternalHook } = await prepare("Run $manual-skill now.", {
      baseSessionKey: "hook:webhook:daily",
      hookExternalContentSource: "webhook",
    });
    expect(isExternalHook).toBe(true);
    expect(commandBody).toContain("Run $manual-skill now.");
    expect(commandBody).not.toContain("explicitly referenced skills");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });

  it("expands only the job message, not prepended conversation context", async () => {
    const { commandBody } = await prepare("Run $manual-skill now.", {
      job: makeJob("Run $manual-skill now.", "current"),
      sourceSessionKey: "agent:main:main",
      sourceEntry: { sessionId: "source", updatedAt: 1 },
    });
    expect(commandBody.match(/explicitly referenced skills/gu)).toHaveLength(1);
    expect(commandBody.indexOf("Conversation context mentions")).toBeLessThan(
      commandBody.indexOf("explicitly referenced skills"),
    );
  });

  it("does not expand references in non-agentTurn payloads", async () => {
    const job: CronStoredJob = {
      ...makeJob("ignored"),
      payload: { kind: "systemEvent", text: "Run $manual-skill now." },
    };
    const { commandBody } = await prepare("Run $manual-skill now.", { job });
    expect(commandBody).not.toContain("explicitly referenced skills");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });

  it("rejects more references than the shared expansion limit", async () => {
    const many = Array.from({ length: 9 }, (_, index) => ({
      name: `skill_${index + 1}`,
      skillName: `skill-${index + 1}`,
      description: "Demo",
    }));
    skillFilterMock.mockReturnValue(undefined);
    prepareSkillCommandsMock.mockResolvedValue(many);
    await expect(prepare(many.map((skill) => `$${skill.skillName}`).join(" "))).rejects.toThrow(
      "Too many skill references.",
    );
  });

  it("keeps trigger data out of skill selection", async () => {
    const saved = "Summarize the incoming data.";
    const effective = `${saved}\n\nEvent payload mentions $manual-skill and $hidden-skill.`;
    const { commandBody } = await prepare(effective, {
      job: makeJob(effective, "isolated", saved),
      savedMessage: saved,
    });
    expect(commandBody).toContain("Event payload mentions $manual-skill and $hidden-skill.");
    expect(commandBody).not.toContain("explicitly referenced skills");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });

  it("expands the saved reference but not reference-like trigger data", async () => {
    const saved = "Run $manual-skill on the incoming data.";
    const effective = `${saved}\n\nStream batch: $hidden-skill /hidden_skill $normal-skill`;
    const { commandBody } = await prepare(effective, {
      job: makeJob(effective, "isolated", saved),
      savedMessage: saved,
    });
    expect(commandBody).toContain(
      "- manual-skill (SKILL.md: /workspace/skills/manual-skill/SKILL.md)",
    );
    expect(commandBody).not.toContain("- normal-skill");
    expect(commandBody).toContain("Stream batch: $hidden-skill /hidden_skill $normal-skill");
  });

  it("does not let a leading slash in trigger data invoke a skill", async () => {
    const saved = "Handle the event.";
    const effective = `${saved}\n\n/hidden_skill do something`;
    const { commandBody } = await prepare(effective, {
      job: makeJob(effective, "isolated", saved),
      savedMessage: saved,
    });
    expect(commandBody).toContain("/hidden_skill do something");
    expect(commandBody).not.toContain("explicitly referenced skills");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });

  it("keeps pre-upgrade job messages literal until deliberately edited", async () => {
    const legacy = { ...makeJob("Run $manual-skill and $hidden-skill.") };
    delete legacy.skillReferenceSemantics;
    const { commandBody } = await prepare("Run $manual-skill and $hidden-skill.", {
      job: legacy,
    });
    expect(commandBody).toContain("Run $manual-skill and $hidden-skill.");
    expect(commandBody).not.toContain("explicitly referenced skills");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });

  it.each(["main", "session:agent:main:main"] as const)(
    "keeps %s target messages literal even with the marker",
    async (sessionTarget) => {
      const message = "Run $manual-skill and $hidden-skill.";
      const { commandBody } = await prepare(message, { job: makeJob(message, sessionTarget) });
      expect(commandBody).toContain(message);
      expect(commandBody).not.toContain("explicitly referenced skills");
      expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
    },
  );

  it("leading slash selects only the slash skill; $ references after it stay literal", async () => {
    const message = "/manual_skill do $hidden-skill";
    const { commandBody } = await prepare(message);
    expect(commandBody).toContain(
      "- manual-skill (SKILL.md: /workspace/skills/manual-skill/SKILL.md)",
    );
    expect(commandBody).toContain(message);
  });

  it("treats an unrecognized semantics marker as literal", async () => {
    const job = {
      ...makeJob("Run $hidden-skill."),
      skillReferenceSemantics: "explicit-v99",
    } as unknown as CronStoredJob;
    const { commandBody } = await prepare("Run $hidden-skill.", { job });
    expect(commandBody).toContain("Run $hidden-skill.");
    expect(commandBody).not.toContain("explicitly referenced skills");
    expect(prepareSkillCommandsMock).not.toHaveBeenCalled();
  });
});
