import { createMemo, lazyModule } from "solid-js";
import { AUTOMATIONS_TOOL_NAME } from "../../../../../src/agents/tools/automations-tool-name.js";
import { toolOperationLabel } from "./chat-tool-row-presentation.ts";

const loadOperationCopy = lazyModule(() => import("./chat-tool-operation-copy.ts"));

export function createToolOperationCopy() {
  const copy = createMemo(() => loadOperationCopy.peek() ?? loadOperationCopy(), { lazy: true });
  const label = toolOperationLabel.bind(null, (...args) =>
    copy().secondaryToolOperationLabel(...args),
  );
  function preparedAutomationLabel(name: string | undefined, title: string) {
    const normalizedTitle = title.trim().toLowerCase();
    return name?.trim().toLowerCase() === AUTOMATIONS_TOOL_NAME &&
      (!normalizedTitle || normalizedTitle === AUTOMATIONS_TOOL_NAME)
      ? copy().defaultAutomationLabel()
      : undefined;
  }
  return { label, preparedAutomationLabel };
}
