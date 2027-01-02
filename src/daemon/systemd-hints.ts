import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveDaemonContainerContext } from "./container-context.js";
import {
  classifySystemdUnavailableDetail,
  type SystemdUnavailableKind,
} from "./systemd-unavailable.js";

type SystemdUnavailableHintOptions = {
  wsl?: boolean;
  serviceNoun?: string;
  kind?: SystemdUnavailableKind | null;
  env?: Record<string, string | undefined>;
};

export function isSystemdUnavailableDetail(detail?: string): boolean {
  return classifySystemdUnavailableDetail(detail) !== null;
}

export function renderSystemdUnavailableHints(
  options: SystemdUnavailableHintOptions = {},
): string[] {
  if (options.wsl) {
    return [
      "WSL2 needs systemd enabled: edit /etc/wsl.conf and add systemd=true under [boot].",
      "Then run: wsl --shutdown (from PowerShell) and reopen your distro.",
      "Verify: systemctl --user status",
    ];
  }
  const node = options.serviceNoun === "Node";
  const service = node ? "node host" : "gateway";
  const command = node ? "openclaw node run" : "openclaw gateway run";
  return [
    `systemd user services are unavailable; install/enable systemd or run the ${service} under your supervisor.`,
    ...(resolveDaemonContainerContext(options.env) || options.kind !== "user_bus_unavailable"
      ? []
      : [
          "On a headless server (SSH/no desktop session): run `sudo loginctl enable-linger $(whoami)` to persist your systemd user session across logins.",
          "Also check that XDG_RUNTIME_DIR is set: `export XDG_RUNTIME_DIR=/run/user/$(id -u)`, then retry.",
        ]),
    `If you're in a container, run the ${service} in the foreground instead of as a service: \`${formatRecoveryCommand(command, options.env)}\`.`,
  ];
}
