import { expect, it } from "vitest";
import {
  DANGEROUS_SANDBOX_DOCKER_BOOLEAN_KEYS,
  resolveSandboxConfigForAgent,
} from "../agents/sandbox/config.js";
import type { AgentSandboxConfig } from "./types.agents-shared.js";
import { validateConfigObject } from "./validation.js";

function validateSandbox(sandbox: unknown, agent?: unknown) {
  return validateConfigObject({
    agents: { defaults: { sandbox }, ...(agent ? { entries: { main: { sandbox: agent } } } : {}) },
  });
}

function parsedSandbox(sandbox: unknown, agent?: unknown) {
  const result = validateSandbox(sandbox, agent);
  expect(result.ok).toBe(true);
  return result.ok ? result.config.agents : undefined;
}

function resolveSandbox(defaults: AgentSandboxConfig, agent: AgentSandboxConfig = {}) {
  return resolveSandboxConfigForAgent(
    { agents: { defaults: { sandbox: defaults }, entries: { test: { sandbox: agent } } } },
    "test",
  );
}

it("joins setupCommand arrays with newlines", () => {
  const agents = parsedSandbox({ docker: { setupCommand: ["first", "second"] } });
  expect(agents?.defaults?.sandbox?.docker?.setupCommand).toBe("first\nsecond");
});

it("preserves global and per-agent Docker binds", () => {
  const binds = ["/home/user/source:/source:rw", "/var/data/myapp:/data:ro"];
  const agentBinds = ["/home/user/projects:/projects:ro"];
  const agents = parsedSandbox({ docker: { binds } }, { docker: { binds: agentBinds } });
  expect(agents?.defaults?.sandbox?.docker?.binds).toEqual(binds);
  expect(agents?.entries?.main?.sandbox?.docker?.binds).toEqual(agentBinds);
});

it.each([
  ["docker", " /home/user/source:/data", false],
  ["docker", "/home/user/source :/data ", true],
  ["browser", " /home/user/source:/data", false],
  ["browser", "/home/user/source :/data ", true],
] as const)("validates %s bind %s without trimming path bytes", (backend, bind, accepted) => {
  const result = validateSandbox({ [backend]: { binds: [bind] } });
  expect(result.ok, bind).toBe(accepted);
  if (result.ok) {
    expect(result.config.agents?.defaults?.sandbox?.[backend]?.binds).toEqual([bind]);
  }
});

it.each([
  ["docker", "network", "host"],
  ["docker", "network", "container:peer"],
  ["docker", "seccompProfile", "unconfined"],
  ["docker", "apparmorProfile", "unconfined"],
  ["browser", "network", "host"],
  ["browser", "network", "container:peer"],
] as const)("rejects %s %s=%s", (kind, field, value) => {
  expect(validateSandbox({ [kind]: { [field]: value } }).ok).toBe(false);
});

it.each(["docker", "browser"] as const)("allows %s namespace join with override", (kind) => {
  const docker = { dangerouslyAllowContainerNamespaceJoin: true };
  const network = { network: "container:peer" };
  const sandbox =
    kind === "docker" ? { docker: { ...docker, ...network } } : { docker, browser: network };
  expect(validateSandbox(sandbox).ok).toBe(true);
});

it("uses agent override precedence for dangerous sandbox docker booleans", () => {
  for (const key of DANGEROUS_SANDBOX_DOCKER_BOOLEAN_KEYS) {
    const defaults = { scope: "agent", docker: { [key]: true } } satisfies AgentSandboxConfig;
    const override = { docker: { [key]: false } };
    expect(resolveSandbox(defaults).docker[key]).toBe(true);
    expect(resolveSandbox(defaults, override).docker[key]).toBe(false);
    expect(resolveSandbox({ ...defaults, scope: "shared" }, override).docker[key]).toBe(true);
  }
});
it.each([{ binds: ["/g:/g:ro"] }, { binds: undefined }])(
  "ignores agent browser binds under shared scope: %j",
  (browser) => {
    const resolved = resolveSandbox(
      { scope: "shared", browser },
      { browser: { binds: ["/a:/a:rw"] } },
    ).browser;
    expect(resolved).toMatchObject({ binds: browser.binds, network: "openclaw-sandbox-browser" });
  },
);

it.each([
  "slirp4netns:allow_host_loopback=true",
  "pasta:--map-host-loopback=10.0.2.2",
  "pasta:--map-gw",
  "pasta:-T,8080",
])("keeps stored Podman host-access config valid without granting consent: %s", (network) => {
  const docker = { network };
  for (const [defaults, agent] of [
    [{ mode: "off", backend: "podman", docker }, undefined],
    [{ mode: "all", backend: "podman", docker }, { docker: { network: "none" } }],
    [{ backend: "podman" }, { docker }],
    [{ docker }, { backend: "podman" }],
  ]) {
    const result = validateSandbox(defaults, agent);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.agents?.defaults?.sandbox?.dangerous_network_mode).toBeUndefined();
      expect(result.config.agents?.entries?.main?.sandbox?.dangerous_network_mode).toBeUndefined();
    }
  }
});

it("keeps Podman consent typed and respects shared-scope inheritance", () => {
  expect(validateSandbox({ dangerous_network_mode: "true" }).ok).toBe(false);
  expect(
    resolveSandbox({ dangerous_network_mode: true }, { dangerous_network_mode: false })
      .dangerous_network_mode,
  ).toBe(false);
  expect(
    resolveSandbox(
      { scope: "shared", dangerous_network_mode: true },
      { dangerous_network_mode: false },
    ).dangerous_network_mode,
  ).toBe(true);
});
