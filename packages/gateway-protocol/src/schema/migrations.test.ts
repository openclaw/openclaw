import { describe, it } from "vitest";
import {
  MigrationsMemoryApplyParamsSchema,
  MigrationsMemoryPlanParamsSchema,
} from "./migrations.js";
import { accepts, rejects } from "./schema.test-support.js";

describe("memory migration schemas", () => {
  it("accepts a scoped plan request and rejects unknown fields", () => {
    accepts(MigrationsMemoryPlanParamsSchema, {
      agentId: "research",
      overwrite: true,
    });
    rejects(MigrationsMemoryPlanParamsSchema, {
      agentId: "research",
      source: "/tmp/private",
    });
  });

  it("requires a non-empty unique item selection for apply", () => {
    const item = "memory:codex:MEMORY.md";
    const plan = { agentId: "research", providerId: "codex", planFingerprint: "a".repeat(64) };
    const request = { idempotencyKey: "memory-import-1", ...plan };
    accepts(MigrationsMemoryApplyParamsSchema, { ...request, itemIds: [item] });
    rejects(MigrationsMemoryApplyParamsSchema, { ...request, itemIds: [] });
    rejects(MigrationsMemoryApplyParamsSchema, { ...request, itemIds: [item, item] });
    rejects(MigrationsMemoryApplyParamsSchema, {
      ...request,
      planFingerprint: "not-a-fingerprint",
      itemIds: [item],
    });
    rejects(MigrationsMemoryApplyParamsSchema, { ...plan, itemIds: [item] });
  });
});
