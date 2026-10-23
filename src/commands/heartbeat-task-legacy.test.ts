import { expect, it } from "vitest";
import { analyzeLegacyHeartbeatTasks } from "./heartbeat-task-legacy.js";

it("keeps an entry-less tasks heading as authored checklist text", () => {
  const text = "tasks:\n\n- Check the queue\n";
  expect(analyzeLegacyHeartbeatTasks(text)).toEqual({
    hasTasksBlock: false,
    taskEntryCount: 0,
    tasks: [],
    strippedContent: text,
  });
});

it("does not strip a checklist when another block has entries", () => {
  const text = "tasks:\n- Check the queue\n";
  expect(
    analyzeLegacyHeartbeatTasks(
      text + "tasks:\n- name: Queue\n  interval: 5m\n  prompt: Inspect queue\n",
    ),
  ).toMatchObject({ hasTasksBlock: true, taskEntryCount: 1, strippedContent: text });
});

it("still recognizes incomplete entries for Doctor to refuse", () => {
  expect(analyzeLegacyHeartbeatTasks("tasks:\n  interval: 5m\n")).toMatchObject({
    hasTasksBlock: true,
    taskEntryCount: 1,
    tasks: [],
  });
});
