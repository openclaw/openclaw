import { existsSync, readFileSync, statSync } from "node:fs";
import { formatCliCommand } from "../cli/command-format.js";
import { assertServiceInspectionFallbackAllowed } from "./service-inspection-error.js";
import { GatewayServiceAuthorityError } from "./service-update-authority.js";
import { resolveSystemdUserTransport } from "./systemd-user-transport.js";

type ContainerHost = {
  tool: "distrobox" | "Toolbx";
  name: string;
};

const PODMAN_CONTAINER_ENV = "/run/.containerenv";
const DISTROBOX_PROFILE = "/etc/profile.d/distrobox_profile.sh";
const TOOLBOX_ENV = "/run/.toolboxenv";
const HOST_ROOT = "/run/host";

function readToolboxName(): string | undefined {
  if (!existsSync(TOOLBOX_ENV)) {
    return undefined;
  }
  try {
    return /^name="([^"\n]*)"$/m.exec(readFileSync(PODMAN_CONTAINER_ENV, "utf8"))?.[1]?.trim();
  } catch {
    return undefined;
  }
}

function fileIdentity(file: string): string | undefined {
  try {
    const stat = statSync(file);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

function endpointSocket(entry: string): string | undefined {
  const socket = /^unix:(?:[^,]*,)*path=([^,]+)/.exec(entry)?.[1];
  if (!socket) {
    return undefined;
  }
  try {
    return decodeURIComponent(socket);
  } catch {
    return socket;
  }
}

async function probeTransport(env: NodeJS.ProcessEnv) {
  try {
    return await resolveSystemdUserTransport(env);
  } catch (error) {
    if (error instanceof GatewayServiceAuthorityError) {
      throw error;
    }
    assertServiceInspectionFallbackAllowed(error);
    return undefined;
  }
}

async function answeringEndpoint(env: NodeJS.ProcessEnv, address: string) {
  const entries = address
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length < 2) {
    return entries[0];
  }
  for (const entry of entries) {
    const single = await probeTransport({ ...env, DBUS_SESSION_BUS_ADDRESS: entry });
    if (single?.kind === "session-bus") {
      return entry;
    }
  }
  return undefined;
}

async function reachesHostUserManager(env: NodeJS.ProcessEnv): Promise<boolean> {
  const transport = await probeTransport(env);
  if (!transport || transport.kind === "machine") {
    return false;
  }
  const managerSockets = (dir: string) =>
    dir.startsWith("/") ? [`${dir}/bus`, `${dir}/systemd/private`] : [];
  const hostRoutes = new Set(
    [transport.runtimeDir, `/run/user/${process.geteuid?.()}`]
      .flatMap(managerSockets)
      .map((socket) => fileIdentity(`${HOST_ROOT}${socket}`))
      .filter((identity) => identity !== undefined),
  );
  const endpoint = await answeringEndpoint(env, transport.address);
  const socket = endpoint === undefined ? undefined : endpointSocket(endpoint);
  return socket !== undefined && hostRoutes.has(fileIdentity(socket) ?? "");
}

async function resolveContainerHost(env: NodeJS.ProcessEnv): Promise<ContainerHost | null> {
  const enterPath = env.DISTROBOX_ENTER_PATH?.trim();
  const containerId = env.CONTAINER_ID?.trim();
  const toolboxPath = env.TOOLBOX_PATH?.trim();
  let host: ContainerHost | null = null;
  if (containerId && (enterPath?.startsWith("/") || existsSync(DISTROBOX_PROFILE))) {
    host = { tool: "distrobox", name: containerId };
  } else if (toolboxPath?.startsWith("/")) {
    const name = readToolboxName();
    host = name ? { tool: "Toolbx", name } : null;
  }
  return host && (await reachesHostUserManager(env)) ? host : null;
}

export async function resolveContainerHostServiceBlock(params: {
  service: "gateway" | "node";
  wrapperPath?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ message: string; hints: string[] } | undefined> {
  if (process.platform !== "linux" || params.wrapperPath?.trim()) {
    return undefined;
  }
  const env = params.env ?? process.env;
  const host = await resolveContainerHost(env);
  if (!host) {
    return undefined;
  }
  const noun = params.service === "gateway" ? "Gateway" : "Node";
  return {
    message:
      `${noun} install blocked: OpenClaw is running inside the ${host.tool} container "${host.name}". ` +
      "This container shares the host's systemd user manager, so the service would run on the host, outside the container.",
    hints: [
      params.service === "gateway"
        ? `Run the Gateway in the container instead: ${formatCliCommand("openclaw gateway run", env)}`
        : `Run the node in the container instead, with the same Gateway connection options: ${formatCliCommand("openclaw node run", env)}`,
      "To run it as a service, install OpenClaw on the host and install the service there.",
      "See https://docs.openclaw.ai/cli/gateway/service#inside-distrobox-or-toolbx",
    ],
  };
}
