import { expect, it } from "vitest";
import { buildCodexRuntimeThreadConfigForRun } from "./thread-requests.js";

type MemoryAudience = NonNullable<
  Parameters<typeof buildCodexRuntimeThreadConfigForRun>[0]["memoryAudience"]
>;

const audience = (privateSession: boolean) =>
  ({
    kind: "owner-private",
    agentId: "main",
    ...(privateSession ? { privateSession: true } : {}),
  }) as MemoryAudience;

it.each([
  [true, false],
  [false, undefined],
] as const)(
  "turns off Codex native memories and later extraction for a private session (%s)",
  (isPrivate, expected) => {
    const config = buildCodexRuntimeThreadConfigForRun(
      { modelId: "fixture-model", memoryAudience: audience(isPrivate) },
      undefined,
      { nativeCodeModeEnabled: true },
    );
    expect(config["features.memories"]).toBe(expected);
    expect(config["memories.generate_memories"]).toBe(expected);
  },
);
