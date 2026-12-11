import { randomUUID } from "node:crypto";
import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";

export const PROCESS_INSTANCE_KEY = "openclaw.processInstance";

export function readProcessInstance(): string {
  const inherited = getEnvironmentData(PROCESS_INSTANCE_KEY);
  if (typeof inherited === "string") {
    return inherited;
  }
  const instance = randomUUID();
  setEnvironmentData(PROCESS_INSTANCE_KEY, instance);
  return instance;
}

readProcessInstance();
