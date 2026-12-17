import { StartupMaintenanceRequiredError } from "../../infra/startup-maintenance-required.js";

export class SessionStoreMigrationRequiredError extends StartupMaintenanceRequiredError {
  override name = "SessionStoreMigrationRequiredError";

  constructor(message: string) {
    super("legacy-session-store", message);
  }
}
