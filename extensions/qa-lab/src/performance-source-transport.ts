import { z } from "zod";
import type { QaScenarioCommandExecution } from "./test-file-scenario-command-lifecycle.js";

const argument = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"));
const argv = z.tuple([argument]).rest(argument);
const sourceTransportSchema = z.object({
  prefix: argv,
  binary: z.string(),
  cwd: z.string(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), z.string()),
  gatewayProxy: argv,
  cleanupProxy: argv,
});
export type QaSourceTransport = z.infer<typeof sourceTransportSchema>;
export function readQaSourceTransport(
  serialized = process.env.OPENCLAW_PERFORMANCE_TRANSPORT_JSON,
): QaSourceTransport | undefined {
  if (!serialized) {
    return undefined;
  }
  return sourceTransportSchema.parse(JSON.parse(serialized));
}

export function transportQaSourceCommand(
  transport: QaSourceTransport,
  execution: QaScenarioCommandExecution,
): QaScenarioCommandExecution {
  const [command, ...prefix] = transport.prefix;
  if (!command) {
    throw new Error("source process transport has no executable");
  }
  return {
    ...execution,
    command,
    args: [
      ...prefix,
      "/usr/bin/env",
      "-C",
      execution.cwd,
      "-i",
      ...Object.entries(transport.env).map(([key, value]) => `${key}=${value}`),
      execution.command === process.execPath ? transport.binary : execution.command,
      ...execution.args,
    ],
    env: { PATH: process.env.PATH },
  };
}
