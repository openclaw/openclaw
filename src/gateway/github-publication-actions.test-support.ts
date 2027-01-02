// oxfmt-ignore
import {
  commandResult,
  githubPublicationTestMocks,
  SESSION_ID,
  SESSION_KEY,
} from "./github-publication.test-support.js";
import { randomUUID } from "node:crypto";
import { assert, expect, onTestFinished, vi } from "vitest";
import type { SandboxContext } from "../agents/sandbox/types.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createGitHubPublishTool } from "../agents/tools/github-publish-tool.js";
import type { InProcessGatewayCaller } from "../agents/tools/in-process-gateway.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { admitGitHubPublicationRequester } from "./github-publication-requester.js";
import {
  createGitHubPublicationRequesterFixture,
  createRequesterPublicationFixture,
} from "./github-publication-requester.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

const mocks = githubPublicationTestMocks();

const toolTransport = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return new AsyncLocalStorage<InProcessGatewayCaller>();
});
vi.mock("../agents/tools/in-process-gateway.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/tools/in-process-gateway.js")>();
  const callInProcessGatewayTool: InProcessGatewayCaller = async <T>(
    ...args: Parameters<InProcessGatewayCaller>
  ): Promise<T> => await (toolTransport.getStore() ?? actual.callInProcessGatewayTool)<T>(...args);
  return { ...actual, callInProcessGatewayTool };
});

export function withPublicationToolTransport<T>(call: InProcessGatewayCaller, run: () => T): T {
  return toolTransport.run(call, run);
}
const checkpoint = vi.hoisted(() => vi.fn());
export const publicationCheckpoint = checkpoint;
vi.mock("./worker-environments/session-repository-checkpoints.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("./worker-environments/session-repository-checkpoints.js")
    >();
  return {
    ...actual,
    withSessionRepositoryPublicationCheckpoint: (...args: unknown[]) => checkpoint(...args),
  };
});

export async function createPublicationActionFixture(
  backend: "local" | "repository" = "local",
  publicationParent?: string,
) {
  const f = await createRequesterPublicationFixture(checkpoint, backend, {
    sessionId: SESSION_ID,
    sessionKey: SESSION_KEY,
  });
  let requester = f.guest;
  if (publicationParent) {
    const parent = { agentId: "main", sessionKey: publicationParent };
    const sourceEntry = loadSessionEntryReadOnly(f.guestSource.session)!;
    const origin = { ...parent, sessionId: randomUUID(), lifecycleRevision: randomUUID() };
    await upsertSessionEntryCore(parent, {
      sessionId: origin.sessionId,
      lifecycleRevision: origin.lifecycleRevision,
      createdActor: sourceEntry.createdActor,
      sandbox: sourceEntry.sandbox,
      updatedAt: 1,
    });
    mocks.persistedSessionKeys.add(publicationParent);
    await upsertSessionEntryCore(f.guestSource.session, { parentSessionKey: publicationParent });
    const original = await createGitHubPublicationRequesterFixture({
      ...parent,
      profileId: f.guestProfile,
      scopes: f.guest.snapshot.scopes,
    });
    const transferred = await admitGitHubPublicationRequester(f.guestSource.session, {
      transfer: original.requester,
      origin,
      getCommittedRuntimeConfig: original.context.getCommittedRuntimeConfig,
    });
    onTestFinished(transferred.release);
    requester = transferred.requester;
  }
  const publication = await f.coordinator.requestForSessionV2(
    f.request(randomUUID(), requester, "Publish session work"),
  );
  assert(publication.status === "published", "Publication fixture did not publish");
  const writerSource =
    backend === "repository"
      ? await createGitHubPublicationRequesterFixture({
          profileId: f.maintainerProfile,
          scopes: ["operator.write"],
          sessionKey: SESSION_KEY,
          agentId: "main",
        })
      : f.maintainerSource;
  const creation = mocks.runCommand.mock.calls.findLast(
    ([argv]) => argv.includes("POST") && argv.some((arg: string) => arg.endsWith("/pulls")),
  )!;
  const { body, title }: { body: string; title: string } = JSON.parse(creation[1]!.input as string);
  const state = {
    body,
    node_id: "PR_fixture",
    number: Number(publication.url.split("/").at(-1)),
    user: { id: 42 },
    title,
    html_url: publication.url,
    state: "open",
    draft: true,
    merged: false,
    head: {
      ref: publication.branch,
      sha: publication.headCommit,
      repo: { full_name: publication.repository },
    },
    base: { ref: "main", repo: { full_name: publication.repository } },
    mergeable: true,
    mergeable_state: "clean",
    merge_commit_sha: "d".repeat(40),
  };
  const writes: { action: string; input: Record<string, unknown> }[] = [];
  let beforeRead: (() => Promise<void>) | undefined;
  let rejectMerge: ReturnType<typeof commandResult> | Error | undefined;
  let rejectClose = false;
  let rejectEdit = false;
  let loseResponse = false;
  let reviewResponse: ReturnType<typeof commandResult> | undefined;
  const commits: Record<string, unknown>[] = [];
  const previous = mocks.runCommand.getMockImplementation()!;
  mocks.runCommand.mockImplementation(async (argv: string[], options?: { input?: string }) => {
    if (argv[0] !== "gh" || !argv.includes("--method")) {
      return await previous(argv, options);
    }
    if (argv.includes("GET") && argv.some((arg) => /\/pulls\/\d+\/commits\?/u.test(arg))) {
      return commandResult(commits.map((commit) => JSON.stringify(commit)).join("\n"));
    }
    const pullRequest = argv.some((arg) => /\/pulls\/\d+$/u.test(arg));
    if (argv.includes("GET") && pullRequest) {
      await beforeRead?.();
      return commandResult(JSON.stringify(state));
    }
    const recordWrite = (action: string) => {
      const input: Record<string, unknown> = JSON.parse(options!.input!);
      writes.push({ action, input });
    };
    let response = commandResult("{}");
    if (argv.includes("POST") && argv.some((arg) => /\/issues\/\d+\/comments$/u.test(arg))) {
      recordWrite("request_review");
      response =
        reviewResponse ??
        commandResult(
          JSON.stringify({
            id: 123,
            html_url: `${publication.url}#issuecomment-123`,
            body: "@clawsweeper re-review",
            user: { id: 42 },
          }),
        );
    } else if (argv.includes("graphql")) {
      recordWrite("ready");
      state.draft = false;
    } else if (argv.some((arg) => arg.endsWith("/merge"))) {
      recordWrite("merge");
      if (rejectMerge) {
        if (rejectMerge instanceof Error) {
          throw rejectMerge;
        }
        return rejectMerge;
      }
      state.merged = true;
      state.state = "closed";
      state.merge_commit_sha = "e".repeat(40);
    } else if (argv.includes("PATCH") && pullRequest) {
      const input: Record<string, unknown> = JSON.parse(options!.input!);
      const edit = input.state === undefined;
      writes.push({ action: edit ? "edit" : "close", input });
      if (edit ? rejectEdit : rejectClose) {
        return commandResult('{"message":"Resource not accessible"}', 1);
      }
      if (edit) {
        for (const key of ["title", "body"] as const) {
          if (typeof input[key] === "string") {
            state[key] = input[key];
          }
        }
      } else {
        state.state = "closed";
      }
    } else {
      return await previous(argv, options);
    }
    if (loseResponse) {
      throw new Error("Connection closed after GitHub accepted the write");
    }
    return response;
  });
  return {
    ...f,
    publication,
    state,
    commits,
    writes,
    invoke: createPublicationActionInvoker(f, writerSource),
    expected: { requestId: publication.requestId, expectedHeadCommit: publication.headCommit },
    onRead: (callback: () => Promise<void>) => void (beforeRead = callback),
    rejectMerge(
      result: ReturnType<typeof commandResult> | Error = commandResult(
        '{"message":"Required checks have not passed"}',
        1,
      ),
    ) {
      rejectMerge = result;
    },
    rejectEdit: () => void (rejectEdit = true),
    rejectClose: () => void (rejectClose = true),
    reviewResponse: (result: ReturnType<typeof commandResult>) => void (reviewResponse = result),
    loseResponse: () => void (loseResponse = true),
  };
}

export function createPublicationActionInvoker(
  f: Awaited<ReturnType<typeof createRequesterPublicationFixture>>,
  writerSource = f.maintainerSource,
) {
  return async (
    actor: "guest" | "admin" | "writer",
    args: Record<string, unknown>,
    source = SESSION_KEY,
    invocation: {
      raw?: boolean;
      client?: typeof f.guestSource.client;
      sandbox?: SandboxContext;
    } = {},
  ) => {
    const principal =
      actor === "guest" ? f.guestSource : actor === "writer" ? writerSource : f.maintainerSource;
    const client = invocation.client ?? principal.client;
    const context = {
      ...principal.context,
      githubPublicationService: f.coordinator,
    } as GatewayRequestContext;
    const operator = await prepareGatewayOperatorRunAuthority({ client, context });
    const callGateway: InProcessGatewayCaller = async <T>(
      method: string,
      params: Record<string, unknown>,
    ) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: { type: "req", id: randomUUID(), method, params },
        client,
        context,
        isWebchatConnect: () => false,
        respond,
      });
      expect(respond).toHaveBeenCalledOnce();
      const [ok, result, error] = respond.mock.calls[0]!;
      if (!ok) {
        throw new Error(error.message);
      }
      return result as T;
    };
    try {
      return await withPublicationToolTransport(callGateway, () =>
        withGatewayToolCallerIdentity(
          { agentId: "main", sessionKey: source, operatorAuthority: operator?.authority },
          async () =>
            invocation.raw
              ? {
                  content: [],
                  details: await callGateway("sessions.github.action", {
                    sessionKey: source,
                    ...args,
                  }),
                }
              : createGitHubPublishTool({
                  sandbox: invocation.sandbox,
                }).execute("publication-action", args),
        ),
      );
    } finally {
      operator?.release();
    }
  };
}
