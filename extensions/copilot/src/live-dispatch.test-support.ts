import { expect } from "vitest";

export function expectLiveDispatchMetadata(
  toolMetas: readonly { toolName: string; meta?: string; isError?: boolean }[],
  expectedToolResult: string,
): void {
  expect(toolMetas).toContainEqual(
    expect.objectContaining({
      toolName: "dispatch_action",
      meta: expect.stringContaining(expectedToolResult),
      isError: false,
    }),
  );
}
