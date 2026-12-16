import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import * as admittedContext from "../agents/admitted-run-context.js";
import { requireGit } from "../agents/worktrees/git.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import * as terminalPty from "../process/terminal-pty.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as workspaceCommit from "./session-lifecycle-preparation.js";
import * as workspaceBlockers from "./session-work-blocker.js";
import * as worktreePreparation from "./session-worktree-preparation.js";
import { makeFakePty } from "./terminal/session-manager.test-helpers.js";

it("lets an invited participant move the conversation into a project their role grants", async ({
  signal,
}) => {
  const authorityReads = vi.spyOn(admittedContext, "readAdmittedRunOperatorAuthority");
  await withInvitedGuestGateway(
    signal,
    async ({ sender, invited, carol, providerReplies, state }) => {
      const repository = path.join(state.root, "private-project");
      await fs.mkdir(repository);
      await requireGit(repository, ["init", "-b", "main"]);
      await fs.writeFile(path.join(repository, "marker.txt"), "PROJECT_MARKER\n");
      await requireGit(repository, ["add", "."]);
      await requireGit(repository, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-m",
        "Project base",
      ]);
      const project = await sender.request<{ id: string }>(
        "projects.register",
        { path: repository, name: "Private project" },
        { signal },
      );
      const { key } = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Guest move", visibility: "shared" },
        { signal },
      );
      const target = { agentId: "main", sessionKey: key };
      await sender.request(
        "session.members.add",
        { ...target, identityId: carol.id, access: "send" },
        { signal },
      );
      const prompt = "What does marker.txt say in the private project?";
      const answer = "The marker says PROJECT_MARKER.";
      let moveRequests = 0;
      let moveOutput: string | undefined;
      providerReplies.reply = (body, response) => {
        const request = JSON.parse(body) as {
          input: Array<{ type?: string; name?: string; call_id?: string; output?: string }>;
          tools?: Array<{ name: string }>;
        };
        const output = request.input.findLast((item) => item.type === "function_call_output");
        const move = request.input.find(
          (item) => item.type === "function_call" && item.name === "session_project",
        );
        if (move?.call_id && output?.call_id === move.call_id) {
          moveOutput = output.output;
          if (body.includes(prompt) && moveOutput?.includes('"status":"moved"')) {
            writeToolCall(response, "read", { path: "marker.txt" });
            return;
          }
        } else if (
          body.includes(prompt) &&
          !output &&
          request.tools?.some((tool) => tool.name === "session_project")
        ) {
          moveRequests++;
          writeToolCall(response, "session_project", { action: "move", projectId: project.id });
          return;
        }
        writeOpenAiResponsesText(response, {
          text: output?.output?.includes("PROJECT_MARKER") ? answer : "No completed result.",
          messageId: "guest-move-answer",
          responseId: "guest-move-response",
        });
      };
      await invited.request(
        "chat.send",
        { ...target, message: prompt, idempotencyKey: "guest-project-move" },
        { signal },
      );
      await expect.poll(() => moveOutput, { timeout: 45_000 }).toBeDefined();
      expect(moveOutput).toContain('"status":"moved"');
      await expect
        .poll(
          async () => {
            const { messages } = await invited.request<{
              messages: { role: string; content?: { type: string; text?: string }[] }[];
            }>("chat.history", target, { signal });
            return messages
              .filter((message) => message.role === "assistant")
              .flatMap((message) => message.content ?? [])
              .filter((block) => block.type === "text")
              .map((block) => block.text);
          },
          { timeout: 45_000 },
        )
        .toEqual([answer]);
      expect(moveRequests).toBe(1);
      const { sessions } = await sender.request<{
        sessions: Array<{ key: string; projectId?: string }>;
      }>("sessions.list", { agentId: "main" }, { signal });
      expect(sessions.find((session) => session.key === key)?.projectId).toBe(project.id);
      const participant = authorityReads.mock.results.flatMap((result) =>
        result.type === "return" && result.value?.profileId === carol.id ? [result.value] : [],
      );
      expect(participant.at(-1)?.participationCeiling?.source?.root).not.toBe(state.workspaceDir);
    },
    {
      maxInvitedAccess: "send",
      invitedScopes: ["operator.sessions.read", "operator.sessions.write"],
      invitedProjects: "*",
      tools: { profile: "minimal", alsoAllow: ["read", "session_project"] },
    },
  );
});

it("keeps a failed continuation distinct from the project move outcome in saved chat", async ({
  signal,
}) => {
  const pty = makeFakePty();
  using spawn = vi.spyOn(terminalPty, "spawnTerminalPty").mockResolvedValue(pty);
  await withInvitedGuestGateway(
    signal,
    async ({ sender, providerReplies, state }) => {
      const repository = path.join(state.root, "sample-project");
      await fs.mkdir(repository);
      await requireGit(repository, ["init", "-b", "main"]);
      await requireGit(repository, [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Project base",
      ]);
      const project = await sender.request<{ id: string }>(
        "projects.register",
        { path: repository, name: "Sample project" },
        { signal },
      );
      const continuationDiagnostic = "Fixture could not enqueue the continuation";
      const terminalDetail = "a terminal is still open for this conversation";
      const terminalDiagnostic = `This conversation still has background work, a child or a terminal: ${terminalDetail}.`;
      const enqueue = sessionEvents.enqueueSessionEventForHost;
      using continuation = vi
        .spyOn(sessionEvents, "enqueueSessionEventForHost")
        .mockImplementation((text, options) => {
          if (options.source === "tool_handoff") {
            throw new Error(continuationDiagnostic);
          }
          return enqueue(text, options);
        });
      const commitWorkspace = workspaceCommit.commitPreparedSessionWorkspace;
      using commit = vi.spyOn(workspaceCommit, "commitPreparedSessionWorkspace");
      using prepare = vi.spyOn(worktreePreparation, "prepareSessionWorktree");
      const notices: string[][] = [];
      for (const outcome of [
        "moved",
        "declined",
        "unknown",
        "terminal",
        "missing-clone",
        "missing-checkout",
      ] as const) {
        continuation.mockClear();
        commit.mockClear();
        prepare.mockClear();
        if (outcome === "unknown") {
          commit.mockImplementationOnce(async (params) => {
            await commitWorkspace(params);
            // The same guard can run late through the binding's source callbacks.
            using lateBlocker = vi
              .spyOn(workspaceBlockers, "findSessionWorkspaceBlocker")
              .mockReturnValueOnce({
                kind: "terminal",
                detail: terminalDetail,
              });
            try {
              params.assertCurrent();
            } finally {
              expect(lateBlocker).toHaveBeenCalledOnce();
            }
            throw new Error("Fixture expected the workspace guard to reject the late blocker");
          });
        }
        const { key: sessionKey } = await sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: `Project move: ${outcome}` },
          { signal },
        );
        const target = { agentId: "main", sessionKey };
        const terminal =
          outcome === "terminal"
            ? await sender.request<{ sessionId: string }>(
                "terminal.open",
                { ...target, cols: 80, rows: 24 },
                { signal },
              )
            : undefined;
        const projectId = outcome === "declined" ? "unavailable-project" : project.id;
        const missingCheckout =
          outcome === "missing-checkout" ? await fs.realpath(repository) : undefined;
        if (missingCheckout) {
          // Keep the registration; make only the registered checkout path unavailable.
          await fs.rename(repository, path.join(state.root, "relocated-project"));
        }
        const prompt = `Move this conversation into the sample project (${outcome}).`;
        let moveRequests = 0;
        providerReplies.reply = (body, response) => {
          const request = JSON.parse(body) as { tools?: Array<{ name: string }> };
          if (
            body.includes(prompt) &&
            request.tools?.some((tool) => tool.name === "session_project")
          ) {
            moveRequests++;
            writeToolCall(response, "session_project", {
              action: "move",
              projectId,
              ...(outcome === "missing-clone" ? { checkout: "missing-clone" } : {}),
            });
          } else {
            writeOpenAiResponsesText(response, {
              text: "Sample response.",
              messageId: "project-notice-fixture",
              responseId: "project-notice-fixture",
            });
          }
        };
        const readHistory = () =>
          sender.request<{
            sessionId: string;
            messages: Array<{
              role: string;
              customType?: string;
              details?: { projectName?: string };
              content?: { type: string; text?: string }[];
            }>;
          }>("chat.history", target, { signal });
        const { sessionId } = await readHistory();
        const readNotice = (history: Awaited<ReturnType<typeof readHistory>>) =>
          history.messages
            .filter((message) => message.role === "assistant")
            .flatMap((message) => message.content ?? [])
            .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []));
        await sender.request(
          "chat.send",
          { ...target, message: prompt, idempotencyKey: `project-notice-${outcome}` },
          { signal },
        );
        await expect
          .poll(async () => readNotice(await readHistory()), { timeout: 20_000 })
          .not.toEqual([]);
        const history = await readHistory();
        notices.push(readNotice(history));
        expect(history.sessionId).toBe(sessionId);
        const recordedBinding = loadSessionEntryReadOnly(target)?.projectId;
        const didNotMove = outcome !== "moved" && outcome !== "unknown";
        expect(recordedBinding).toBe(didNotMove ? undefined : project.id);
        expect(moveRequests).toBe(1);
        expect(commit).toHaveBeenCalledTimes(didNotMove ? 0 : 1);
        expect(prepare).toHaveBeenCalledTimes(didNotMove ? 0 : 1);
        if (terminal) {
          const { sessions } = await sender.request<{
            sessions: Array<{ sessionId: string; attached: boolean }>;
          }>("terminal.list", {}, { signal });
          expect(sessions).toEqual([
            expect.objectContaining({ sessionId: terminal.sessionId, attached: true }),
          ]);
          expect(spawn).toHaveBeenCalledOnce();
          expect(pty.killed).toBe(false);
          expect(pty.writes).toEqual([]);
        }
        expect(continuation).toHaveBeenCalledTimes(1);
        const [resumeText, resume] = continuation.mock.calls[0]!;
        expect(resume).toMatchObject({
          source: "tool_handoff",
          sessionKey,
          replyExpectation: "optional",
        });
        const marker = history.messages.filter(
          (message) => message.customType === "openclaw.project-move",
        );
        if (outcome === "moved") {
          expect(marker).toEqual([
            expect.objectContaining({ details: { projectName: "Sample project" } }),
          ]);
          expect(JSON.parse(resume.completedToolCall!.result)).toMatchObject({
            status: "moved",
            projectId,
          });
          expect(resumeText).toContain(resume.completedToolCall!.result);
        } else {
          expect(marker).toEqual([]);
          expect(resume.completedToolCall).toBeUndefined();
          expect(resumeText).toContain(
            JSON.stringify({
              ok: false,
              error:
                outcome === "declined"
                  ? "Project unavailable-project is not available to you; nothing was moved."
                  : outcome === "terminal"
                    ? `${terminalDiagnostic} Finish that work, then move again; nothing was stopped or moved.`
                    : missingCheckout
                      ? `project ${project.id} is unavailable (project path does not exist: ${missingCheckout}); update the agent workspace path or re-register the project`
                      : outcome === "missing-clone"
                        ? "missing-clone is not a Git checkout with a commit in this conversation's workspace; nothing was moved."
                        : terminalDiagnostic,
            }),
          );
        }
      }
      expect(notices).toEqual([
        [
          "OpenClaw couldn’t continue automatically after the move. Send a message here to continue.",
        ],
        [
          "This conversation didn’t move because that project isn’t available. Choose another project, or ask whoever manages this one to make it available.",
        ],
        [
          "OpenClaw couldn’t confirm the move. Send a message here to check the current project before asking to move again.",
        ],
        ["This conversation didn’t move. Close its open terminal before asking to move again."],
        [
          "This conversation didn’t move. Name a valid clone of this project in this chat’s workspace, or ask to move without carrying edits if you don’t want to bring them.",
        ],
        [
          "This conversation didn’t move because that project isn’t available. Choose another project, or ask whoever manages this one to make it available.",
        ],
      ]);
    },
    { tools: { profile: "minimal", alsoAllow: ["session_project"] } },
  );
});
