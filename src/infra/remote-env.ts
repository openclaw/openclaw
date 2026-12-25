import { isContainerEnvironment } from "./container-environment.js";
import { isWSL, isWSLEnv } from "./wsl.js";

export function isRemoteEnvironment(options?: { wsl?: boolean }): boolean {
  return Boolean(
    process.env.SSH_CLIENT ||
    process.env.SSH_TTY ||
    process.env.SSH_CONNECTION ||
    process.env.REMOTE_CONTAINERS ||
    process.env.CODESPACES ||
    (process.platform === "linux" &&
      !process.env.DISPLAY &&
      !process.env.WAYLAND_DISPLAY &&
      !(options?.wsl ?? isWSLEnv())),
  );
}

// A WSL shell on the user's own machine: the Windows browser reaches its Gateway on localhost.
// A container on that machine shares the WSL kernel, but Windows cannot reach its loopback ports.
export async function isLocalWslSession(): Promise<boolean> {
  return (
    process.platform === "linux" &&
    (await isWSL()) &&
    !isContainerEnvironment() &&
    !isRemoteEnvironment({ wsl: true })
  );
}
