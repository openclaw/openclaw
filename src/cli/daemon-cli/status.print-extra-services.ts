import { terminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { renderGatewayServiceCleanupHints } from "../../daemon/inspect.js";
import type { DaemonStatus } from "./status.gather.js";

export function printExtraGatewayServices(
  status: Pick<DaemonStatus, "extraServices" | "extraServiceInspectionErrors">,
  out: {
    log: (line: string) => void;
    error: (line: string) => void;
    warnText: (line: string) => string;
    infoText: (line: string) => string;
    errorText: (line: string) => string;
  },
): void {
  const errors = status.extraServiceInspectionErrors ?? [];
  if (errors.length > 0) {
    out.error(out.errorText("Gateway service inspection failed:"));
    for (const error of errors) {
      out.error(out.errorText(terminalText`- ${error.source}: ${error.message}`));
    }
  }
  if (status.extraServices.length === 0) {
    return;
  }
  out.log(out.warnText("Other gateway-like services detected (best effort):"));
  for (const service of status.extraServices) {
    out.log(
      `- ${out.warnText(terminalText`${service.label}`)} ${terminalText`(${service.scope}, ${service.detail})`}`,
    );
  }
  for (const service of status.extraServices) {
    const hintLabel = service.platform === "darwin" ? "Cleanup hint:" : "Inspection hint:";
    for (const hint of renderGatewayServiceCleanupHints([service])) {
      out.log(`${out.infoText(hintLabel)} ${hint}`);
    }
  }
  out.log("");
}
