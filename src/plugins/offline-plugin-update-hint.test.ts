import { describe, expect, it } from "vitest";
import { formatOfflinePluginUpdateHint } from "./offline-plugin-update-hint.js";

describe("formatOfflinePluginUpdateHint", () => {
  it.each([
    [{}, "openclaw plugins update demo"],
    [{ OPENCLAW_PROFILE: "work" }, "openclaw --profile work plugins update demo"],
    [{ OPENCLAW_PROFILE: "default" }, "openclaw --profile default plugins update demo"],
    [{ OPENCLAW_CONTAINER_HINT: "demo" }, "openclaw --container demo plugins update demo"],
  ])("keeps the selected CLI context in the recovery command for %j", (env, command) => {
    const hint = formatOfflinePluginUpdateHint(["demo"], { env });
    expect(hint).toContain(`Stop the Gateway, run \`${command}\``);
    expect(hint).toContain("then start the Gateway again, even if the update fails.");
  });

  it("keeps the purpose suffix and quotes targets with special characters", () => {
    const hint = formatOfflinePluginUpdateHint(["demo pkg"], {
      purpose: "to replace this version pin",
      env: {},
    });
    expect(hint).toContain("run `openclaw plugins update 'demo pkg'`");
    expect(hint).toContain("to replace this version pin, then start the Gateway again");
  });
});
