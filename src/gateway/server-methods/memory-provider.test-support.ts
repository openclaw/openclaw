import { vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  MemoryProviderHandle,
  MemoryReference,
  MemorySearchPage,
} from "../../plugins/memory-provider-runtime-types.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { createContext } from "../server-plugin-in-process-dispatch.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export function createMemoryOperatorClient(
  scopes: string[] = ["operator.read"],
): NonNullable<GatewayRequestHandlerOptions["client"]> {
  return {
    connId: "cli-connection",
    connect: gatewayConnect(scopes, { id: "cli", platform: "node", mode: "cli" }),
  } as NonNullable<GatewayRequestHandlerOptions["client"]>;
}

export function createMemoryProvider(
  reference: MemoryReference,
  searchResult: MemorySearchPage = { hits: [{ reference, excerpt: "A record" }] },
  pagination = false,
) {
  return {
    capabilities: { sources: ["memory"], pagination, candidates: [], projectFilter: false },
    search: vi.fn(async () => searchResult),
    get: vi.fn(async () => ({ status: "ok" as const, reference, text: "Record body" })),
    health: vi.fn(async () => ({ status: "ready" as const })),
    close: vi.fn(async () => {}),
  } satisfies MemoryProviderHandle;
}

export function withMemoryOperatorRequest<T>(
  config: OpenClawConfig,
  run: () => T,
  client = createMemoryOperatorClient(["operator.admin"]),
): T {
  return withPluginRuntimeGatewayRequestScope(
    { client, context: createContext([], () => config), isWebchatConnect: () => false },
    run,
  );
}
