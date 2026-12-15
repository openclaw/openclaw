import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import * as admittedContext from "../agents/admitted-run-context.js";
import { requireGit } from "../agents/worktrees/git.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as workspaceCommit from "./session-lifecycle-preparation.js";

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
      const moveDiagnostic = "Fixture lost the move result after commit";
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
      const notices: string[][] = [];
      for (const outcome of ["moved", "declined", "unknown"] as const) {
        continuation.mockClear();
        commit.mockClear();
        if (outcome === "unknown") {
          commit.mockImplementationOnce(async (params) => {
            await commitWorkspace(params);
            throw new Error(moveDiagnostic);
          });
        }
        const { key: sessionKey } = await sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", label: `Project move: ${outcome}` },
          { signal },
        );
        const target = { agentId: "main", sessionKey };
        const projectId = outcome === "declined" ? "unavailable-project" : project.id;
        const prompt = `Move this conversation into the sample project (${outcome}).`;
        let moveRequests = 0;
        providerReplies.reply = (body, response) => {
          const request = JSON.parse(body) as { tools?: Array<{ name: string }> };
          if (
            body.includes(prompt) &&
            request.tools?.some((tool) => tool.name === "session_project")
          ) {
            moveRequests++;
            writeToolCall(response, "session_project", { action: "move", projectId });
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
        expect(loadSessionEntryReadOnly(target)?.projectId).toBe(
          outcome === "declined" ? undefined : project.id,
        );
        expect(moveRequests).toBe(1);
        expect(commit).toHaveBeenCalledTimes(outcome === "declined" ? 0 : 1);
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
                  : moveDiagnostic,
            }),
          );
        }
      }
      expect(notices).toEqual([
        [
          "OpenClaw couldn’t continue automatically after the move. Send a message here to continue.",
        ],
        [
          "This conversation didn’t move because that project isn’t available. Send a message here to continue where you are.",
        ],
        [
          "OpenClaw couldn’t confirm the move. Send a message here to check the current project before asking to move again.",
        ],
      ]);
    },
    { tools: { profile: "minimal", alsoAllow: ["session_project"] } },
  );
});
