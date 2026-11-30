// Prompt-side selection of the silent-turn contract: waiting humans get a status line request.
import { describe, expect, it } from "vitest";
import { resolveHumanSilentTurnPromptMode } from "./reply-completion.js";

const webchatDirect = { Provider: "webchat", Surface: "webchat" };
const humanTurn = {
  cfg: {},
  sessionKey: "agent:main:webchat:direct:user1",
};

describe("resolveHumanSilentTurnPromptMode", () => {
  it.each([
    ["a WebChat/dashboard turn", webchatDirect, humanTurn],
    [
      "a direct message on a deliverable channel",
      { Provider: "telegram", Surface: "telegram" },
      { cfg: {}, sessionKey: "agent:main:telegram:direct:user1" },
    ],
  ])("asks for a status line in %s", (_name, promptCtx, run) => {
    expect(resolveHumanSilentTurnPromptMode(run as never, promptCtx as never, "required")).toBe(
      "status-line",
    );
  });

  it.each([
    ["a cron surface", { Provider: "cron", Surface: "cron" }, { cfg: {} }, "required"],
    ["a heartbeat surface", { Provider: "heartbeat" }, { cfg: {} }, "required"],
    [
      "an internal system event",
      { Provider: "telegram" },
      { cfg: {}, opts: { internalEventExecution: {} } },
      "required",
    ],
    [
      "a subagent session",
      { Provider: "telegram" },
      { cfg: {}, sessionKey: "agent:main:subagent:child" },
      "required",
    ],
    [
      "an unaddressed group room",
      { Provider: "telegram", InboundEventKind: "room_event" },
      { cfg: {} },
      "required",
    ],
    [
      // Host-generated input: excluded by the shared synthetic-turn predicate, which is what
      // keeps a peer's silence silent while the waiting human still gets the status line.
      "an inter-session peer send on the internal channel",
      {
        Provider: "webchat",
        InputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
      },
      humanTurn,
      "required",
    ],
    ["an optional reply obligation", webchatDirect, humanTurn, "optional"],
  ] as const)("keeps the generic contract on %s", (_name, promptCtx, run, expectation) => {
    expect(resolveHumanSilentTurnPromptMode(run as never, promptCtx as never, expectation)).toBe(
      "generic",
    );
  });
});
