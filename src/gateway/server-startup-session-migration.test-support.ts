import {
  prepareGatewayStartupSessions,
  runGatewaySessionStartupMaintenance,
} from "./server-startup-session-migration.js";

export async function runStartupSessionMaintenanceForTest(
  params: Parameters<typeof prepareGatewayStartupSessions>[0],
): Promise<void> {
  const databases = await prepareGatewayStartupSessions(params);
  await runGatewaySessionStartupMaintenance({ ...params, databases });
}
