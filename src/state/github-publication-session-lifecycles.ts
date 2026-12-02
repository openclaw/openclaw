import {
  captureGitHubPublicationLifecycle,
  prepareGitHubPublicationMaintenanceRead,
} from "./github-publication-receipts.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import {
  captureOpenClawStateReadContext,
  captureOpenClawStateReadWorkerContext,
} from "./openclaw-state-worker-context.js";

type PublicationIdentity = Parameters<typeof captureGitHubPublicationLifecycle>[1];

/** Retain the immutable binding separately from request status and other authority owners. */
export async function prepareGitHubPublicationSessionLifecycle(input: PublicationIdentity) {
  const authority = captureGitHubPublicationLifecycle(captureOpenClawStateReadContext(), input);
  if (!authority.loaded) {
    authority.observe(await readGitHubPublicationSessionLifecycleInWorker(input));
  }
  return { readCurrent: authority.readCurrent };
}

export async function readGitHubPublicationSessionLifecycleInWorker(input: PublicationIdentity) {
  const { publicationKind, requestId } = input;
  const result = await executeExistingOpenClawStateRead(
    {},
    { type: "githubPublication.lifecycle", publicationKind, requestId },
    { current: true },
  );
  if (!result) {
    throw new Error("GitHub publication requester metadata is unavailable.");
  }
  return result.lifecycle;
}

export async function prepareUnfinishedGitHubPublicationKeys(env?: NodeJS.ProcessEnv) {
  const context = captureOpenClawStateReadWorkerContext({ env });
  return prepareGitHubPublicationMaintenanceRead(context.admission, async () => {
    const result = await executeExistingOpenClawStateRead(
      { env },
      { type: "githubPublications.maintenanceKeys", input: undefined },
      { context, current: true },
    );
    return result?.sessionKeys ?? [];
  });
}
