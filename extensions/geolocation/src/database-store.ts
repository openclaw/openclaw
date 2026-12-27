import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { CityResponse, Reader } from "maxmind";
import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { tempFile } from "openclaw/plugin-sdk/file-access-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readByteStreamWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { expandDatabaseUrls, type GeolocationSettings } from "./config.js";

const gunzipAsync = promisify(gunzip);

const MAX_COMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
const READER_IDLE_MS = 60_000;

type DatabaseReader = { reader: Reader<CityResponse>; cached: boolean };

export type GeolocationDatabase = {
  lookup: (ip: string) => CityResponse | null;
};

type StoreDeps = {
  stateDir: string;
  config?: { timeouts?: Record<string, number> };
  settings: GeolocationSettings;
  fetchImpl: typeof fetch;
  logger?: { info: (msg: string) => void; warn: (msg: string) => void };
};

function databasePath(stateDir: string, databaseUrl: string): string {
  const digest = createHash("sha256").update(databaseUrl).digest("hex").slice(0, 12);
  return path.join(stateDir, "geolocation", `ip-city-${digest}.mmdb`);
}

async function readFileAge(file: string, now: Date): Promise<number | undefined> {
  try {
    const stat = await fs.stat(file);
    return now.getTime() - stat.mtimeMs;
  } catch {
    return undefined;
  }
}

async function downloadDatabase(deps: StoreDeps, target: string): Promise<DatabaseReader> {
  const { Reader } = await import("maxmind");
  const urls = expandDatabaseUrls(deps.settings.databaseUrl, new Date());
  const failures: string[] = [];
  for (const url of urls) {
    try {
      const response = await deps.fetchImpl(url, {
        signal: AbortSignal.timeout(
          resolveTimeoutMs("plugin.geolocation.database-download", 120_000, deps.config),
        ),
      });
      if (!response.ok) {
        failures.push(`${url} -> HTTP ${response.status}`);
        continue;
      }
      if (!response.body) {
        throw new Error("response had no body");
      }
      const raw = await readByteStreamWithLimit(response.body.values(), {
        maxBytes: MAX_COMPRESSED_BYTES,
        onOverflow: ({ maxBytes }) => new Error(`response exceeded the ${maxBytes} byte cap`),
      });
      const body = new URL(url).pathname.endsWith(".gz")
        ? await gunzipAsync(raw, { maxOutputLength: MAX_DATABASE_BYTES })
        : raw;
      const reader = new Reader<CityResponse>(body);
      let cached = false;
      try {
        await fs.mkdir(path.dirname(target), { recursive: true });
        const directory = await fs.realpath(path.dirname(target));
        await using staged = await tempFile({
          rootDir: directory,
          prefix: "ip-city",
          onCleanupError: (error) => {
            throw error;
          },
        });
        await fs.writeFile(staged.path, body, { flag: "wx" });
        await fs.rename(staged.path, path.join(directory, path.basename(target)));
        cached = true;
      } catch (err) {
        deps.logger?.warn(
          `geolocation: could not cache the downloaded database, serving it from memory: ${coerceErrorMessage(err)}`,
        );
      }
      deps.logger?.info(`geolocation: downloaded ${body.byteLength} bytes from ${url}`);
      return { reader, cached };
    } catch (err) {
      failures.push(`${url} -> ${coerceErrorMessage(err)}`);
    }
  }
  throw new Error(`geolocation database download failed: ${failures.join("; ")}`);
}

export function createGeolocationDatabaseStore(deps: StoreDeps) {
  const target = databasePath(deps.stateDir, deps.settings.databaseUrl);
  let opened: Reader<CityResponse> | undefined;
  let refreshAfter = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<GeolocationDatabase> | undefined;
  let idleTimer: NodeJS.Timeout | undefined;

  const releaseReader = () => {
    opened = undefined;
    idleTimer = undefined;
  };

  const openFromDisk = async (): Promise<GeolocationDatabase> => {
    const { Reader } = await import("maxmind");
    const refreshDue = Date.now() > refreshAfter;
    const age = await readFileAge(target, new Date());
    let downloaded: DatabaseReader | undefined;
    if (age === undefined) {
      downloaded = await downloadDatabase(deps, target);
    } else if (refreshDue && age > deps.settings.refreshMs) {
      try {
        downloaded = await downloadDatabase(deps, target);
      } catch (err) {
        deps.logger?.warn(
          `geolocation: refresh failed, serving the cached database: ${coerceErrorMessage(err)}`,
        );
      }
    }
    const { reader, cached } = downloaded ?? {
      reader: new Reader<CityResponse>(await fs.readFile(target)),
      cached: true,
    };
    opened = reader;
    if (refreshDue) {
      refreshAfter = Date.now() + deps.settings.refreshMs;
    }
    clearTimeout(idleTimer);
    idleTimer = cached ? setTimeout(releaseReader, READER_IDLE_MS).unref() : undefined;
    return { lookup: (ip: string) => reader.get(ip) };
  };

  return {
    async load(): Promise<GeolocationDatabase> {
      const current = opened;
      if (current && Date.now() <= refreshAfter) {
        idleTimer?.refresh();
        return { lookup: (ip: string) => current.get(ip) };
      }
      inFlight ??= openFromDisk().finally(() => {
        inFlight = undefined;
      });
      return await inFlight;
    },
  };
}
