import { randomBytes, randomUUID } from "node:crypto";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliOperatorError } from "../cli/failure-output.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import {
  initStorageLocation,
  listStorageLocations,
  openStorageLocation,
  probeStorageLocation,
  storageLocationError,
  type StorageProbeResult,
} from "../storage/locations.js";
import { acquireStorageProvider } from "../storage/provider.js";

type StorageCommandOptions = { json?: boolean };

export async function storageListCommand(runtime: RuntimeEnv, opts: StorageCommandOptions) {
  const config = await captureRuntimeConfigAsyncReader()();
  const locations = [];
  for (const location of listStorageLocations(config)) {
    let displayTarget = location.displayTarget;
    let probe: StorageProbeResult;
    try {
      const acquired = await acquireStorageProvider({ providerId: location.provider, config });
      try {
        const settings = config.storage?.locations?.[location.name]?.settings;
        if (settings) {
          displayTarget = acquired.provider.describeTarget?.(settings);
        }
        probe = await probeStorageLocation({
          name: location.name,
          config,
          registry: acquired.registry,
        });
      } finally {
        await acquired.release();
      }
    } catch (error) {
      const { state, message } = storageLocationError(error);
      probe = { state, message };
    }
    locations.push({
      ...location,
      ...(displayTarget === undefined ? {} : { displayTarget }),
      ...probe,
    });
  }
  if (opts.json) {
    writeRuntimeJson(runtime, { locations });
    return;
  }
  if (locations.length === 0) {
    runtime.log("No storage locations configured. Configure storage.locations to add one.");
  }
  for (const location of locations) {
    const summary = terminalText`${location.name} (${location.provider}): ${location.state}${location.displayTarget ? ` — ${location.displayTarget}` : ""}`;
    runtime.log(summary + (location.message ? terminalText`\n  ${location.message}` : ""));
  }
}

export async function storageInitCommand(
  runtime: RuntimeEnv,
  name: string,
  opts: StorageCommandOptions,
) {
  const location = await initStorageLocation({
    name,
    config: await captureRuntimeConfigAsyncReader()(),
  });
  try {
    const description = location.describe();
    if (opts.json) {
      writeRuntimeJson(runtime, { ...description, state: "ok" });
    } else {
      runtime.log(terminalText`Storage location ${name} initialized: ${description.displayTarget}`);
    }
  } finally {
    await location.close();
  }
}

type ProbeStep<T = void> = () => Promise<T>;

async function withProbeCleanup<T>(step: string, cleanup: ProbeStep, run: ProbeStep<T>) {
  const result = await run().catch(async (primary: unknown) => {
    await cleanup().catch((error: unknown) => {
      const message = `${formatCliOperatorError(primary)}\n${step} failed: ${formatCliOperatorError(error)}`;
      throw new AggregateError([primary, error], message, { cause: primary });
    });
    throw primary;
  });
  await cleanup();
  return result;
}

export async function storageTestCommand(
  runtime: RuntimeEnv,
  name: string,
  opts: StorageCommandOptions,
) {
  const payload = randomBytes(256);
  const location = await openStorageLocation({
    name,
    config: await captureRuntimeConfigAsyncReader()(),
  });
  const close = () => location.close();
  const description = await withProbeCleanup("Closing the storage location", close, async () => {
    const key = `.openclaw-probe-${randomUUID()}`;
    await location.putObject(
      key,
      (async function* () {
        yield payload;
      })(),
      { sizeBytes: payload.length },
    );
    const deleteProbe = () => location.delete(key);
    await withProbeCleanup("Deleting the probe", deleteProbe, async () => {
      const body = await location.getObject(key);
      if (!body) {
        throw new Error(`Storage test for "${name}" failed: the written object is missing.`);
      }
      let offset = 0;
      for await (const chunk of body) {
        if (
          offset + chunk.length > payload.length ||
          !payload.subarray(offset, offset + chunk.length).equals(chunk)
        ) {
          throw new Error(`Storage test for "${name}" failed: read-back bytes differ.`);
        }
        offset += chunk.length;
      }
      if (offset !== payload.length) {
        throw new Error(`Storage test for "${name}" failed: read-back bytes are truncated.`);
      }
    });
    return opts.json ? location.describe() : undefined;
  });
  if (description) {
    writeRuntimeJson(runtime, { ...description, state: "ok", sizeBytes: payload.length });
  } else {
    runtime.log(
      terminalText`Storage location ${name}: wrote, read, verified, and deleted ${payload.length} bytes.`,
    );
  }
}
