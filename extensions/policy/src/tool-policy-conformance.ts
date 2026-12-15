import { toolPolicy } from "openclaw/plugin-sdk/agent-harness-runtime";

export function toolListCoversTool(list: readonly string[], tool: string): boolean {
  return !toolPolicy.createToolPolicyMatcher({ deny: [...list] })(tool);
}

export function expandPolicyToolRequirement(value: string): readonly string[] {
  return toolPolicy.expandToolGroups([value]);
}
