import path from "node:path";
import { z } from "zod";
import { NODE_WORKER_CAPACITY_MAX } from "../../packages/gateway-protocol/src/worker-capacity.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";

export const ExecMachineNameSchema = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u)
  .refine((name) => name === name.trim() && !isBlockedObjectKey(name));

export const ExecMachineAccessSchema = z
  .string()
  .min(1)
  .max(48)
  .regex(/^(?:\*|[\p{L}\p{N}][\p{L}\p{N} _-]*)$/u)
  .refine((name) => name === name.trim() && !isBlockedObjectKey(name));

export const NODE_HOST_FIELD_LABELS: Record<string, string> = {
  nodeHost: "Node Host",
  "nodeHost.autoUpdate": "Node Automatic Updates",
  "nodeHost.autoUpdate.enabled": "Node Automatic Updates Enabled",
  "nodeHost.agentRuns": "Node Agent Runs",
  "nodeHost.agentRuns.claude": "Node Claude Agent Runs",
  "nodeHost.agentRuns.claude.enabled": "Node Claude Agent Runs Enabled",
  "nodeHost.workerRuns": "Node Worker Runs",
  "nodeHost.workerRuns.enabled": "Node Worker Runs Enabled",
  "nodeHost.workerRuns.folders": "Node Worker Session Folders",
  "nodeHost.workerRuns.capacity": "Node Worker Run Capacity",
  "nodeHost.workerRuns.isolation": "Node Worker Run Isolation",
  "nodeHost.workerRuns.containerImage": "Node Worker Run Container Image",
  "nodeHost.browserProxy": "Node Browser Proxy",
  "nodeHost.browserProxy.enabled": "Node Browser Proxy Enabled",
  "nodeHost.browserProxy.allowProfiles": "Node Browser Proxy Allowed Profiles",
  "nodeHost.mcp": "Node Host MCP",
  "nodeHost.mcp.servers": "Node Host MCP Servers",
  "nodeHost.skills": "Node Host Skills",
  "nodeHost.skills.enabled": "Node Host Skills Enabled",
};

export const BrowserSnapshotDefaultsSchema = z
  .strictObject({
    mode: z.literal("efficient").optional(),
  })
  .optional();

export const NodeHostAgentRunsSchema = z
  .strictObject({
    claude: z
      .strictObject({
        enabled: z.boolean().optional(),
      })
      .optional(),
  })
  .optional();

export const NodeHostWorkerRunsSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    folders: z
      .array(
        z
          .string()
          .min(1)
          .max(4_096)
          .refine(
            (value) =>
              !value.includes("\0") &&
              (path.posix.isAbsolute(value) ||
                path.win32.isAbsolute(value) ||
                value === "~" ||
                /^~[\\/]/u.test(value)),
            { error: "Worker session folders must be absolute or home-relative paths" },
          ),
      )
      .optional(),
    capacity: z.number().int().min(1).max(NODE_WORKER_CAPACITY_MAX).optional(),
    isolation: z.enum(["none", "container", "filesystem"]).optional(),
    containerImage: z.string().trim().min(1).optional(),
  })
  .optional();
