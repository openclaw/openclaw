import { describe, expect, it } from "vitest";
import { withEnv } from "../test-utils/env.js";
import {
  applyDevUpdateTargetEnv,
  devUpdateTargetFromGitTarget,
  readDevUpdateTarget,
  resolveDevUpdateTargetRevision,
} from "./update-dev-target.js";

const TRACKED_VALUE =
  "openclaw-dev-target:v1:eyJ1cHN0cmVhbVJlZiI6Im9yaWdpbi9tYWluIiwidXBzdHJlYW1TaGEiOiJmcm96ZW4tc2hhIn0";

const INVALID_TARGET_MESSAGE =
  "Invalid internal OPENCLAW_UPDATE_DEV_TARGET_REF contract; expected a plain Git ref or a supported target encoding.";

describe("dev update target environment", () => {
  it("preserves the legacy plain detached-ref contract", () => {
    expect(
      withEnv({ OPENCLAW_UPDATE_DEV_TARGET_REF: " refs/tags/dev " }, readDevUpdateTarget),
    ).toEqual({ mode: "detached", ref: "refs/tags/dev" });
  });

  it("distinguishes an absent target from an invalid one", () => {
    expect(
      withEnv({ OPENCLAW_UPDATE_DEV_TARGET_REF: undefined }, readDevUpdateTarget),
    ).toBeUndefined();
    withEnv({ OPENCLAW_UPDATE_DEV_TARGET_REF: "refs/heads/my branch" }, () => {
      expect(readDevUpdateTarget).toThrow(INVALID_TARGET_MESSAGE);
    });
  });

  it("serializes tracked targets deterministically through the existing env field", () => {
    const env = applyDevUpdateTargetEnv(
      { KEEP: "value" },
      { mode: "tracked", upstreamRef: "origin/main", upstreamSha: "frozen-sha" },
    );

    expect(env).toEqual({ KEEP: "value", OPENCLAW_UPDATE_DEV_TARGET_REF: TRACKED_VALUE });
    expect(
      withEnv(
        { OPENCLAW_UPDATE_DEV_TARGET_REF: env.OPENCLAW_UPDATE_DEV_TARGET_REF },
        readDevUpdateTarget,
      ),
    ).toEqual({ mode: "tracked", upstreamRef: "origin/main", upstreamSha: "frozen-sha" });
  });

  it("projects campaign targets and resolves both target modes", () => {
    const tracked = devUpdateTargetFromGitTarget({
      upstreamRef: "origin/main",
      upstreamSha: "frozen-sha",
    });

    expect(tracked).toEqual({
      mode: "tracked",
      upstreamRef: "origin/main",
      upstreamSha: "frozen-sha",
    });
    expect(resolveDevUpdateTargetRevision(tracked)).toBe("frozen-sha");
    expect(resolveDevUpdateTargetRevision({ mode: "detached", ref: "refs/tags/dev" })).toBe(
      "refs/tags/dev",
    );
  });

  it("retains the bounded candidate window, replay base and serving schemas across a handoff", () => {
    const ref = "a".repeat(64);
    const older = ["b".repeat(64), "c".repeat(64)];
    const replayFrom = "d".repeat(64);
    const servingSchemas = { state: 41, agent: 43 };
    const target = { mode: "detached", ref, walk: { older, replayFrom, servingSchemas } } as const;
    expect(withEnv(applyDevUpdateTargetEnv({}, target), readDevUpdateTarget)).toEqual(target);
    for (const invalid of [
      { ref: "main", older, servingSchemas },
      { ref, older: ["origin/main"], servingSchemas },
      { ref, older: [ref], servingSchemas },
      {
        ref,
        older: Array.from({ length: 10 }, (_, i) => i.toString(16).padStart(64, "0")),
        servingSchemas,
      },
      { ref, older, replayFrom: "old-main", servingSchemas },
      { ref, older },
      { ref, older, servingSchemas: { state: -1, agent: 43 } },
      { ref, older, upstreamRef: "origin/main", servingSchemas },
    ]) {
      const value = `openclaw-dev-target:v2:${Buffer.from(JSON.stringify(invalid)).toString("base64url")}`;
      withEnv({ OPENCLAW_UPDATE_DEV_TARGET_REF: value }, () => {
        expect(readDevUpdateTarget).toThrow(INVALID_TARGET_MESSAGE);
      });
    }
  });

  it.each([
    "other-dev-target:v1:payload",
    "openclaw-dev-target:v2:payload",
    "openclaw-dev-target:v1:",
    "openclaw-dev-target:v1:not+base64url",
    `openclaw-dev-target:v1:${"a".repeat(4097)}`,
    `openclaw-dev-target:v1:${Buffer.from("not-json").toString("base64url")}`,
    `openclaw-dev-target:v1:${Buffer.from(JSON.stringify(["ref", "origin/main"])).toString("base64url")}`,
    `openclaw-dev-target:v1:${Buffer.from(JSON.stringify({ mode: "tracked", upstreamRef: "origin/main", upstreamSha: "ref" })).toString("base64url")}`,
    `openclaw-dev-target:v1:${Buffer.from(JSON.stringify({ upstreamRef: " upstream ", upstreamSha: "ref" })).toString("base64url")}`,
    `openclaw-dev-target:v1:${Buffer.from(JSON.stringify({ upstreamRef: "origin/main", upstreamSha: "ref\0" })).toString("base64url")}`,
  ])("fails closed for malformed or unsupported tracked value %s", (value) => {
    withEnv({ OPENCLAW_UPDATE_DEV_TARGET_REF: value }, () => {
      expect(readDevUpdateTarget).toThrow(INVALID_TARGET_MESSAGE);
    });
  });
});
