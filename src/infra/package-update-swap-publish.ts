import fs from "node:fs/promises";
import path from "node:path";
import { formatErrorMessage } from "./errors.js";
import { retainMutationAuthority } from "./mutation-authority.js";
import {
  activateStagedNpmPackageRoot,
  backupNpmPackageRoot,
  movePackageRoot,
} from "./package-update-filesystem.js";
import type { PackageIntegrityFingerprint } from "./package-update-integrity.js";
import type { createNpmPackageRootLinkLifecycle } from "./package-update-npm-root.js";
import type { createPublicationOwner } from "./package-update-publication-owner.js";
import { exchangePaths, supportsPathExchange, type PathExchangeResult } from "./path-exchange.js";

export async function canExchangeStagedPackageRoot(stagedRoot: string): Promise<boolean> {
  return (
    supportsPathExchange() &&
    (await fs.lstat(stagedRoot).then(
      (stage) => stage.isDirectory(),
      () => false,
    ))
  );
}

async function exchangeStagedPackageRoot(params: {
  stagedRoot: string;
  liveRoot: string;
  backupRoot: string;
  assertCaller: () => void;
  warn: (message: string) => void;
  onUncertain: () => void;
}): Promise<PathExchangeResult> {
  const assertCaller = retainMutationAuthority(params.assertCaller);
  assertCaller();
  try {
    await fs.rename(params.stagedRoot, params.backupRoot);
  } catch (error) {
    return { status: "unavailable", reason: formatErrorMessage(error) };
  }
  try {
    assertCaller();
  } catch (error) {
    params.warn(
      `The unpublished package was left at ${params.backupRoot}; ${params.liveRoot} is unchanged.`,
    );
    throw error;
  }
  let exchange: PathExchangeResult;
  try {
    exchange = await exchangePaths(params.backupRoot, params.liveRoot);
  } catch (error) {
    params.onUncertain();
    throw error;
  }
  if (exchange.status === "unavailable") {
    try {
      await fs.rename(params.backupRoot, params.stagedRoot);
    } catch (error) {
      throw new Error(
        `${formatErrorMessage(error)}; ${params.liveRoot} is unchanged and the staged package is at ${params.backupRoot}`,
        { cause: error },
      );
    }
  }
  return exchange;
}

const describePublication = (exchange: PathExchangeResult) =>
  exchange.status === "exchanged"
    ? `published by an atomic exchange (${exchange.route})`
    : `published by two moves (atomic exchange unavailable: ${exchange.reason})`;

export async function publishJournaledPackageRoot(params: {
  activation: Pick<
    ReturnType<typeof createPublicationOwner>,
    "publish" | "assertCurrent" | "exchangeOutcome"
  > & { anchor: string };
  liveRoot: string;
  backupRoot: string;
  warnings: string[];
  replayLocalOverrides:
    | ((roots: { backupRoot: string; packageRoot: string }) => Promise<void>)
    | undefined;
  onDisplaced: (previous: PackageIntegrityFingerprint) => void;
}): Promise<string | null> {
  const { activation } = params;
  const captureFirst = supportsPathExchange();
  const replay = async (previousRoot: string) => {
    activation.assertCurrent();
    await params.replayLocalOverrides?.({
      backupRoot: previousRoot,
      packageRoot: path.join(activation.anchor, "candidate"),
    });
    activation.assertCurrent();
  };
  if (captureFirst) {
    await replay(params.liveRoot);
  }
  await activation.publish(false, async (previous, copied) => {
    if (copied) {
      params.warnings.push("EXDEV during package backup rename; using a verified rollback copy.");
    }
    params.onDisplaced(previous);
    if (!captureFirst) {
      await replay(params.backupRoot);
    }
  });
  const exchange = activation.exchangeOutcome();
  return exchange ? describePublication(exchange) : null;
}

export async function publishStagedPackageRoot(params: {
  stagedRoot: string;
  liveRoot: string;
  backupRoot: string;
  hadPackage: boolean;
  native: boolean;
  rootLink: Awaited<ReturnType<typeof createNpmPackageRootLinkLifecycle>> | undefined;
  exchange: boolean;
  assertCaller: () => void;
  warnings: string[];
  replayLocalOverrides: (() => Promise<void>) | undefined;
  onBackedUp: () => void;
  onRollbackOwed: () => void;
  onPublished: () => void;
  onUnpublished: (uncertain: boolean) => void;
}): Promise<string | null> {
  const { stagedRoot, liveRoot, backupRoot, assertCaller, warnings } = params;
  let publication: string | null = null;
  if (params.exchange) {
    await params.replayLocalOverrides?.();
    const exchange = await exchangeStagedPackageRoot({
      stagedRoot,
      liveRoot,
      backupRoot,
      assertCaller,
      warn: (message) => warnings.push(message),
      onUncertain: () => params.onUnpublished(true),
    });
    publication = describePublication(exchange);
    if (exchange.status === "exchanged") {
      params.onBackedUp();
      params.onRollbackOwed();
      params.onPublished();
      assertCaller();
      return publication;
    }
  }
  if (params.hadPackage) {
    if (params.native) {
      await movePackageRoot(liveRoot, backupRoot, {
        operation: "backup",
        assertCaller,
        warn: (message) => warnings.push(message),
        onPublished: () => {
          params.onBackedUp();
          params.onRollbackOwed();
          assertCaller();
        },
      });
    } else if (params.rootLink) {
      assertCaller();
      const acquisition = await params.rootLink.acquire();
      if (!acquisition.acquired) {
        params.onUnpublished(false);
        throw new Error(acquisition.error);
      }
    } else {
      await backupNpmPackageRoot(liveRoot, backupRoot, assertCaller, warnings);
    }
    if (!params.native) {
      params.onBackedUp();
    }
  }
  if (!params.native || !params.hadPackage) {
    params.onRollbackOwed();
  }
  if (!params.exchange) {
    await params.replayLocalOverrides?.();
  }
  await activateStagedNpmPackageRoot(stagedRoot, liveRoot, undefined, {
    assertCaller,
    onPublished: params.onPublished,
    warnings,
  });
  return publication;
}
