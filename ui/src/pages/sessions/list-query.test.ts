import { describe, expect, it } from "vitest";
import { isPrimarySessionListQuery } from "../../lib/sessions/session-list-query.ts";
import { buildSessionListParams } from "../../lib/sessions/session-requests.ts";
import { buildSessionsListQuery } from "./list-query.ts";

const filters = {
  includeGlobal: true,
  includeUnknown: false,
  statusFilter: "active" as const,
};

describe("sessions list query", () => {
  it("asks the Gateway for one group and one owner", () => {
    const query = buildSessionsListQuery("main", {
      ...filters,
      systemFilter: "node:studio",
      groupFilter: "Research",
      ownerFilter: "profile-ada",
    });
    expect(query).toMatchObject({ group: "Research", ownerId: "profile-ada" });
    expect(buildSessionListParams(query)).toMatchObject({
      systemId: "node:studio",
      group: "Research",
      ownerId: "profile-ada",
    });
  });

  it("keeps a group-filtered roster on authoritative reads", () => {
    const primary = {
      includeDerivedTitles: true,
      includeLastMessage: true,
      includeGlobal: true,
      includeUnknown: true,
      configuredAgentsOnly: true,
    };
    expect(isPrimarySessionListQuery(primary)).toBe(true);
    expect(isPrimarySessionListQuery({ ...primary, systemId: "gateway" })).toBe(false);
    expect(isPrimarySessionListQuery({ ...primary, group: "Research" })).toBe(false);
  });

  it("lets a deep link find its session whatever the filters say", () => {
    const query = buildSessionsListQuery(
      "main",
      { ...filters, systemFilter: "gateway", groupFilter: "Research", ownerFilter: "profile-ada" },
      "agent:main:linked",
    );
    expect(query).not.toHaveProperty("systemId");
    expect(query).not.toHaveProperty("group");
    expect(query).not.toHaveProperty("ownerId");
  });
});
