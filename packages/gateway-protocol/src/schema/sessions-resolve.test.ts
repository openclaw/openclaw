import { describe, expect, expectTypeOf, it } from "vitest";
import {
  SessionsResolveCandidateSchema as PublicSessionsResolveCandidateSchema,
  SessionsResolveParamsSchema as PublicSessionsResolveParamsSchema,
  SessionsResolveResultSchema as PublicSessionsResolveResultSchema,
  type SessionsResolveCandidate as PublicSessionsResolveCandidate,
  type SessionsResolveParams as PublicSessionsResolveParams,
  type SessionsResolveResult as PublicSessionsResolveResult,
} from "../index.js";
import type * as PublicSchema from "../schema.js";
import { ProtocolSchemas } from "./protocol-schemas.js";
import { accepts, rejects } from "./schema.test-support.js";
import {
  SessionsResolveCandidateSchema,
  SessionsResolveParamsSchema,
  SessionsResolveResultSchema,
  type SessionsResolveCandidate,
  type SessionsResolveParams,
  type SessionsResolveResult,
} from "./sessions-resolve.js";

describe("sessions.resolve presentation contract", () => {
  const candidate = {
    key: "agent:main:thread:12345678-90ab-4000-8000-000000000001",
    agentId: "main",
    displayName: "Deploy monitor",
    boardFace: "dashboard",
    boardPresentation: "expanded",
  } as const;

  it("preserves owner-backed public exports, types, and protocol registrations", () => {
    expect(PublicSessionsResolveCandidateSchema).toBe(SessionsResolveCandidateSchema);
    expect(PublicSessionsResolveParamsSchema).toBe(SessionsResolveParamsSchema);
    expect(PublicSessionsResolveResultSchema).toBe(SessionsResolveResultSchema);
    expect(ProtocolSchemas.SessionsResolveCandidate).toBe(SessionsResolveCandidateSchema);
    expect(ProtocolSchemas.SessionsResolveParams).toBe(SessionsResolveParamsSchema);
    expect(ProtocolSchemas.SessionsResolveResult).toBe(SessionsResolveResultSchema);
    expectTypeOf<PublicSessionsResolveCandidate>().toEqualTypeOf<SessionsResolveCandidate>();
    expectTypeOf<PublicSessionsResolveParams>().toEqualTypeOf<SessionsResolveParams>();
    expectTypeOf<PublicSessionsResolveResult>().toEqualTypeOf<SessionsResolveResult>();
    expectTypeOf<PublicSchema.SessionsResolveResult>().toEqualTypeOf<SessionsResolveResult>();
  });

  it("accepts optional bounded presentation facts on unique and ambiguous results", () => {
    accepts(SessionsResolveCandidateSchema, candidate);
    accepts(SessionsResolveResultSchema, { ok: true, ...candidate });
    accepts(SessionsResolveResultSchema, {
      ok: true,
      key: candidate.key,
      agentId: candidate.agentId,
    });
    accepts(SessionsResolveResultSchema, { ok: false });
    accepts(SessionsResolveResultSchema, {
      ok: false,
      candidates: Array.from({ length: 10 }, () => candidate),
    });
  });

  it("accepts a closed named reference selector", () => {
    for (const reference of [
      { key: candidate.key },
      { key: candidate.key, slug: "deploy-monitor" },
    ]) {
      accepts(SessionsResolveParamsSchema, { reference, agentId: "main" });
    }
    for (const reference of [
      {},
      { key: "" },
      { key: candidate.key, slug: "" },
      { key: candidate.key, extra: true },
    ]) {
      rejects(SessionsResolveParamsSchema, { reference });
    }
  });

  it("rejects invalid faces, unexpected facts, and more than ten candidates", () => {
    for (const boardPresentation of ["fullscreen", null, true]) {
      rejects(SessionsResolveCandidateSchema, { ...candidate, boardPresentation });
    }
    rejects(SessionsResolveCandidateSchema, { ...candidate, boardFace: "grid" });
    rejects(SessionsResolveCandidateSchema, { ...candidate, sessionId: "opaque" });
    rejects(SessionsResolveResultSchema, {
      ok: false,
      candidates: Array.from({ length: 11 }, () => candidate),
    });
  });
});
