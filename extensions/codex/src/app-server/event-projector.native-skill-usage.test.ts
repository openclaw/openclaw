import { createNativeCommandItem } from "./event-projector-command.test-support.js";
import { createConfiguredProjection } from "./event-projector-projection.test-support.js";
import {
  describe,
  expect,
  it,
  registerCodexEventProjectorTestLifecycle,
  vi,
} from "./event-projector.test-harness.js";
import { createCodexTestHostCapabilities } from "./host-capability.test-support.js";

const skillPath = "/workspace/skills/daily-brief/SKILL.md";

function readAction(path = skillPath) {
  return { type: "read", command: `cat ${path}`, name: "SKILL.md", path };
}

function skillReadItem(overrides: Parameters<typeof createNativeCommandItem>[0]) {
  return createNativeCommandItem({
    command: `cat ${skillPath}`,
    commandActions: [readAction()],
    ...overrides,
  });
}

async function createSkillReadProjection(options?: { nativePostToolUseRelayEnabled?: boolean }) {
  const recordNativeSkillUse = vi.fn();
  const { events } = await createConfiguredProjection(
    { hostCapabilities: createCodexTestHostCapabilities({ recordNativeSkillUse }) },
    options,
  );
  return { events, recordNativeSkillUse };
}

function nativeRead(path: string, toolCallId: string) {
  return [{ path, activation: "read", cwd: "/workspace", toolName: "bash", toolCallId }];
}

describe("Codex native skill reads", () => {
  registerCodexEventProjectorTestLifecycle();

  it("records a completed native read once", async () => {
    const { events, recordNativeSkillUse } = await createSkillReadProjection();
    const item = skillReadItem({ id: "cmd-1" });

    await events.started({ ...item, status: "inProgress", exitCode: null });
    expect(recordNativeSkillUse).not.toHaveBeenCalled();
    await events.completed(item);
    await events.completed(item);
    await events.complete([item]);

    expect(recordNativeSkillUse.mock.calls).toEqual([nativeRead(skillPath, "cmd-1")]);
  });

  it.each([
    `true || cat ${skillPath}`,
    `false && cat ${skillPath}; true`,
    `bash -lc 'true || cat ${skillPath}'`,
    `if false; then cat ${skillPath}; fi`,
  ])("ignores a reported read that may have been skipped: %s", async (command) => {
    const { events, recordNativeSkillUse } = await createSkillReadProjection();
    await events.completed(skillReadItem({ id: "cmd-skipped", command }));
    expect(recordNativeSkillUse).not.toHaveBeenCalled();
  });

  it("records a read in a successful AND chain", async () => {
    const { events, recordNativeSkillUse } = await createSkillReadProjection();
    await events.completed(
      skillReadItem({ id: "cmd-and", command: `cd /workspace && cat ${skillPath}` }),
    );
    expect(recordNativeSkillUse.mock.calls).toEqual([nativeRead(skillPath, "cmd-and")]);
  });

  it("records each distinct path a command reads", async () => {
    const { events, recordNativeSkillUse } = await createSkillReadProjection();
    const other = "/workspace/skills/weekly-review/SKILL.md";

    await events.completed(
      skillReadItem({
        id: "cmd-1",
        commandActions: [
          readAction(),
          { type: "search", command: "rg brief", path: "/workspace", query: "brief" },
          readAction(other),
          readAction(),
        ],
      }),
    );

    expect(recordNativeSkillUse.mock.calls).toEqual([
      nativeRead(skillPath, "cmd-1"),
      nativeRead(other, "cmd-1"),
    ]);
  });

  it("records a native read when Codex relays post-tool-use hooks", async () => {
    const { events, recordNativeSkillUse } = await createSkillReadProjection({
      nativePostToolUseRelayEnabled: true,
    });

    await events.completed(skillReadItem({ id: "cmd-1" }));

    expect(recordNativeSkillUse.mock.calls).toEqual([nativeRead(skillPath, "cmd-1")]);
  });

  it.each([
    { label: "a failed command", item: { status: "failed", exitCode: 1 } },
    { label: "a nonzero exit", item: { status: "completed", exitCode: 2 } },
    { label: "a declined command", item: { status: "declined", exitCode: null } },
    {
      label: "a command without read actions",
      item: {
        commandActions: [{ type: "listFiles", command: "ls skills", path: "/workspace/skills" }],
      },
    },
  ])("does not record $label", async ({ item }) => {
    const { events, recordNativeSkillUse } = await createSkillReadProjection();

    await events.completed(skillReadItem({ id: "cmd-1", ...item }));

    expect(recordNativeSkillUse).not.toHaveBeenCalled();
  });

  it("projects native commands when the host cannot record skill reads", async () => {
    const { events } = await createConfiguredProjection({
      hostCapabilities: createCodexTestHostCapabilities(),
    });

    await expect(events.completed(skillReadItem({ id: "cmd-1" }))).resolves.toBeUndefined();
  });
});
