// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_CRON_FORM } from "../../test-helpers/cron.ts";
import { buildCronPayload } from "./payload.ts";

describe("buildCronPayload agentTurn whitespace", () => {
  it.each([true, false])(
    "preserves leading and trailing whitespace (isUpdate=%s)",
    (isUpdate) => {
      const payload = buildCronPayload(
        {
          ...DEFAULT_CRON_FORM,
          payloadKind: "agentTurn",
          payloadText: "    /skill hidden-skill\n",
        },
        null,
        isUpdate,
      );
      expect(payload).toMatchObject({
        kind: "agentTurn",
        message: "    /skill hidden-skill\n",
      });
    },
  );

  it("rejects a whitespace-only agent message", () => {
    expect(() =>
      buildCronPayload(
        { ...DEFAULT_CRON_FORM, payloadKind: "agentTurn", payloadText: "  \n\t " },
        null,
        false,
      ),
    ).toThrow();
  });

  it("still trims system-event text", () => {
    const payload = buildCronPayload(
      { ...DEFAULT_CRON_FORM, payloadKind: "systemEvent", payloadText: "  tick  " },
      null,
      false,
    );
    expect(payload).toMatchObject({ kind: "systemEvent", text: "tick" });
  });
});
