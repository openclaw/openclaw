import type { McpServerTransport } from "../lib/config/mcp-servers.ts";

export type McpServerForm = {
  name: string;
  transport: McpServerTransport;
  target: string;
  ownApp?: {
    clientId: string;
    issuer: string;
    secretName: string;
    newSecretValue?: string;
  };
};
