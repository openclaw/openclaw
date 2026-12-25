import { assert, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "./types.openclaw.js";
import { validateConfigObject } from "./validation.js";

const dockerEnv = { env: { SYNTHETIC_VALUE: "synthetic-first\nsynthetic-second" } };
const validateAgents = (agents: OpenClawConfig["agents"]) => validateConfigObject({ agents });

describe("sandbox container environment validation", () => {
  it.each([
    { backend: "docker", key: "SYNTHETIC-BAD-NAME", value: "synthetic-private-invalid-name-value" },
    {
      backend: "Podman",
      key: "SYNTHETIC_NUL",
      value: "synthetic-private-before\0synthetic-private-after",
    },
  ])("rejects $key without exposing values", ({ backend, key, value }) => {
    const result = validateAgents({
      defaults: { sandbox: { backend, docker: { env: { [key]: value } } } },
    });
    assert(!result.ok);
    expect(result.issues).toHaveLength(1);
    const issue = result.issues[0]!;
    expect(issue.path).toBe("agents.defaults.sandbox.docker.env." + key);
    for (const hint of [
      key,
      backend.toLowerCase() === "podman" ? "Podman" : "Docker",
      "portable",
      "single-line",
      "NUL",
      "line-delimited",
      "openclaw doctor",
      "manual remediation",
      "SSH/OpenShell",
      key === "SYNTHETIC-BAD-NAME" ? "Rename key" : "mounted file or custom image",
    ]) {
      expect(issue.message).toContain(hint);
    }
    expect(issue.message).not.toContain("doctor --fix");
    for (const fragment of value.split(/[\r\n\0]/u).filter(Boolean)) {
      expect(issue.message).not.toContain(fragment);
    }
  });

  it("accepts unused Docker defaults when every explicit agent uses a remote backend", () => {
    const result = validateAgents({
      ownership: "explicit",
      defaults: { sandbox: { backend: "docker", docker: dockerEnv } },
      entries: {
        synthetic_ssh: { sandbox: { backend: "ssh" } },
        synthetic_openshell: { sandbox: { backend: "openshell" } },
      },
    });
    expect(result.ok).toBe(true);
  });

  it("reports inherited invalid defaults once across container backends", () => {
    const result = validateAgents({
      ownership: "explicit",
      defaults: { sandbox: { backend: "ssh", docker: dockerEnv } },
      entries: {
        synthetic_docker: { sandbox: { backend: "docker" } },
        synthetic_podman: { sandbox: { backend: "podman" } },
      },
    });
    assert(!result.ok);
    expect(result.issues.map(({ path }) => path)).toEqual([
      "agents.defaults.sandbox.docker.env.SYNTHETIC_VALUE",
    ]);
  });

  it("attributes agent-owned podman values to their config path", () => {
    const config = {
      agents: {
        defaults: { sandbox: { backend: "ssh" } },
        entries: { synthetic_agent: { sandbox: { backend: "podman", docker: dockerEnv } } },
      },
    };
    const result = validateConfigObject(config, { sourceRaw: config });
    assert(!result.ok);
    expect(result.issues.map(({ path }) => path)).toEqual([
      "agents.entries.synthetic_agent.sandbox.docker.env.SYNTHETIC_VALUE",
    ]);
  });

  it("ignores agent environment overrides in shared scope", () => {
    const result = validateAgents({
      defaults: {
        sandbox: {
          scope: "shared",
          docker: { env: { SYNTHETIC_SHARED: "synthetic-single-line" } },
        },
      },
      entries: { synthetic_agent: { sandbox: { docker: dockerEnv } } },
    });
    expect(result.ok).toBe(true);
  });
});
