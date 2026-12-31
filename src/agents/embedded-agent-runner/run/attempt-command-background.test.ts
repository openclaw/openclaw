import { afterEach, expect, it, vi } from "vitest";
import { ToolInterruptions } from "../../../../packages/agent-core/src/tool-interruption.js";
import { onAgentEventForRun } from "../../../infra/agent-events.js";
import { consumeRunSkillUsage, recordRunSkillUsage } from "../../../skills/runtime/run-usage.js";
import { addSession, listOwnedYieldWaits, setCommandHandoff } from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../bash-process-registry.test-support.js";
import { createCommandBackground } from "./attempt-command-background.js";

const runId = "workflow-run";
const chat = { agentId: "main", sessionKey: "agent:main:orders" };

afterEach(() => {
  resetProcessRegistryForTests();
  consumeRunSkillUsage(runId);
});

function prepare() {
  const tools = new ToolInterruptions();
  const yieldTurn = vi.fn(() => true);
  const background = createCommandBackground({
    runId,
    agent: {
      getToolInterruptionStatus: () => tools.status(),
      subscribeToolInterruptionStatus: (listener) => tools.subscribe(listener),
    },
    isOpen: () => true,
    yieldTurn,
  });
  const command = Object.assign(createProcessSessionFixture({ id: "orders" }), chat, {
    startedByRunId: runId,
  });
  addSession(command);
  tools.register({ id: "call", name: "exec" }, true).ready(true, { command: "check-orders" });
  const startHandoff = () =>
    setCommandHandoff(command, () => {
      command.backgrounded = true;
    });
  return { background, command, tools, yieldTurn, startHandoff };
}

const workflow = (enabled: boolean) =>
  recordRunSkillUsage({
    runId,
    name: "orders",
    source: "workspace",
    activation: "read",
    workflow: enabled,
  });

it("announces a running workflow command once it can hand off", () => {
  const { background, startHandoff } = prepare();
  const statuses: unknown[] = [];
  const stopEvents = onAgentEventForRun(runId, (event) => statuses.push(event.data));
  workflow(true);
  expect(background.available()).toBe(false);
  startHandoff();
  stopEvents();
  expect(background.available()).toBe(true);
  expect(statuses).toEqual([{ phase: "running_tool" }]);
  background.dispose();
});

it("offers a running command only while the latest skill is a workflow", () => {
  const { background, startHandoff } = prepare();
  startHandoff();
  expect(background.available()).toBe(false);
  workflow(true);
  expect(background.available()).toBe(true);
  workflow(false);
  expect(background.available()).toBe(false);
  background.dispose();
});

it("backgrounds the command, ends the turn and waits for the command's exit", async () => {
  const { background, command, yieldTurn, startHandoff } = prepare();
  startHandoff();
  workflow(true);
  await expect(
    background.move({ label: "Which orders are late?", replyToId: "question" }),
  ).resolves.toBe(true);
  expect(yieldTurn).toHaveBeenCalledOnce();
  expect(command.request).toEqual({ label: "Which orders are late?", replyToId: "question" });
  expect(listOwnedYieldWaits(runId)).toEqual([command]);
  background.dispose();
});

it("keeps the turn when the command is already finishing", async () => {
  const { background, command, yieldTurn, startHandoff } = prepare();
  startHandoff();
  workflow(true);
  command.finalizing = true;
  await expect(background.move({ label: "Which orders are late?" })).resolves.toBe(false);
  expect(yieldTurn).not.toHaveBeenCalled();
  expect(command.request).toBeUndefined();
  background.dispose();
});

it("doesn't move a workflow's commands while two of them run at once", async () => {
  const { background, tools, yieldTurn, startHandoff } = prepare();
  startHandoff();
  workflow(true);
  const second = Object.assign(createProcessSessionFixture({ id: "returns" }), chat, {
    startedByRunId: runId,
  });
  addSession(second);
  setCommandHandoff(second, () => {
    second.backgrounded = true;
  });
  tools
    .register({ id: "second-call", name: "exec" }, true)
    .ready(true, { command: "check-returns" });
  expect(background.available()).toBe(false);
  await expect(background.move({ label: "Which orders are late?" })).resolves.toBe(false);
  expect(yieldTurn).not.toHaveBeenCalled();
  expect(second.backgrounded).toBe(false);
  background.dispose();
});
