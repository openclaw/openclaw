import type { AccessHost } from "./access-host.ts";
import { roleName } from "./people-format.ts";
import type { Role } from "./types.ts";

type SetupHost = Pick<AccessHost, "agents" | "dock" | "request" | "sessions">;

function problem(role: Role): string | undefined {
  const readiness = role.defined ? role.sandbox : undefined;
  if (readiness?.ready !== false) {
    return undefined;
  }
  const name = roleName(role.name);
  const engine = readiness.backend === "podman" ? "Podman" : "Docker";
  return readiness.reason === "engine_unavailable"
    ? `- The ${name} role requires a sandbox, but the ${engine} sandbox backend is not reachable from this Gateway.`
    : `- The ${name} role requires a sandbox, but the sandbox image ${readiness.image} is missing from ${engine}.${
        readiness.doctorBuilds
          ? " It is OpenClaw's default sandbox image."
          : " It is a custom image configured for this claw."
      }`;
}

function sandboxSetupPrompt(roles: readonly Role[]): string {
  return [
    "Please set up sandboxing on this claw so I can invite people with these roles from the Access page.",
    "",
    "The Access page reports:",
    ...roles.flatMap((role) => problem(role) ?? []),
    "",
    "Check what is needed and tell me what you will change on this computer before you change it. When you are done, confirm that the sandbox works so I can check again on the Access page.",
  ].join("\n");
}

export async function askAgentToSetUpSandbox(host: SetupHost, roles: readonly Role[]) {
  const agentId = host.agents.defaultId ?? host.agents.selectedId;
  if (!agentId) {
    throw new Error("No agent is available to set up the sandbox.");
  }
  const sessionKey = await host.sessions.create({
    agentId,
    displayName: "Sandbox setup",
    surface: "plugin-dock",
  });
  if (!sessionKey) {
    throw new Error("The setup conversation could not be created.");
  }
  await host.request("chat.send", {
    sessionKey,
    agentId,
    message: sandboxSetupPrompt(roles),
    idempotencyKey: `access-sandbox-setup:${sessionKey}`,
  });
  host.dock.openSession({
    sessionKey,
    agentId,
    label: "Sandbox setup",
    context: { page: "access" },
  });
}
