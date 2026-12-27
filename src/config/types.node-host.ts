import type { z } from "zod";
import type { NodeHostMcpServerConfigInput } from "./zod-schema.mcp-server.js";
import type { NodeHostSchema } from "./zod-schema.root-support.js";

type NodeHostSchemaInput = NonNullable<z.input<typeof NodeHostSchema>>;

export type NodeHostConfig = Omit<NodeHostSchemaInput, "mcp"> & {
  mcp?: {
    servers?: Record<string, NodeHostMcpServerConfigInput>;
  };
};
