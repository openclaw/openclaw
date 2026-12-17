import { afterEach, expect, it, vi } from "vitest";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import {
  backgroundCreateOptions,
  createDraftFixture,
  readyChatRoute,
  resetSubmissionMocks,
} from "./draft-submission-flow.test-support.ts";

afterEach(resetSubmissionMocks);

function pasteCard(text: string): ChatAttachment {
  return {
    id: "recipient-card",
    origin: "paste",
    mimeType: "text/plain",
    fileName: "pasted-text-1.txt",
    dataUrl: "data:text/plain;charset=utf-8," + encodeURIComponent(text),
  };
}

it.each(["ordinary", "recipient"] as const)(
  "preserves %s-card whitespace and final recipient ranges after quoting inline text",
  async (kind) => {
    const { context, flow } = createDraftFixture();
    const create = vi.mocked(context.sessions.createResult);
    create.mockResolvedValue({ key: "agent:main:card-created", initialRun: { status: "idle" } });
    vi.mocked(context.navigateAndWait).mockImplementation(readyChatRoute);
    flow.setMessage("  @Alex review \n", [{ profileId: "profile-alex", start: 2, end: 7 }]);
    flow.attachmentDraft.restore([
      {
        id: "selection-quote",
        mimeType: "text/plain",
        selectionAnnotation: {
          text: "Quoted @Other",
          comment: "",
          sessionKey: "agent:source",
          start: 0,
          end: 13,
        },
      },
      {
        ...pasteCard(" \n😀 @Jo full note  \n"),
        mentions:
          kind === "recipient"
            ? [{ profileId: "profile-jo", start: 5, end: 8, access: "send" }]
            : undefined,
      },
    ]);

    await flow.submit();

    const message =
      "> Quoted \\@Other\n\nFrom agent:source\n\n@Alex review\n\n \n😀 @Jo full note  \n";
    expect(create).toHaveBeenCalledExactlyOnceWith(
      {
        agentId: "main",
        idempotencyKey: expect.any(String),
        message,
        mentions: [
          {
            profileId: "profile-alex",
            start: message.indexOf("@Alex"),
            end: message.indexOf("@Alex") + 5,
          },
          ...(kind === "recipient"
            ? [
                {
                  profileId: "profile-jo",
                  start: message.indexOf("@Jo"),
                  end: message.indexOf("@Jo") + 3,
                },
              ]
            : []),
        ],
      },
      backgroundCreateOptions,
    );
  },
);

it.each(["/status", "/not-in-the-command-catalog"])(
  "refuses %s beginning inside a recipient card before creating a session",
  async (command) => {
    const { context, flow } = createDraftFixture();
    flow.setMessage("");
    const text = command + " @Alex";
    const start = text.indexOf("@Alex");
    const card = {
      ...pasteCard(text),
      mentions: [{ profileId: "profile-alex", start, end: start + "@Alex".length }],
    };
    flow.attachmentDraft.restore([card]);
    expect(flow.submitBlock()).toBeUndefined();

    await flow.submit();

    expect(context.sessions.createResult).not.toHaveBeenCalled();
    expect(flow.attachmentDraft.attachments).toEqual([card]);
  },
);

it.each(["command", "incognito", "terminal"] as const)(
  "keeps card-only recipients visible to the %s submission gate",
  async (mode) => {
    const { context, flow } = createDraftFixture(
      mode === "terminal"
        ? {
            data: {
              agentId: "main",
              requestedAgentId: "main",
              catalogId: "cli",
              catalogLabel: "CLI",
              startTerminal: true,
            },
          }
        : {},
    );
    flow.setMessage(mode === "command" ? "/status" : "Review this");
    if (mode === "incognito") {
      flow.setVisibility("incognito");
    }
    const card = {
      ...pasteCard("@Alex review"),
      mentions: [{ profileId: "profile-alex", start: 0, end: 5 }],
    };
    flow.attachmentDraft.restore([card]);

    expect(flow.submitBlock()).toMatchObject({ gate: "mentions-unsupported" });
    await flow.submit();

    expect(context.sessions.createResult).not.toHaveBeenCalled();
    expect(flow.attachmentDraft.attachments).toEqual([card]);
  },
);
