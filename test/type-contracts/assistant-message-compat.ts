import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { expectTypeOf } from "vitest";

const delivery: NonNullable<AssistantMessage["openclawDelivery"]> = {
  textPhaseRequiresTerminal: true,
};
expectTypeOf(delivery.textPhaseRequiresTerminal).toEqualTypeOf<true | undefined>();
