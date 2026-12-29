/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import {
  createChatMessageHarness,
  type RenderMessageGroupOptions,
} from "./chat-message-render.test-support.tsx";
import {
  createAssistantMessage,
  createMessageGroup,
  createUserMessage,
  type TestMessage,
} from "./chat-message.test-support.ts";

const harness = createChatMessageHarness();
const {
  render,
  requireElement,
  element,
  elements,
  elementText,
  expectCount,
  expectAbsent,
  renderTestMessageGroup,
  renderAssistantMessage,
  renderAssistantMessages,
  renderGroupedMessage,
  renderMarkdownHtml,
  renderStreamingMarkdown,
  markdownRenderMock,
  streamingMarkdownRenderMock,
} = harness;

describe("grouped chat rendering", () => {
  function renderMarkdownAssistant(content: unknown) {
    markdownRenderMock.withImplementation(renderMarkdownHtml, () => {
      renderAssistantMessage(createAssistantMessage(content));
    });
  }

  function renderAssistantEntry(
    key: string,
    message: TestMessage,
    opts: Partial<RenderMessageGroupOptions> = {},
  ) {
    const group = createMessageGroup(message, "assistant", {
      key: "assistant-group",
      messages: [{ key, message }],
      timestamp: Date.now(),
    });
    render(renderTestMessageGroup(group, opts));
  }

  it.each(["live", "cached", "changed"])(
    "preserves reference links in %s recovered media",
    async (mode) => {
      const fullText =
        "[Before][proof]\n\nMEDIA:https://example.com/comparison.png\n\n[After][proof]\n\n[proof]: https://example.com/proof";
      const fullMessage = createAssistantMessage(fullText, { timestamp: 1000 });
      const message = createAssistantMessage("Loading preview", {
        timestamp: 1000,
        __openclaw: { id: "media-recovery", seq: 1, truncated: true },
      });
      markdownRenderMock.withImplementation(renderMarkdownHtml, () => {
        renderAssistantEntry("media-order", message, {
          sessionKey: "agent:main:main",
          ...(mode !== "live"
            ? {
                displayFacts: {
                  forRow: () => ({
                    read: () => ({
                      scope: "cached-media",
                      facts: {
                        recoveredMessage: {
                          source: mode === "changed" ? "Old preview" : "Loading preview",
                          message: fullMessage,
                        },
                      },
                    }),
                    write: vi.fn(),
                  }),
                },
              }
            : {
                loadFullAssistantMessage: async () => null,
                getAssistantMessageExpansion: () => ({
                  status: "loaded",
                  markdown: fullText,
                  message: fullMessage,
                  revision: 1,
                }),
                onToggleAssistantMessageExpanded: vi.fn(),
              }),
        });
      });
      if (mode === "changed") {
        expect(harness.view.textContent).toContain("Loading preview");
        expect(harness.view.textContent).not.toContain("Before");
        expectAbsent(".chat-message-image");
        return;
      }
      await vi.dynamicImportSettled();
      await waitForSolid(() =>
        expect(
          elements(".chat-text a, .chat-message-image").map((node) =>
            node instanceof HTMLImageElement ? "image" : node.textContent,
          ),
        ).toEqual(["Before", "image", "After"]),
      );
      expect(elements<HTMLAnchorElement>(".chat-text a").map((link) => link.href)).toEqual([
        "https://example.com/proof",
        "https://example.com/proof",
      ]);
      expect(harness.view.textContent).not.toContain("Loading preview");
    },
  );

  it.each([40_001, 139_000])(
    "keeps user, assistant, and recovered replies formatted with %i characters",
    async (padding) => {
      const markdown = `## Summary\n\nUse **blue** now.\n\n${"x".repeat(padding)}`;
      await markdownRenderMock.withImplementation(renderMarkdownHtml, async () => {
        for (const role of ["user", "assistant"] as const) {
          const message =
            role === "user"
              ? createUserMessage(markdown, { timestamp: 1_000 })
              : createAssistantMessage(markdown, { timestamp: 1_000 });
          renderGroupedMessage(message, role);
          await waitForSolid(() => expect(element(".chat-text h2")?.textContent).toBe("Summary"));
          expectAbsent(".markdown-plain-text-fallback");
          expect(element(".chat-text strong")?.textContent).toBe("blue");
        }
        renderAssistantEntry(
          `recovered-${padding}`,
          createAssistantMessage("Loading preview", {
            timestamp: 1_000,
            __openclaw: { id: `recovered-${padding}`, seq: 1, truncated: true },
          }),
          {
            sessionKey: "agent:main:main",
            loadFullAssistantMessage: async () => null,
            getAssistantMessageExpansion: () => ({
              status: "loaded",
              markdown,
              message: createAssistantMessage(markdown),
              revision: 1,
            }),
            onToggleAssistantMessageExpanded: vi.fn(),
          },
        );
        await waitForSolid(() => expect(element(".chat-text h2")?.textContent).toBe("Summary"));
        expectAbsent(".markdown-plain-text-fallback");
        expect(element(".chat-text strong")?.textContent).toBe("blue");
      });
    },
  );

  it("keeps long replies formatted across streaming, completion, and recovery", async () => {
    const markdown = `## Summary\n\n| Metric | Value |\n| --- | --- |\n| Rows | 42 |\n\n${"x".repeat(40_000)}\n\n**Done** with [docs](https://example.com/docs) and ![Diagram](https://example.com/diagram.png)\n`;
    expect(markdown.length).toBeGreaterThan(40_000);
    const assertFormatted = () => {
      expectAbsent(".markdown-plain-text-fallback", ".chat-text img");
      expect(element(".chat-text h2")?.textContent).toBe("Summary");
      expectCount(".chat-text table", 1);
      expect(element(".chat-text strong")?.textContent).toBe("Done");
      expect(element('.chat-text a[href="https://example.com/docs"]')?.textContent).toBe("docs");
      expect(element(".chat-text .markdown-external-image a")?.getAttribute("href")).toBe(
        "https://example.com/diagram.png",
      );
    };
    const draw = (isStreaming: boolean) => {
      const message = createAssistantMessage(markdown, { timestamp: 1000 });
      const group = createMessageGroup(message, "assistant", { key: "long-markdown", isStreaming });
      render(renderTestMessageGroup(group));
    };
    await markdownRenderMock.withImplementation(renderMarkdownHtml, async () => {
      await streamingMarkdownRenderMock.withImplementation(renderStreamingMarkdown, async () => {
        draw(true);
        await vi.dynamicImportSettled();
        await waitForSolid(() => expect(element(".chat-text h2")?.textContent).toBe("Summary"));
        assertFormatted();
        draw(false);
        await waitForSolid(() => expect(element(".chat-text h2")?.textContent).toBe("Summary"));
        assertFormatted();
        renderAssistantEntry(
          "long-recovered",
          createAssistantMessage("Loading preview", {
            timestamp: 1000,
            __openclaw: { id: "long-recovered", seq: 1, truncated: true },
          }),
          {
            sessionKey: "agent:main:main",
            loadFullAssistantMessage: async () => null,
            getAssistantMessageExpansion: () => ({
              status: "loaded",
              markdown,
              message: createAssistantMessage(markdown),
              revision: 1,
            }),
            onToggleAssistantMessageExpanded: vi.fn(),
          },
        );
        await waitForSolid(() => expect(element(".chat-text h2")?.textContent).toBe("Summary"));
        assertFormatted();
      });
    });
  });

  it("keeps bracketed Markdown above the JSON shortcut bound formatted", async () => {
    const markdown = `[Contents](https://example.com/docs)\n\n## Report\n\n${"x".repeat(50_000)}\n\n[end]\n`;
    expect(markdown.length).toBeGreaterThan(40_000);
    await markdownRenderMock.withImplementation(renderMarkdownHtml, async () => {
      renderAssistantMessage(createAssistantMessage(markdown));
      await waitForSolid(() => expect(element(".chat-text h2")?.textContent).toBe("Report"));
      expectAbsent(
        ".code-block-json-tree",
        ".code-block-json-modes",
        ".markdown-plain-text-fallback",
      );
      expect(element('.chat-text a[href="https://example.com/docs"]')?.textContent).toBe(
        "Contents",
      );
    });
  });

  it("keeps list structure across an assistant image", async () => {
    markdownRenderMock.withImplementation(renderMarkdownHtml, () => {
      renderAssistantEntry(
        "list-image",
        createAssistantMessage("1. First\nMEDIA:https://example.com/first.png\n1. Second"),
      );
    });
    const list = requireElement(".chat-text ol", HTMLOListElement);
    expect(list.querySelectorAll(":scope > li")).toHaveLength(2);
    await vi.dynamicImportSettled();
    await waitForSolid(() =>
      expect(list.querySelector("li:first-child .chat-message-image")).not.toBeNull(),
    );
    expect(list.querySelector("li:last-child")?.textContent).toBe("Second");
  });

  it("suppresses a whole thinking region spanning assistant media", async () => {
    renderMarkdownAssistant([
      { type: "text", text: "<thinking>Hidden before" },
      { type: "image", url: "https://example.com/hidden-before.png" },
      { type: "text", text: "Hidden middle" },
      { type: "image", url: "https://example.com/hidden-after.png" },
      { type: "text", text: "Hidden after</thinking>\n\nVisible answer" },
    ]);
    expect(elementText(".chat-text")?.trim()).toBe("Visible answer");
    await vi.dynamicImportSettled();
    await waitForSolid(() => expectCount(".chat-message-image", 0));
  });

  it("keeps literal media-marker text distinct from assistant image positions", async () => {
    renderMarkdownAssistant(
      "Literal OPENCLAWMEDIASLOT0END\n\nMEDIA:https://example.com/real.png\n\nDone",
    );
    expect(harness.view.textContent).toContain("Literal OPENCLAWMEDIASLOT0END");
    expect(harness.view.textContent).not.toContain("OPENCLAWMEDIASLOTX");
    await vi.dynamicImportSettled();
    await waitForSolid(() => expectCount(".chat-message-image", 1));
  });

  it("keeps an inline image mounted while the following paragraph streams and completes", async () => {
    const renderTurn = (tail: string, isStreaming: boolean) => {
      const message = createAssistantMessage(
        `**Before**\nMEDIA:https://example.com/stream.png\n\n${tail}`,
        { timestamp: 1000 },
      );
      const group = createMessageGroup(message, "assistant", { key: "stream-media", isStreaming });
      render(renderTestMessageGroup(group));
    };
    await markdownRenderMock.withImplementation(renderMarkdownHtml, async () => {
      await streamingMarkdownRenderMock.withImplementation(renderStreamingMarkdown, async () => {
        renderTurn("Checking", true);
        await vi.dynamicImportSettled();
        const image = await waitForSolid(() =>
          requireElement(".chat-message-image", HTMLImageElement),
        );
        expect(requireElement(".chat-bubble", HTMLElement).classList.contains("fade-in")).toBe(
          false,
        );
        expect(requireElement(".chat-group", HTMLElement).dataset.chatRowKey).toBeTruthy();
        renderTurn("Checking the result.", true);
        expect(element(".chat-message-image")).toBe(image);
        renderTurn("Checking the result.", false);
        expect(element(".chat-message-image")).toBe(image);
        expect(elementText(".chat-text")).toContain("Checking the result.");
      });
    });
  });

  it("uses the visible caption direction when an assistant image comes first", () => {
    renderMarkdownAssistant(
      "MEDIA:https://example.com/preview.png\n\n<thinking>Hidden English</thinking>שלום",
    );
    expect(element(".chat-text")?.getAttribute("dir")).toBe("rtl");
    expect(elementText(".chat-text")?.trim()).toBe("שלום");
  });

  function renderAssistantDisclosureActionFixture(
    options: Partial<RenderMessageGroupOptions>,
    message: TestMessage = {},
    text = "Assistant preview\n...(truncated)...",
  ) {
    renderAssistantMessage(
      createAssistantMessage(text, {
        __openclaw: { id: "assistant-disclosure-actions", seq: 1, truncated: true },
        ...message,
      }),
      {
        sessionKey: "agent:main:main",
        loadFullAssistantMessage: async () => null,
        getAssistantMessageExpansion: () => ({
          status: "loaded",
          markdown: "Complete assistant message beyond the transcript preview.",
          revision: 1,
        }),
        onToggleAssistantMessageExpanded: vi.fn(),
        ...options,
      },
    );
    return { preview: text };
  }

  it("keeps loaded assistant thinking private while bounding reply context", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } } as unknown as Navigator);
    const onReply = vi.fn();
    const visibleMessage = `${"a".repeat(499)}😀 full loaded answer`;
    renderAssistantDisclosureActionFixture({
      onReply,
      getAssistantMessageExpansion: () => ({
        status: "loaded",
        markdown: `<thinking>private loaded reasoning</thinking>${visibleMessage}`,
        revision: 1,
      }),
    });

    requireElement(".chat-group-footer-actions .chat-copy-btn", HTMLButtonElement).click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(visibleMessage));

    requireElement(
      '.chat-group-footer-actions [aria-label="Reply to message"]',
      HTMLButtonElement,
    ).click();
    expect(onReply).toHaveBeenCalledWith({
      messageId: "assistant-message",
      senderLabel: "OpenClaw",
      sourceMessageId: "assistant-disclosure-actions",
      text: "a".repeat(499),
    });
    expect(element(".chat-bubble")?.dataset.messageText).toBe(visibleMessage);
  });

  it("does not restore a disclosure control for hidden-only loaded assistant text", () => {
    const onReply = vi.fn();
    const onToggleAssistantMessageExpanded = vi.fn();
    const privateThinking = "private expanded reasoning only";
    const { preview } = renderAssistantDisclosureActionFixture({
      onReply,
      onToggleAssistantMessageExpanded,
      getAssistantMessageExpansion: () => ({
        status: "loaded",
        markdown: `<thinking>${privateThinking}</thinking>`,
        revision: 1,
      }),
    });

    expect(elementText(".chat-text")?.trim()).toBe("");
    expect(harness.view.textContent).not.toContain(privateThinking);
    expect(harness.view.textContent).not.toContain(preview);
    expectAbsent(
      ".chat-group-footer-actions .chat-copy-btn",
      '[aria-label="Reply to message"]',
      ".chat-message-disclosure__toggle",
    );
    expect(element(".chat-bubble")?.hasAttribute("data-message-text")).toBe(false);
    expect(onToggleAssistantMessageExpanded).not.toHaveBeenCalled();
  });

  it("admits one full-message load for repeated source projections in a group", () => {
    const previews = ["First projection", "Updated projection"];
    let loading = false;
    const onToggleAssistantMessageExpanded = vi.fn(() => {
      loading = true;
    });
    renderAssistantMessages(
      previews.map((text) =>
        createAssistantMessage(text, {
          __openclaw: { id: "shared-source", truncated: true },
        }),
      ),
      {
        sessionKey: "global",
        loadFullAssistantMessage: async () => null,
        getAssistantMessageExpansion: () =>
          loading ? { status: "loading", revision: 1 } : undefined,
        onToggleAssistantMessageExpanded,
      },
    );

    expect(onToggleAssistantMessageExpanded).toHaveBeenCalledTimes(1);
    expect(onToggleAssistantMessageExpanded).toHaveBeenCalledWith("shared-source");
    expect(elements(".chat-text").map((node) => node.textContent)).toEqual(previews);
  });

  it("retries a failed full-message load while attempts remain", () => {
    const onToggleAssistantMessageExpanded = vi.fn();
    renderAssistantDisclosureActionFixture({
      getAssistantMessageExpansion: () => ({ status: "error", revision: 2 }),
      onToggleAssistantMessageExpanded,
    });
    expect(onToggleAssistantMessageExpanded).toHaveBeenCalledWith("assistant-disclosure-actions");
  });

  it("does not fetch full content for mirrored message-tool replies", () => {
    const onToggleAssistantMessageExpanded = vi.fn();
    renderAssistantDisclosureActionFixture(
      {
        sessionKey: "global",
        getAssistantMessageExpansion: () => undefined,
        onToggleAssistantMessageExpanded,
      },
      { openclawMessageToolMirror: { toolName: "message", toolCallId: "call-1" } },
      "mirrored text\n...(truncated)...",
    );

    expectAbsent(".chat-message-disclosure__toggle");
    expect(onToggleAssistantMessageExpanded).not.toHaveBeenCalled();
  });

  it("keeps the oversized notice visible when assistant recovery exhausts", () => {
    const onToggleAssistantMessageExpanded = vi.fn();
    renderAssistantDisclosureActionFixture(
      {
        sessionKey: "global",
        getAssistantMessageExpansion: () => ({ status: "error", revision: 6 }),
        onToggleAssistantMessageExpanded,
      },
      { __openclaw: { id: "oversized-assistant-error", truncated: true, reason: "oversized" } },
      "[chat.history omitted: message too large]",
    );

    expect(elementText(".chat-text")).toContain("This message is too large to display here.");
    expect(harness.view.textContent).not.toContain("[chat.history omitted");
    expect(elementText(".chat-message-load-error")).toContain(
      "Couldn’t load the full message. Try again.",
    );
    expect(onToggleAssistantMessageExpanded).not.toHaveBeenCalled();
    requireElement(".chat-message-load-error__retry", HTMLButtonElement).click();
    expect(onToggleAssistantMessageExpanded).toHaveBeenCalledWith("oversized-assistant-error");
  });
});
