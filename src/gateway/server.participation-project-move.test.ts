import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import * as admittedContext from "../agents/admitted-run-context.js";
import { requireGit } from "../agents/worktrees/git.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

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
