import { createSubsystemLogger } from "../../logging/subsystem.js";

const log = createSubsystemLogger("process/supervisor");

export function warnProcessSupervisorFailure(message: string) {
  log.warn(message);
}
