import { expect, it } from "vitest";
import { countServerOwnedReads } from "../../scripts/check-ui-server-owned-ratchet.mts";

it.each([
  ["const usage = asNullableRecord(m.usage);", 1],
  ["const total = message?.cost?.total ?? record.usage;", 2],
  ["const read = usage.cache_read_input_tokens + usage.total_tokens;", 2],
  ["const tokens = session.inputTokens + props.usage.used;", 0],
  ["const model = entry.provider ?? m.model;", 0],
])("counts %s as %i", (source, count) => {
  expect(countServerOwnedReads(source)).toBe(count);
});
