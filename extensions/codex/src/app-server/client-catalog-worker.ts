import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { WorkerTaskPool } from "openclaw/plugin-sdk/process-runtime";
import { codexCatalogPageWorkerEntrypoint } from "../../catalog-page-worker-entrypoint.js";
import {
  projectCodexCatalogMessage,
  type CodexCatalogDecodeInput,
  type CodexCatalogDecodeResult,
  type CodexClientRequestAttempt,
} from "./client-catalog-response.js";
import type { CodexCatalogDecodeRoute } from "./client-catalog-route.js";
import { isJsonObject } from "./protocol.js";
import { CodexCatalogResponseTooLargeError } from "./rpc-error.js";

const INLINE_CATALOG_MAX_BYTES = 64 * 1024;
const CATALOG_MAX_BYTES = 8 * 1024 * 1024;
const CATALOG_SINGLETON_MAX_BYTES = 64 * 1024 * 1024;
const loadProcessRuntime = createLazyRuntimeModule(
  () => import("openclaw/plugin-sdk/process-runtime"),
);

export function codexCatalogRequestId(
  method: string,
  params: unknown,
  sequence: number,
  catalogPreview?: true,
): number {
  if (!catalogPreview) {
    return sequence;
  }
  const thread = method === "thread/read" && isJsonObject(params) && params.includeTurns !== true;
  return method === "thread/list" || thread
    ? Number.MAX_SAFE_INTEGER - 2 * sequence - (thread ? 1 : 0)
    : sequence;
}

export class CodexCatalogWorker {
  private pool: WorkerTaskPool<CodexCatalogDecodeInput, CodexCatalogDecodeResult> | undefined;
  private closed = false;

  async decode(
    line: Buffer,
    route: CodexCatalogDecodeRoute,
    attempts: ReadonlyMap<number | string, CodexClientRequestAttempt>,
  ): Promise<CodexCatalogDecodeResult | undefined> {
    if (this.closed) {
      return undefined;
    }
    const oversizedSingleton =
      line.byteLength > CATALOG_MAX_BYTES &&
      route !== "unresolved" &&
      route.kind === "list" &&
      attempts.get(route.id)?.catalogProjection?.singleThread === true;
    if (line.byteLength > (oversizedSingleton ? CATALOG_SINGLETON_MAX_BYTES : CATALOG_MAX_BYTES)) {
      const error = new CodexCatalogResponseTooLargeError();
      return route === "unresolved"
        ? { failures: [{ byteCount: line.byteLength, fragmentCount: 1 }] }
        : { failures: [], projectionError: { id: route.id, error } };
    }
    if (route !== "unresolved" && line.byteLength <= INLINE_CATALOG_MAX_BYTES) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.toString("utf8"));
      } catch {}
      if (parsed !== undefined) {
        const attempt = attempts.get(route.id);
        const projection = attempt?.catalogProjection;
        return projectCodexCatalogMessage(
          parsed,
          { route, remainingRows: attempt ? projection?.remainingRows : 0 },
          projection?.preview,
        );
      }
    }
    if (!this.pool) {
      const { resolveRuntimeWorkerUrl, WorkerTaskPool } = await loadProcessRuntime();
      if (this.closed) {
        return undefined;
      }
      this.pool = new WorkerTaskPool<CodexCatalogDecodeInput, CodexCatalogDecodeResult>({
        workerUrl: resolveRuntimeWorkerUrl(codexCatalogPageWorkerEntrypoint),
        workerClass: "singleton",
        maxPendingTasks: 1,
        maxPendingBytes: CATALOG_SINGLETON_MAX_BYTES,
        restartOnError: false,
        onRetirementFailure: (error) => {
          void this.pool
            ?.close(toErrorObject(error, "Catalog worker retirement failed"))
            .catch(() => undefined);
        },
      });
    }
    const attempt = route === "unresolved" ? undefined : attempts.get(route.id);
    const remainingRows = attempt ? attempt.catalogProjection?.remainingRows : 0;
    const bytes =
      line.byteLength === line.buffer.byteLength && line.buffer instanceof ArrayBuffer
        ? new Uint8Array(line.buffer)
        : Uint8Array.from(line);
    const decoded = await this.pool.run(
      { bytes, route, remainingRows, oversizedSingleton },
      {
        inputBytes: bytes.byteLength,
        transferList: (input) => [input.bytes.buffer],
      },
    );
    if (this.closed) {
      return undefined;
    }
    if (oversizedSingleton && !decoded.message) {
      return {
        failures: decoded.failures,
        projectionError: { id: route.id, error: new CodexCatalogResponseTooLargeError() },
      };
    }
    return decoded;
  }

  async close(error: Error): Promise<void> {
    this.closed = true;
    await this.pool?.close(error).catch(() => this.pool?.close(error));
  }
}
