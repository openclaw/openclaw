import { expect, it } from "vitest";
import { createFakeCodexAppServerClient } from "./codex-app-server.test-fixtures.js";
import { resolveCodexTurnStartError } from "./usage-limit-error.js";

it("keeps a timed startup refusal when the account read reports depleted credits", async () => {
  const { client, request } = createFakeCodexAppServerClient(() => ({
    rateLimits: { limitId: "codex", rateLimitReachedType: "workspace_owner_credits_depleted" },
  }));
  const result = await resolveCodexTurnStartError({
    client,
    model: "test-model",
    error: Object.assign(new Error("You've reached your usage limit."), {
      data: {
        codexErrorInfo: "usageLimitExceeded",
        rateLimits: { limitId: "codex", rateLimitReachedType: "rate_limit_reached" },
      },
    }),
  });
  expect(request.mock.calls.map(([method]) => method)).toEqual(["account/rateLimits/read"]);
  expect(result?.message).toContain("could not determine a reset time");
  expect(result?.promptError).not.toMatchObject({ code: "workspace_owner_credits_depleted" });
});
