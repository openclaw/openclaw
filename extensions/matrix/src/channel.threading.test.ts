import { describe, expect, it } from "vitest";
import { matrixPlugin } from "./channel.js";
import type { CoreConfig } from "./types.js";

describe("matrix message-tool threading", () => {
  const target = "room:!room:example.org";
  const threading = matrixPlugin.threading!;
  const base = { cfg: {} as CoreConfig, to: target };

  it("does not infer a Matrix room thread without an existing thread root", () => {
    const toolContext = { currentChannelId: target };
    expect(threading.resolveAutoThreadId!({ ...base, toolContext })).toBeUndefined();
  });

  it("does not inherit Matrix room threads from another channel provider", () => {
    const toolContext = {
      currentChannelProvider: "slack" as const,
      currentChannelId: target,
      currentThreadTs: "$thread",
    };
    expect(threading.matchesToolContextTarget!({ target, toolContext })).toBe(false);
    expect(threading.resolveAutoThreadId!({ ...base, toolContext })).toBeUndefined();
  });
});
