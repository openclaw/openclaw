import path from "node:path";
import { z } from "zod";

const absolutePath = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => path.isAbsolute(value) && !/[\0\r\n]/u.test(value));
const NodeExecutionContextSchema = z.strictObject({
  pathPrepend: z.array(absolutePath.refine((value) => !value.includes(path.delimiter))).optional(),
  gitConfigFile: absolutePath.optional(),
  toolData: z.record(z.string(), z.string()).optional(),
});

export type NodeExecutionContext = z.infer<typeof NodeExecutionContextSchema>;
export const NODE_WORKER_EXECUTION_ENV = "OPENCLAW_NODE_WORKER_EXECUTION";

export function parseNodeExecutionContext(
  value: string | undefined,
): NodeExecutionContext | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    return NodeExecutionContextSchema.parse(JSON.parse(value));
  } catch {
    throw new Error("Invalid dedicated node worker execution configuration");
  }
}
