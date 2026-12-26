import { describe, expect, it } from "vitest";
import { describeKeysState } from "./id-cli.js";

describe("openclaw id status", () => {
  it("explains refused keys with the fix", () => {
    expect(describeKeysState({ state: "keys_refused", reason: "keys_missing" })).toContain(
      "openclaw id rebind",
    );
    expect(describeKeysState({ state: "keys_refused", reason: "key_mismatch" })).toContain(
      "Restore the original key file",
    );
    expect(describeKeysState({ state: "on" })).toBe("Remote access: on");
  });

  it("tells a standby copy what is happening and what to stop", () => {
    const elsewhere = describeKeysState({ state: "standby", reason: "held_elsewhere" });
    expect(elsewhere).toContain("another copy of this claw is running");
    expect(elsewhere).toContain("stop the Gateway on the old computer");
    expect(elsewhere).toContain("up to 5 minutes");
    const stale = describeKeysState({ state: "standby", reason: "stale" });
    expect(stale).toContain("out of date");
    expect(stale).toContain("Stop this Gateway");
  });
});
