import { describe, expect, it, vi } from "vitest";
import { createProgramContext } from "./context.js";

const resolveCliChannelOptionsMock = vi.hoisted(() => vi.fn(() => ["telegram", "whatsapp"]));

vi.mock("../../version.js", () => ({
  VERSION: "9.9.9-test",
}));

vi.mock("../channel-options.js", () => ({
  resolveCliChannelOptions: resolveCliChannelOptionsMock,
}));

describe("createProgramContext", () => {
  it.each([
    [
      "builds program context from version and resolved channel options",
      ["telegram", "whatsapp"],
      "telegram|whatsapp",
      "last|telegram|whatsapp",
    ],
    ["handles empty channel options", [], "", "last"],
  ] as const)("%s", (_name, channels, messageChannelOptions, agentChannelOptions) => {
    resolveCliChannelOptionsMock.mockClear().mockReturnValue([...channels]);
    expect(createProgramContext()).toEqual({
      programVersion: "9.9.9-test",
      messageChannelOptions,
      agentChannelOptions,
    });
    expect(resolveCliChannelOptionsMock).toHaveBeenCalledOnce();
  });

  it("reads program version without resolving channel options", () => {
    resolveCliChannelOptionsMock.mockClear();
    const ctx = createProgramContext();
    expect(ctx.programVersion).toBe("9.9.9-test");
    expect(resolveCliChannelOptionsMock).not.toHaveBeenCalled();
  });
});
