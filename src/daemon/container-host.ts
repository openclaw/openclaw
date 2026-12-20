import { existsSync, readFileSync, statSync } from "node:fs";
import { formatCliCommand } from "../cli/command-format.js";

type ContainerHost = {
  tool: "distrobox" | "Toolbx";
  name: string;
  enter: string[];
};

const PODMAN_CONTAINER_ENV = "/run/.containerenv";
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

function sessionBusSockets(address = ""): string[] {
  return address.split(";").flatMap((entry) => {
    const socket = /^unix:(?:[^,]*,)*path=([^,]+)/.exec(entry.trim())?.[1];
    if (!socket) {
      return [];
    }
    try {
      return [decodeURIComponent(socket)];
    } catch {
      return [socket];
    }
  });
}

function reachesHostUserManager(env: NodeJS.ProcessEnv): boolean {
  const uid = process.geteuid?.();
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim() || `/run/user/${uid}`;
  const managerSockets = (dir: string) =>
    dir.startsWith("/") ? [`${dir}/bus`, `${dir}/systemd/private`] : [];
  const hostRoutes = new Set(
    [runtimeDir, `/run/user/${uid}`]
      .flatMap(managerSockets)
      .map((socket) => fileIdentity(`${HOST_ROOT}${socket}`))
      .filter((identity) => identity !== undefined),
  );
  return [...sessionBusSockets(env.DBUS_SESSION_BUS_ADDRESS), ...managerSockets(runtimeDir)].some(
    (route) => hostRoutes.has(fileIdentity(route) ?? ""),
  );
}

function resolveContainerHost(env: NodeJS.ProcessEnv): ContainerHost | null {
  const enterPath = env.DISTROBOX_ENTER_PATH?.trim();
  const containerId = env.CONTAINER_ID?.trim();
  const toolboxPath = env.TOOLBOX_PATH?.trim();
  let host: ContainerHost | null = null;
  if (enterPath?.startsWith("/") && containerId) {
    host = { tool: "distrobox", name: containerId, enter: [enterPath, "-n", containerId, "--"] };
  } else if (toolboxPath?.startsWith("/")) {
    const name = readToolboxName();
    host = name ? { tool: "Toolbx", name, enter: [toolboxPath, "run", "--container", name] } : null;
  }
  return host && reachesHostUserManager(env) ? host : null;
}

export function resolveContainerHostServiceBlock(params: {
  service: "gateway" | "node";
  wrapperPath?: string;
  env?: NodeJS.ProcessEnv;
}): { message: string; hints: string[] } | undefined {
  if (process.platform !== "linux" || params.wrapperPath?.trim()) {
    return undefined;
  }
  const env = params.env ?? process.env;
  const host = resolveContainerHost(env);
  if (!host) {
    return undefined;
  }
  const noun = params.service === "gateway" ? "Gateway" : "Node";
  return {
    message:
      `${noun} install blocked: OpenClaw is running inside the ${host.tool} container "${host.name}". ` +
      "This container shares the host's systemd user manager, so the service would run on the host, outside the container. " +
      "Install it with a wrapper that enters the container, or run the install on the host.",
    hints: [
      `Create an executable wrapper in your home folder that enters the container with ${host.enter.join(" ")} and runs the CLI's absolute path inside it. ` +
        "Follow the docs recipe, which hands the service's environment over on standard input so credentials stay off command lines.",
      params.service === "gateway"
        ? `Then run: ${formatCliCommand("openclaw gateway install --wrapper <wrapper>", env)}`
        : `Then run: OPENCLAW_WRAPPER=<wrapper> ${formatCliCommand("openclaw node install", env)}`,
      "See https://docs.openclaw.ai/cli/gateway/service#install-inside-distrobox-or-toolbx",
    ],
  };
}
