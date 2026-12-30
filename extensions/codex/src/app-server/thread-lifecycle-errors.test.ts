import { describe, expect, it } from "vitest";
import {
  CodexAdoptedThreadActiveError,
  CodexThreadBackgroundCommandError,
  CodexThreadBusyError,
} from "./thread-lifecycle-errors.js";

describe("Codex busy-thread certification", () => {
  it("certifies busy refusals that sent no native turn", () => {
    expect(new CodexAdoptedThreadActiveError()).toMatchObject({ code: "NATIVE_THREAD_BUSY" });
    expect(new CodexThreadBusyError("Codex thread t is claimed by active work")).toMatchObject({
      code: "NATIVE_THREAD_BUSY",
    });
  });

  it("marks a background command's hold apart from a busy turn", () => {
    expect(new CodexThreadBackgroundCommandError("held")).toMatchObject({
      code: "NATIVE_THREAD_HELD",
    });
  });

  it("leaves restart and reconnect refusals terminal", () => {
    const restart = new CodexAdoptedThreadActiveError(
      "Codex turn from before the Gateway restart is still active after the restart wait",
      { userMessage: "Send a new message after it finishes to continue." },
    );
    const reconnect = new CodexAdoptedThreadActiveError(
      "Codex app-server connection changed during thread preparation; reconnect before continuing",
    );
    expect(restart.code).toBeUndefined();
    expect(reconnect.code).toBeUndefined();
  });
});
