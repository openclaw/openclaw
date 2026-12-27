import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isPathOwnedByAnotherRegisteredAgent,
  registerResolvedAgentDir,
  resolveRegisteredAgentIdForDir,
  unregisterResolvedAgentDir,
} from "./agent-dir-registry.js";

const dir = path.resolve("/tmp/openclaw-freeze-dirs/agents/old/agent");
const clear = () =>
  ["a", "b"].forEach((agentId) => unregisterResolvedAgentDir({ agentId, agentDir: dir }));

describe("freeze: agentDir ownership", () => {
  afterEach(clear);

  it("names the single owner of a directory (holds steady)", () => {
    expect(registerResolvedAgentDir({ agentId: "A", agentDir: dir })).toBe(true);
    expect(registerResolvedAgentDir({ agentId: "a", agentDir: dir })).toBe(false);
    expect(resolveRegisteredAgentIdForDir(dir)).toBe("a");
  });

  it("names nobody for a directory two agents use (holds steady)", () => {
    registerResolvedAgentDir({ agentId: "a", agentDir: dir });
    registerResolvedAgentDir({ agentId: "b", agentDir: dir });
    expect(resolveRegisteredAgentIdForDir(dir)).toBeUndefined();
  });

  it.each([dir, path.dirname(dir), path.join(dir, "sub")])(
    "protects %s from another agent but not from its owner (holds steady)",
    (pathname) => {
      registerResolvedAgentDir({ agentId: "a", agentDir: dir });
      expect(isPathOwnedByAnotherRegisteredAgent({ agentId: "b", pathname })).toBe(true);
      expect(isPathOwnedByAnotherRegisteredAgent({ agentId: "a", pathname })).toBe(false);
    },
  );

  it("forgets the directory after unregistration (holds steady)", () => {
    registerResolvedAgentDir({ agentId: "a", agentDir: dir });
    expect(unregisterResolvedAgentDir({ agentId: "a", agentDir: dir })).toBe(true);
    expect(unregisterResolvedAgentDir({ agentId: "a", agentDir: dir })).toBe(false);
    expect(resolveRegisteredAgentIdForDir(dir)).toBeUndefined();
  });
});
