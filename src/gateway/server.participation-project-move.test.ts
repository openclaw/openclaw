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
      const prompt = "Move this conversation into the private project.";
      const offered: string[][] = [];
      const outputs: string[] = [];
      let readRequested = false;
      let finished = false;
      providerReplies.reply = (body, response) => {
        const request = JSON.parse(body) as {
          input: Array<{ type?: string; output?: string }>;
          tools?: Array<{ name: string }>;
        };
        const output = request.input.findLast((item) => item.type === "function_call_output");
        if (body.includes("Moved this conversation")) {
          if (!readRequested) {
            readRequested = true;
            writeToolCall(response, "read", { path: "marker.txt" });
            return;
          }
          outputs.push(output?.output ?? "");
          finished = true;
        } else if (body.includes(prompt) && !output) {
          offered.push((request.tools ?? []).map((tool) => tool.name));
          writeToolCall(response, "session_project", { action: "move", projectId: project.id });
          return;
        } else if (output) {
          outputs.push(output.output ?? "");
        }
        writeOpenAiResponsesText(response, {
          text: "Done.",
          messageId: `guest-move-${outputs.length}`,
          responseId: `guest-move-response-${outputs.length}`,
        });
      };
      await invited.request(
        "chat.send",
        { ...target, message: prompt, idempotencyKey: "guest-project-move" },
        { signal },
      );
      await vi.waitFor(
        () => {
          if (!finished) {
            throw new Error("The moved conversation has not resumed.");
          }
        },
        { timeout: 45_000, interval: 100 },
      );
      expect(offered[0]).toContain("session_project");
      expect(outputs.at(-1)).toContain("PROJECT_MARKER");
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
