import { expect, it } from "vitest";
import { createSourceReplyDeliveryRuntime } from "./source-reply-delivery-runtime.js";

it("keeps shared projections active until their last turn exits", () => {
  const source = { extraSystemPrompt: "auto" };
  const shared = { extraSystemPrompt: "auto" };
  const finished = { extraSystemPrompt: "auto" };
  const runtime = createSourceReplyDeliveryRuntime({
    origin: "runtime_default",
    initialMode: "automatic",
    projections: [source],
    promptComponentByMode: { automatic: "auto", message_tool_only: "tool" },
    promptComponentOffset: 0,
  });

  const first = runtime.trackTurn(shared, finished);
  const second = runtime.trackTurn(shared, source);
  runtime.applyPreparedMode(source, "message_tool_only");
  expect(finished.extraSystemPrompt).toBe("tool");
  first[Symbol.dispose]();
  runtime.applyPreparedMode(source, "automatic");
  expect(finished.extraSystemPrompt).toBe("tool");
  expect(shared.extraSystemPrompt).toBe("auto");
  second[Symbol.dispose]();
  runtime.applyPreparedMode({}, "message_tool_only");
  expect(source.extraSystemPrompt).toBe("tool");
  expect(shared.extraSystemPrompt).toBe("auto");
});

it("does not revisit completed reply callbacks across a long goal", () => {
  const runtime = createSourceReplyDeliveryRuntime({
    origin: "runtime_default",
    initialMode: "automatic",
    projections: [],
    promptComponentByMode: { automatic: "", message_tool_only: "" },
    promptComponentOffset: undefined,
  });
  let writes = 0;
  for (let turn = 0; turn < 1000; turn++) {
    using _ = runtime.trackTurn(
      {},
      {
        set sourceReplyDeliveryMode(_mode: "automatic" | "message_tool_only") {
          writes++;
        },
      },
    );
    runtime.applyMode({}, "automatic");
  }
  runtime.applyMode({}, "message_tool_only");
  expect(writes).toBe(1000);
});
