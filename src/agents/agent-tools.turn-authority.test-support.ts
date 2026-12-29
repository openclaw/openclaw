import { expect } from "vitest";

type GateableTool = {
  name: string;
  execute: (...args: never[]) => Promise<{ content?: unknown; details?: unknown }>;
};

export async function expectOwnerGated(tools: readonly GateableTool[], ...names: string[]) {
  for (const name of names) {
    await expectGated(
      tools,
      name,
      `OpenClaw did not run ${name}. It needs the Gateway owner's authority`,
    );
  }
}

async function expectGated(tools: readonly GateableTool[], name: string, reason: string) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    return;
  }
  const execute = tool.execute as (id: string, args: object) => ReturnType<GateableTool["execute"]>;
  const result = await execute(`gated-${name}`, {});
  expect(result.details).toMatchObject({ gated: true });
  expect(JSON.stringify(result.content)).toContain(reason);
}
