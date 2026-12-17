import {
  getSharedCodexAppServerClientState,
  retireSharedCodexAppServerClientIfCurrent,
} from "./src/app-server/shared-client-lifecycle.js";

export function retireRecordedCodexClientForResetTest(clientId: string): void {
  const state = getSharedCodexAppServerClientState();
  const client = [...state.liveClients].find((candidate) => candidate.getInstanceId() === clientId);
  if (!client) {
    throw new Error("Recorded native client is not present in the executing plugin generation");
  }
  const retired = retireSharedCodexAppServerClientIfCurrent(client);
  if (!retired || !retired.closed || retired.activeLeases !== 0) {
    throw new Error("Native reset fixture requires a settled client without active leases");
  }
}
