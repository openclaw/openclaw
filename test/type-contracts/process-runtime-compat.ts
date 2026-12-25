import { expectTypeOf } from "vitest";
import type {
  spawnTerminalPty,
  TerminalPtyHandle,
  TerminalPtySpawnParams,
} from "../../src/plugin-sdk/process-runtime.js";

type ReleasedSpawn = (
  params: TerminalPtySpawnParams,
  lifecycle?: { abortSignal?: AbortSignal; assertCurrent?: () => void },
) => Promise<TerminalPtyHandle>;
expectTypeOf<typeof spawnTerminalPty>().toExtend<ReleasedSpawn>();
expectTypeOf<ReturnType<typeof spawnTerminalPty>>().toEqualTypeOf<Promise<TerminalPtyHandle>>();
