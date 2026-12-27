#!/usr/bin/env node

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { resolveTimeoutMs } from "../node-runtime-env.mjs";
import { readBoundedResponseText } from "./lib/bounded-response.mjs";
import { isClawHubPublishAttemptId } from "./lib/clawhub-publication-state.mjs";

const POLL_INTERVAL_MS = 10_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export type ClawHubPublishReceipt = {
  name: string;
  version: string;
  publicationStatus?: string;
  attemptId?: string;
};

type WaitOptions = {
  registry: string;
  token: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<unknown>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function waitForAttempt(
  { name, version, attemptId }: ClawHubPublishReceipt,
  deadline: number,
  { registry, token, fetchImpl = fetch, now = Date.now, sleep = delay }: WaitOptions,
): Promise<void> {
  const label = `${name}@${version}`;
  if (!isClawHubPublishAttemptId(attemptId)) {
    throw new Error(`ClawHub returned an invalid publish attempt ID for ${label}.`);
  }
  const url = new URL(`/api/v1/publish/attempts/${attemptId}`, registry);
  let confirmedPending = false;
  for (;;) {
    let observed: string;
    let body: string | undefined;
    let retryable = true;
    try {
      const signal = AbortSignal.timeout(
        Math.max(
          1,
          Math.min(resolveTimeoutMs("release.clawhub.attempt-read", 60_000), deadline - now()),
        ),
      );
      const response = await fetchImpl(url, {
        headers: { accept: "application/json", authorization: `Bearer ${token}` },
        redirect: "error",
        signal,
      });
      observed = `HTTP ${response.status}`;
      if (response.ok) {
        body = await readBoundedResponseText(response, "ClawHub attempt", MAX_RESPONSE_BYTES, {
          signal,
        });
      } else {
        await response.body?.cancel().catch(() => undefined);
        retryable = response.status >= 500 || [408, 425, 429].includes(response.status);
      }
    } catch (error) {
      observed = errorMessage(error);
    }
    if (!retryable) {
      throw new Error(`ClawHub publish attempt read for ${label} returned ${observed}.`);
    }
    if (body !== undefined) {
      const attempt = JSON.parse(body);
      if (
        attempt?.attemptId !== attemptId ||
        attempt.name !== name ||
        attempt.version !== version
      ) {
        throw new Error(`ClawHub returned a different publish attempt for ${label}.`);
      }
      observed = String(attempt.publicationStatus);
      if (observed === "published") {
        return;
      }
      if (observed !== "pending") {
        const detail = attempt.error ? `: ${JSON.stringify(attempt.error)}` : "";
        throw new Error(`ClawHub publication ${observed} for ${label}${detail}.`);
      }
      confirmedPending = true;
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      // A retryable transport failure is not a new publication verdict.
      const state = confirmedPending ? "last confirmed: pending" : `last read: ${observed}`;
      throw new Error(
        `ClawHub publication of ${label} is still pending (${state}, attempt ${attemptId}). Retry readback, not publication.`,
      );
    }
    await sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }
}

export async function waitForClawHubPublishAttempts(
  receipts: ClawHubPublishReceipt[],
  options: WaitOptions,
): Promise<void> {
  const deadline =
    (options.now ?? Date.now)() + resolveTimeoutMs("release.clawhub.attempts-wait", 30 * 60_000);
  const failures: string[] = [];
  for (const receipt of receipts) {
    if (receipt.publicationStatus === "published" || receipt.attemptId === undefined) {
      continue;
    }
    try {
      await waitForAttempt(receipt, deadline, options);
      console.log(`ClawHub published ${receipt.name}@${receipt.version}.`);
    } catch (error) {
      failures.push(errorMessage(error));
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [receiptsDir] = process.argv.slice(2);
    const configPath = process.env.CLAWHUB_CONFIG_PATH;
    if (!receiptsDir || !configPath) {
      throw new Error(
        "Usage: CLAWHUB_CONFIG_PATH=<path> wait-clawhub-publish-attempts.mts <receipts-dir>",
      );
    }
    const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
    await waitForClawHubPublishAttempts(
      readdirSync(receiptsDir).map((file) => readJson(join(receiptsDir, file))),
      readJson(configPath),
    );
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
