import { describe, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { startConnect } from "../../api/gateway-handshake.test-support.ts";
import { MockWebSocket } from "../../api/gateway-socket.test-support.ts";
import { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  AgentsFilesGetResult,
  AgentsFilesListResult,
  AgentsFilesSetResult,
} from "../../api/types.ts";
import { showToast } from "../../lib/toast.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { gatewaySuccessFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { agentFileValues, setAgentFileValues } from "./agent-file-state.test-helpers.ts";
import { createAgentFilePanel, isAgentFileDirty } from "./files.ts";
import { createAgentSelectionDrafts } from "./selection-drafts.ts";

vi.mock(import("../../lib/toast.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  showToast: vi.fn(() => true),
}));

type FilesState = Parameters<typeof createAgentFilePanel>[0];

function createFixture(request: Parameters<typeof createTestGatewayClient>[0]) {
  const inventory: AgentsFilesListResult = {
    agentId: "main",
    workspace: "workspace",
    files: [{ name: "AGENTS.md", path: "AGENTS.md", missing: false }],
  };
  const state: FilesState = {
    agentsSelectedId: "main",
    agentFileActive: null,
    agentFilesList: null,
    agentsPanel: "files",
    client: createTestGatewayClient(request),
    connected: true,
    requestGeneration: 0,
    agents: {
      recordFile: vi.fn(() => null),
      files: () => ({ list: null, loading: false, read: null }),
      ensureFiles: vi.fn(async () => inventory),
      refreshFiles: vi.fn(async () => inventory),
    },
    agentFilesLoading: false,
    agentFileRead: null,
    agentFileRestoring: null,
    agentFileOutcome: null,
    agentFileEditors: {},
    agentFileConflict: null,
    agentFileSaving: false,
    agentFileWriteRevisions: new Map(),
  };
  const files = createAgentFilePanel(state, { canWrite: () => true, isCurrent: () => true });
  const actions = files.forAgent("main");
  async function startRefresh() {
    void actions.onSelectFile("AGENTS.md");
    const previous = state.agentFileRead;
    const refreshing = files.load("main", true);
    await Promise.resolve();
    const read = state.agentFileRead;
    if (!read || read === previous) {
      throw new Error("Refresh did not admit a content read");
    }
    return {
      completion: Promise.all([refreshing, read]).then(([, outcome]) => outcome.result === true),
    };
  }
  const editor = () => state.agentFileEditors["AGENTS.md"];
  return { state, actions, startRefresh, editor, files };
}

function createFileSelection(state: FilesState, files: ReturnType<typeof createAgentFilePanel>) {
  const selection = createAgentSelectionDrafts(
    Object.assign(state, {
      identityDraft: { name: null, emoji: null, avatar: null },
      identitySaving: false,
      identityOutcome: null,
    }),
    () => {
      state.requestGeneration++;
      files.reset();
    },
  );
  return (selectedId: string) => selection.select({ selectedId, profileId: null });
}

function fileResult(content: string, hash?: string, missing = false): AgentsFilesGetResult {
  return {
    agentId: "main",
    workspace: "workspace",
    file: {
      name: "AGENTS.md",
      path: "AGENTS.md",
      missing,
      content,
      ...(hash ? { hash } : {}),
    },
  };
}

const loadedHash = "a".repeat(64);
const currentHash = "b".repeat(64);
const writtenHash = "c".repeat(64);
const operatorDraft = "original\noperator note";
const appended = "original\nagent appended";
const conflict = () =>
  gatewayRequestError("INVALID_REQUEST", 'agent file "AGENTS.md" changed since it was read', {
    details: { type: "agent_file_conflict", name: "AGENTS.md", currentHash },
  });
const setCall = (
  content: string,
  version: { expectedHash: string } | { expectedMissing: true } = { expectedHash: loadedHash },
) => [
  "agents.files.set",
  { agentId: "main", name: "AGENTS.md", content, expectedWorkspace: "workspace", ...version },
];

describe("agent file requests", () => {
  it.each([
    ["CRLF", "alpha\r\nbeta\r\ngamma", "xalpha\r\nbeta\r\ngamma"],
    ["LF", "alpha\nbeta\ngamma", "xalpha\nbeta\ngamma"],
    ["CR", "alpha\rbeta\rgamma", "xalpha\rbeta\rgamma"],
    ["CR then CRLF", "alpha\rbeta\r\ngamma", "xalpha\rbeta\rgamma"],
    ["CRLF then LF", "alpha\r\nbeta\ngamma", "xalpha\r\nbeta\r\ngamma"],
    ["CRLF then LF with emoji", "alpha\r\n🦞beta\ngamma", "xalpha\r\n🦞beta\r\ngamma"],
    ["LF then CRLF", "alpha\nbeta\r\ngamma", "xalpha\nbeta\ngamma"],
  ])("preserves textarea line endings for %s", async (_style, raw, expected) => {
    const name = "AGENTS.md";
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult(raw, loadedHash))
      .mockResolvedValueOnce({ ok: true, ...fileResult(expected, writtenHash) });
    const { actions, editor } = createFixture(request);
    await actions.onSelectFile(name);
    const textarea = document.createElement("textarea");
    textarea.value = editor()?.draft ?? "";
    const change = (value: string) => {
      textarea.value = value;
      actions.onFileDraftChange(name, textarea.value);
    };
    expect(textarea.value).toBe(raw.replace(/\r\n?/g, "\n"));
    change(`x${textarea.value}`);
    expect(isAgentFileDirty(editor())).toBe(true);
    change(textarea.value.slice(1));
    expect(isAgentFileDirty(editor())).toBe(false);
    expect(editor()?.draft).toBe(raw);
    change(`x${textarea.value}`);
    expect(await actions.onFileSave(name)).toBe(true);
    expect(request.mock.calls.slice(1)).toEqual([setCall(expected)]);
  });

  it.each([
    ["a refresh", "workspace", "one\r\ntwo\nthree", "draft\r\nline"],
    ["selection re-entry", "other", "one\rtwo\r\nthree", "draft\rline"],
  ])(
    "preserves textarea line endings across %s with a dirty draft",
    async (_, workspace, raw, expected) => {
      const name = "AGENTS.md";
      const refreshed = { ...fileResult("new\nsource", currentHash), workspace };
      const request = vi
        .fn()
        .mockResolvedValueOnce(fileResult(raw, loadedHash))
        .mockResolvedValueOnce(refreshed)
        .mockRejectedValueOnce(conflict());
      const { actions, state, files, startRefresh, editor } = createFixture(request);
      await actions.onSelectFile(name);
      actions.onFileDraftChange(name, "draft");

      if (workspace === "workspace") {
        expect(await (await startRefresh()).completion).toBe(true);
      } else {
        const select = createFileSelection(state, files);
        select("research");
        expect(editor()).toBeUndefined();
        select("main");
        expect(editor()?.draft).toBe("draft");
        expect(editor()?.content).toBeUndefined();
        expect(await actions.onSelectFile(name)).toBe(true);
      }

      expect(editor()).toMatchObject({ content: "new\nsource", draft: "draft" });
      actions.onFileDraftChange(name, "draft\nline");
      expect(await actions.onFileSave(name)).toBe(false);
      expect(request.mock.calls.at(-1)).toEqual(setCall(expected));
      expect(state.agentFileConflict).toBe(name);

      actions.onFileDraftChange(name, "one\ntwo\nthree");
      expect(editor()?.draft).toBe(raw);
      if (workspace === "workspace") {
        actions.onFileReset(name);
      } else {
        request.mockResolvedValueOnce(refreshed);
        expect(await actions.onFileReload(name)).toBe(true);
      }
      expect(isAgentFileDirty(editor())).toBe(false);
      expect(state.agentFileConflict).toBeNull();
      actions.onFileDraftChange(name, "after\nrecovery");
      expect(editor()).toMatchObject({
        draft: "after\nrecovery",
        version: { hash: currentHash },
        workspace,
      });
    },
  );

  it.each([
    ["refresh", "CRLF to LF", "a\r\nb", "a\nb", "\n"],
    ["input", "CRLF to LF", "a\r\nb", "a\nb", "\n"],
    ["refresh", "LF to mixed CRLF", "🦞\na\n\n", "🦞\r\na\r\n\r", "\r\n"],
    ["input", "mixed CRLF to CR", "🦞\r\na\n\r", "🦞\ra\r\r", "\r"],
    ["input after conflict", "CR to mixed LF", "a\rb\r\r", "a\nb\r\n\n", "\n"],
  ])("adopts matching refreshed file bytes on %s (%s)", async (phase, _, original, raw, eol) => {
    const name = "AGENTS.md";
    const visible = original.replace(/\r\n?/g, "\n");
    const server = phase === "refresh" ? "x" + raw : raw;
    const request = vi.fn().mockResolvedValueOnce(fileResult(original, loadedHash));
    const { actions, state, editor, startRefresh } = createFixture(request);
    await actions.onSelectFile(name);
    actions.onFileDraftChange(name, "x" + visible);
    expect(isAgentFileDirty(editor())).toBe(true);
    if (phase === "input after conflict") {
      request.mockRejectedValueOnce(conflict());
      expect(await actions.onFileSave(name)).toBe(false);
      expect(state.agentFileConflict).toBe(name);
    }

    request.mockResolvedValueOnce(fileResult(server, currentHash));
    expect(await (await startRefresh()).completion).toBe(true);
    if (phase !== "refresh") {
      expect(isAgentFileDirty(editor())).toBe(true);
      expect(editor()?.version).toEqual({ hash: loadedHash });
      actions.onFileDraftChange(name, visible);
    }
    expect(isAgentFileDirty(editor())).toBe(false);
    expect(editor()).toMatchObject({
      draft: server,
      content: server,
      draftSource: { content: server, separator: eol === "\n" ? undefined : eol },
      version: { hash: currentHash },
      workspace: "workspace",
    });
    expect(state.agentFileConflict).toBeNull();
    expect((await state.agentFileOutcome)?.error).toBeUndefined();

    const expected = "next" + eol + "line";
    actions.onFileDraftChange(name, "next\nline");
    request.mockResolvedValueOnce({ ok: true, ...fileResult(expected, writtenHash) });
    expect(await actions.onFileSave(name)).toBe(true);
    expect(request.mock.calls.at(-1)).toEqual(setCall(expected, { expectedHash: currentHash }));
  });

  it.each([
    ["a visible match in another workspace", "xa\nb", "other"],
    ["an extra terminal newline in the same workspace", "xa\nb\n", "workspace"],
  ])("keeps the guarded draft and conflict for %s", async (_, raw, workspace) => {
    const name = "AGENTS.md";
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult("a\r\nb", loadedHash))
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce({ ...fileResult(raw, currentHash), workspace })
      .mockRejectedValueOnce(conflict());
    const { actions, state, editor, startRefresh } = createFixture(request);
    await actions.onSelectFile(name);
    actions.onFileDraftChange(name, "xa\nb");
    expect(await actions.onFileSave(name)).toBe(false);
    expect(await (await startRefresh()).completion).toBe(true);
    expect(isAgentFileDirty(editor())).toBe(true);
    actions.onFileDraftChange(name, "xa\nb");
    expect(isAgentFileDirty(editor())).toBe(true);
    expect(editor()).toMatchObject({
      draft: "xa\r\nb",
      content: raw,
      workspace: "workspace",
      version: { hash: loadedHash },
    });
    expect(state.agentFileConflict).toBe(name);
    expect(await actions.onFileSave(name)).toBe(false);
    expect(request.mock.calls.at(-1)).toEqual(setCall("xa\r\nb"));
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("refreshes a clean draft after undoing a conflicted edit (%s)", async (_, eol) => {
    const name = "AGENTS.md";
    const original = `a${eol}b`;
    const refreshed = `a${eol}c`;
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult(original, loadedHash))
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce(fileResult(refreshed, currentHash));
    const { actions, state, editor, startRefresh } = createFixture(request);
    await actions.onSelectFile(name);
    actions.onFileDraftChange(name, "xa\nb");
    expect(await actions.onFileSave(name)).toBe(false);
    expect(request.mock.calls.at(-1)).toEqual(setCall("x" + original));

    actions.onFileDraftChange(name, "a\nb");
    expect(editor()).toMatchObject({ draft: original, version: { hash: loadedHash } });
    expect(state.agentFileConflict).toBe(name);

    expect(await (await startRefresh()).completion).toBe(true);
    expect(editor()).toMatchObject({
      draft: refreshed,
      content: refreshed,
      version: { hash: currentHash },
      workspace: "workspace",
    });
    expect(state.agentFileConflict).toBeNull();
    expect((await state.agentFileOutcome)?.error).toBeUndefined();
    expect(isAgentFileDirty(editor())).toBe(false);
  });

  it("keeps a write conflict when input matches a read from before the failed save", async () => {
    const name = "AGENTS.md";
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult("a\r\nb", loadedHash))
      .mockResolvedValueOnce(fileResult("a\nb", writtenHash))
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict());
    const { actions, state, editor, startRefresh } = createFixture(request);
    await actions.onSelectFile(name);
    actions.onFileDraftChange(name, "xa\nb");
    expect(await (await startRefresh()).completion).toBe(true);
    expect(await actions.onFileSave(name)).toBe(false);

    actions.onFileDraftChange(name, "a\nb");
    expect(isAgentFileDirty(editor())).toBe(true);
    expect(state.agentFileConflict).toBe(name);
    expect((await state.agentFileOutcome)?.error).toContain("changed since it was read");
    expect(await actions.onFileSave(name)).toBe(false);
    expect(request.mock.calls.at(-1)).toEqual(setCall("a\r\nb"));
  });

  it.each([false, true])("refreshes inactive files (dirty: %s)", async (dirty) => {
    const name = "SOUL.md";
    const request = vi.fn().mockResolvedValue(fileResult("old"));
    const { actions, state, startRefresh } = createFixture(request);
    await actions.onSelectFile(name);
    actions.onFileDraftChange(name, dirty ? operatorDraft : "old");
    await actions.onSelectFile("AGENTS.md");
    request.mockResolvedValue(fileResult("new"));
    expect(await (await startRefresh()).completion).toBe(true);
    await actions.onSelectFile(name);
    expect(request).toHaveBeenCalledTimes(dirty ? 3 : 4);
    expect(state.agentFileEditors[name]?.draft).toBe(dirty ? operatorDraft : "new");
    if (!dirty) {
      expect(request.mock.calls.at(-1)).toEqual(["agents.files.get", { agentId: "main", name }]);
    } else {
      const saved = createDeferred<AgentsFilesSetResult>();
      request.mockReturnValueOnce(saved.promise);
      actions.onFileDraftChange(name, "submitted");
      const save = actions.onFileSave(name);
      actions.onFileReset(name);
      request.mockResolvedValueOnce(fileResult("updated instructions", currentHash));
      expect(await (await startRefresh()).completion).toBe(true);
      expect(state.agentFileEditors["AGENTS.md"]).toMatchObject({
        draft: "updated instructions",
        version: { hash: currentHash },
      });
      saved.resolve({ ok: true, ...fileResult("submitted") });
      await save;
      expect(state.agentFileEditors[name]).toMatchObject({ draft: "old", content: "submitted" });
    }
  });
  it("toasts only a correlated start refusal for a still-editable ordinary Save", async () => {
    const name = "AGENTS.md";
    const message = "The server could not start the request within 30 seconds. Please try again.";
    const error = {
      code: "UNAVAILABLE",
      message,
      retryable: true,
      details: { reason: "request-start-timeout" },
    };
    vi.mocked(showToast).mockClear();
    vi.stubGlobal("WebSocket", MockWebSocket);
    const transport = new GatewayBrowserClient({ url: "ws://127.0.0.1:18789" });
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult("original", loadedHash))
      .mockImplementationOnce((method, params) => transport.request(method, params))
      .mockRejectedValueOnce(new GatewayRequestError(error))
      .mockImplementationOnce((method, params) => transport.request(method, params));
    const { state, actions, editor } = createFixture(request);
    try {
      const { ws, connectFrame } = await startConnect(transport);
      ws.emitMessage(
        gatewaySuccessFrame(connectFrame.id, gatewayHelloForMethods(["agents.files.set"])),
      );
      await vi.waitFor(() => expect(transport.connected).toBe(true));
      const rejectOnWire = () => {
        const frame = JSON.parse(ws.sent.at(-1) ?? "null") as { id: string; method: string };
        expect(frame.method).toBe("agents.files.set");
        ws.emitMessage({ type: "res", id: frame.id, ok: false, error });
      };
      await actions.onSelectFile(name);
      actions.onFileDraftChange(name, operatorDraft);
      const save = actions.onFileSave(name);
      expect(state.agentFileSaving).toBe(true);
      rejectOnWire();
      expect(await save).toBe(false);
      expect(showToast).toHaveBeenCalledExactlyOnceWith({ severity: "error", message });
      expect(await state.agentFileOutcome).toEqual({ result: false });
      expect(state.agentFileSaving).toBe(false);
      expect(editor()).toMatchObject({ draft: operatorDraft, version: { hash: loadedHash } });
      expect(request).toHaveBeenCalledTimes(2);

      expect(await actions.onFileSave(name)).toBe(false);
      expect(await state.agentFileOutcome).toEqual({ error: message });

      const saveBeforeReset = actions.onFileSave(name);
      actions.onFileReset(name);
      rejectOnWire();
      expect(await saveBeforeReset).toBe(false);
      expect(await state.agentFileOutcome).toEqual({ error: message });
      expect(editor()?.draft).toBe("original");
      expect(showToast).toHaveBeenCalledTimes(1);
      expect(request.mock.calls.slice(1)).toEqual(
        Array.from({ length: 3 }, () => setCall(operatorDraft)),
      );
    } finally {
      transport.stop();
      vi.unstubAllGlobals();
    }
  });

  it.each(["pending", "failed"] as const)(
    "does not replace an unread file while its initial read is %s, then accepts a loaded empty file",
    async (phase) => {
      const read = createDeferred<AgentsFilesGetResult>();
      const request = vi
        .fn()
        .mockReturnValueOnce(read.promise)
        .mockResolvedValue(fileResult("", loadedHash));
      const { state, actions, editor } = createFixture(request);
      const load = actions.onSelectFile("AGENTS.md");
      if (phase === "failed") {
        read.reject(new Error("workspace read failed"));
        expect(await load).toBe(false);
      }

      expect(await actions.onFileSave("AGENTS.md")).toBe(false);
      expect(request).toHaveBeenCalledTimes(1);
      expect(agentFileValues(state, "content")).toEqual({});
      if (phase === "pending") {
        read.resolve(fileResult("", loadedHash));
        expect(await load).toBe(true);
      } else {
        expect(await state.agentFileOutcome).toEqual({ error: "workspace read failed" });
        expect(await actions.onSelectFile("AGENTS.md")).toBe(true);
      }
      request.mockResolvedValueOnce({
        ok: true,
        ...fileResult("new instructions", currentHash),
      });
      actions.onFileDraftChange("AGENTS.md", "new instructions");
      expect(await actions.onFileSave("AGENTS.md")).toBe(true);
      expect(editor()?.content).toBe("new instructions");
    },
  );

  it.each(["", "retained instructions"])(
    "keeps a retained draft editable and guarded by its hash while rereading: %j",
    async (draft) => {
      const read = createDeferred<AgentsFilesGetResult>();
      const request = vi
        .fn()
        .mockReturnValueOnce(read.promise)
        .mockResolvedValue({
          ok: true,
          ...fileResult(draft, currentHash),
        });
      const { state, actions, editor } = createFixture(request);
      setAgentFileValues(state, "draft", { "AGENTS.md": draft });
      setAgentFileValues(state, "version", { "AGENTS.md": { hash: loadedHash } });
      const load = actions.onSelectFile("AGENTS.md");
      actions.onFileReset("AGENTS.md");
      expect(editor()?.draft).toBe(draft);
      expect(editor()?.version).toEqual({ hash: loadedHash });

      expect(await actions.onFileSave("AGENTS.md")).toBe(true);
      expect(request).toHaveBeenLastCalledWith("agents.files.set", {
        agentId: "main",
        name: "AGENTS.md",
        content: draft,
        expectedHash: loadedHash,
      });
      read.resolve(fileResult("older content", loadedHash));
      expect(await load).toBe(false);
      expect(editor()).toMatchObject({ draft, content: draft });
    },
  );

  it.each([false, true])(
    "adopts the refreshed base when Reset replaces a dirty draft (initially missing: %s)",
    async (missing) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce(
          fileResult(missing ? "" : "original", missing ? undefined : loadedHash, missing),
        )
        .mockResolvedValueOnce(fileResult("external update", currentHash))
        .mockResolvedValueOnce({ ok: true, ...fileResult("edited after reset", writtenHash) });
      const { state, actions, startRefresh, editor } = createFixture(request);

      await actions.onSelectFile("AGENTS.md");
      setAgentFileValues(state, "draft", { "AGENTS.md": "dirty draft" });
      await (
        await startRefresh()
      ).completion;
      expect(editor()?.draft).toBe("dirty draft");
      expect(editor()?.version).toEqual(missing ? { missing: true } : { hash: loadedHash });

      actions.onFileReset("AGENTS.md");
      expect(editor()?.draft).toBe("external update");
      setAgentFileValues(state, "draft", { "AGENTS.md": "edited after reset" });
      await actions.onFileSave("AGENTS.md");

      expect(request).toHaveBeenLastCalledWith("agents.files.set", {
        agentId: "main",
        name: "AGENTS.md",
        content: "edited after reset",
        expectedWorkspace: "workspace",
        expectedHash: currentHash,
      });
    },
  );

  it.each(["client", "capability", "generation"] as const)(
    "does not continue Overwrite after its read retires the %s scope",
    async (scope) => {
      const request = vi.fn(async (method: string) =>
        method === "agents.files.get"
          ? fileResult("workspace version", currentHash)
          : { ok: true, ...fileResult("old draft", writtenHash) },
      );
      const replacementRequest = vi.fn(async () => ({
        ok: true,
        ...fileResult("old draft", writtenHash),
      }));
      const { state, actions } = createFixture(request);
      setAgentFileValues(state, "draft", { "AGENTS.md": "old draft" });
      state.agents.recordFile = vi.fn(() => {
        if (scope === "client") {
          state.client = createTestGatewayClient(replacementRequest);
        } else if (scope === "capability") {
          state.agents = { ...state.agents, recordFile: vi.fn() };
        } else {
          state.requestGeneration += 1;
        }
      });

      await actions.onFileOverwrite("AGENTS.md");

      expect(request.mock.calls.map(([method]) => method)).toEqual(["agents.files.get"]);
      expect(replacementRequest).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["before", "result"],
    ["before", "error"],
    ["during", "result"],
    ["during", "error"],
  ] as const)("retires a read started %s a write, even on read %s", async (timing, outcome) => {
    const read = createDeferred<AgentsFilesGetResult>();
    const write = createDeferred<AgentsFilesSetResult>();
    const request = vi.fn((method: string) =>
      method === "agents.files.get" ? read.promise : write.promise,
    );
    const { state, actions, startRefresh } = createFixture(request);
    setAgentFileValues(state, "content", { "AGENTS.md": "original" });
    setAgentFileValues(state, "draft", { "AGENTS.md": timing === "before" ? "original" : "saved" });
    const firstRead = timing === "before" ? (await startRefresh()).completion : null;
    setAgentFileValues(state, "draft", { "AGENTS.md": "saved" });
    const save = actions.onFileSave("AGENTS.md");
    const load = firstRead ?? (await startRefresh()).completion;
    if (timing === "during" && outcome === "error") {
      read.reject(new Error("refresh failed"));
      expect(await load).toBe(false);
    }
    write.resolve({ ok: true, ...fileResult("saved") });
    expect(await save).toBe(true);
    if (timing === "before" || outcome === "result") {
      if (outcome === "error") {
        read.reject(new Error("obsolete read failed"));
      } else {
        read.resolve(fileResult("original"));
      }
      expect(await load).toBe(false);
    }
    expect(agentFileValues(state, "content")).toEqual({ "AGENTS.md": "saved" });
    expect(agentFileValues(state, "draft")).toEqual({ "AGENTS.md": "saved" });
    expect(state).toMatchObject({ agentFilesLoading: false, agentFileSaving: false });
    expect(await state.agentFileOutcome).toEqual({ result: true });
  });

  it("allows another file's read and a fresh post-save refresh", async () => {
    const read = createDeferred<AgentsFilesGetResult>();
    const request = vi
      .fn()
      .mockReturnValueOnce(read.promise)
      .mockResolvedValueOnce({ ok: true, ...fileResult("saved") })
      .mockResolvedValueOnce(fileResult("external update"));
    const { state, actions, startRefresh, editor } = createFixture(request);
    setAgentFileValues(state, "content", { "AGENTS.md": "original" });
    const load = actions.onSelectFile("SOUL.md");
    actions.onFileDraftChange("AGENTS.md", "saved");
    await actions.onFileSave("AGENTS.md");
    read.resolve({ ...fileResult("soul"), file: { ...fileResult("soul").file, name: "SOUL.md" } });
    expect(await load).toBe(true);
    expect(agentFileValues(state, "draft")).toEqual({ "AGENTS.md": "saved", "SOUL.md": "soul" });

    expect(await (await startRefresh()).completion).toBe(true);
    expect(editor()?.draft).toBe("external update");
  });

  it.each(["before", "during"])(
    "keeps a failed save visible after a read starts %s the write",
    async (timing) => {
      const read = createDeferred<AgentsFilesGetResult>();
      const write = createDeferred<AgentsFilesSetResult>();
      const request = vi.fn((method: string) =>
        method === "agents.files.get" ? read.promise : write.promise,
      );
      const { state, actions, startRefresh, editor } = createFixture(request);
      setAgentFileValues(state, "content", { "AGENTS.md": "original" });
      setAgentFileValues(state, "draft", { "AGENTS.md": "unsaved" });
      const load = timing === "before" ? (await startRefresh()).completion : null;
      const save = actions.onFileSave("AGENTS.md");
      const refresh = load ?? (await startRefresh()).completion;
      write.reject(new Error("workspace write failed"));
      expect(await save).toBe(false);
      read.resolve(fileResult("old"));
      expect(await refresh).toBe(false);
      expect(editor()).toMatchObject({ content: "original", draft: "unsaved" });
      expect(await state.agentFileOutcome).toEqual({ error: "workspace write failed" });
    },
  );

  it("does not let an old-client read overwrite or finish a replacement read", async () => {
    const oldRead = createDeferred<AgentsFilesGetResult>();
    const nextRead = createDeferred<AgentsFilesGetResult>();
    const oldRequest = vi.fn(() => oldRead.promise);
    const nextClient = {
      request: vi.fn(() => nextRead.promise),
    } as unknown as GatewayBrowserClient;
    const { state, actions } = createFixture(oldRequest);

    const oldLoad = actions.onSelectFile("AGENTS.md");
    state.client = nextClient;
    state.requestGeneration += 1;
    state.agentFilesLoading = false;
    const nextLoad = actions.onSelectFile("AGENTS.md");

    oldRead.resolve(fileResult("old"));
    await oldLoad;
    expect(agentFileValues(state, "content")).toEqual({});
    expect(state.agentFilesLoading).toBe(true);

    nextRead.resolve(fileResult("new"));
    await nextLoad;
    expect(agentFileValues(state, "content")).toEqual({ "AGENTS.md": "new" });
    expect(state.agentFilesLoading).toBe(false);
  });

  it.each(["client", "capability"] as const)("ignores an old-%s save completion", async (owner) => {
    const saved = createDeferred<AgentsFilesSetResult>();
    const oldRequest = vi.fn(() => saved.promise);
    const { state, actions } = createFixture(oldRequest);
    setAgentFileValues(state, "draft", { "AGENTS.md": "old" });
    const save = actions.onFileSave("AGENTS.md");

    if (owner === "client") {
      state.client = { request: vi.fn() } as unknown as GatewayBrowserClient;
      state.requestGeneration += 1;
    } else {
      state.agents = { ...state.agents, recordFile: vi.fn() };
    }
    state.agentFileSaving = false;
    saved.resolve({ ok: true, ...fileResult("old") });
    await save;

    expect(agentFileValues(state, "content")).toEqual({});
    expect(state.agentFileSaving).toBe(false);
    expect(state.agents.recordFile).not.toHaveBeenCalled();
  });

  it("preserves textarea line endings for edits made while a save is pending", async () => {
    const name = "AGENTS.md";
    const saved = createDeferred<AgentsFilesSetResult>();
    const edited = "typed\r\nwhile saving\r\nagain";
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult("original\r\nfile", loadedHash))
      .mockReturnValueOnce(saved.promise)
      .mockResolvedValueOnce({ ok: true, ...fileResult(edited) });
    const { state, actions, editor } = createFixture(request);
    await actions.onSelectFile(name);
    actions.onFileDraftChange(name, "submitted");

    const save = actions.onFileSave(name);
    actions.onFileDraftChange(name, "typed\nwhile saving");
    saved.resolve({ ok: true, ...fileResult("submitted", writtenHash) });
    expect(await save).toBe(true);

    expect(agentFileValues(state, "content")).toEqual({ [name]: "submitted" });
    expect(agentFileValues(state, "draft")).toEqual({ [name]: "typed\r\nwhile saving" });
    expect(editor()?.version).toEqual({ hash: writtenHash });
    expect(state.agentFileSaving).toBe(false);
    actions.onFileDraftChange(name, "typed\nwhile saving\nagain");
    expect(editor()?.draft).toBe(edited);
    expect(await actions.onFileSave(name)).toBe(true);
    expect(request.mock.calls.slice(1)).toEqual([
      setCall("submitted"),
      setCall(edited, { expectedHash: writtenHash }),
    ]);
  });

  it.each(["returns to", "skips", "undoes"])(
    "preserves textarea line endings after a pending edit %s saved content",
    async (step) => {
      const name = "AGENTS.md";
      const saved = createDeferred<AgentsFilesSetResult>();
      const submitted = "xa\r\nb\r\nc";
      const expected = "a\r\nb\r\nc";
      const request = vi
        .fn()
        .mockResolvedValueOnce(fileResult("a\r\nb\nc", loadedHash))
        .mockReturnValueOnce(saved.promise)
        .mockResolvedValueOnce({ ok: true, ...fileResult(expected) });
      const { actions, editor } = createFixture(request);
      await actions.onSelectFile(name);
      actions.onFileDraftChange(name, "xa\nb\nc");
      const save = actions.onFileSave(name);
      const undoBeforeAck = step === "undoes";
      actions.onFileDraftChange(name, undoBeforeAck ? "a\nb\nc" : "yxa\nb\nc");
      saved.resolve({ ok: true, ...fileResult(submitted, writtenHash) });
      expect(await save).toBe(true);

      if (!undoBeforeAck) {
        expect(editor()).toMatchObject({ content: submitted, draft: "yxa\r\nb\r\nc" });
        expect(isAgentFileDirty(editor())).toBe(true);
        if (step === "returns to") {
          actions.onFileDraftChange(name, "xa\nb\nc");
          expect(isAgentFileDirty(editor())).toBe(false);
        }
        actions.onFileDraftChange(name, "a\nb\nc");
      }
      expect(isAgentFileDirty(editor())).toBe(true);
      expect(await actions.onFileSave(name)).toBe(true);
      expect(request.mock.calls.slice(1)).toEqual([
        setCall(submitted),
        setCall(expected, { expectedHash: writtenHash }),
      ]);
    },
  );

  it.each([
    "same-file refresh",
    "agent switch",
    "agent switch and early return",
    "request invalidation",
  ] as const)("keeps an undo across %s while its save is pending", async (path) => {
    const name = "AGENTS.md";
    const original = "a\r\nb";
    const submitted = "xa\r\nb";
    const saved = createDeferred<AgentsFilesSetResult>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult(original, loadedHash))
      .mockReturnValueOnce(saved.promise);
    const { actions, files, state, editor, startRefresh } = createFixture(request);
    await actions.onSelectFile(name);
    actions.onFileDraftChange(name, "xa\nb");
    const save = actions.onFileSave(name);
    actions.onFileDraftChange(name, "a\nb");
    expect(editor()?.draft).toBe(original);
    expect(request.mock.calls.at(-1)).toEqual(setCall(submitted));

    const ack: AgentsFilesSetResult = { ok: true, ...fileResult(submitted, writtenHash) };
    const observed = fileResult(submitted, currentHash);
    const confirmed = path === "same-file refresh";
    if (confirmed) {
      request.mockResolvedValueOnce(observed);
      expect(await (await startRefresh()).completion).toBe(true);
      expect(editor()).toMatchObject({
        content: submitted,
        draft: original,
        version: { hash: loadedHash },
      });
      saved.resolve(ack);
      expect(await save).toBe(true);
    } else {
      let reread: Promise<boolean> | undefined;
      if (path !== "request invalidation") {
        const select = createFileSelection(state, files);
        select("research");
        expect(editor()).toBeUndefined();
        const other = {
          ...fileResult("research file", currentHash),
          agentId: "research",
          workspace: "research",
        };
        request.mockResolvedValueOnce(other);
        expect(await files.forAgent("research").onSelectFile(name)).toBe(true);
        expect(request.mock.calls.at(-1)).toEqual([
          "agents.files.get",
          { agentId: "research", name },
        ]);
        let committed = false;
        if (path === "agent switch and early return") {
          select("main");
          request.mockImplementationOnce(() =>
            Promise.resolve(committed ? observed : fileResult(original, loadedHash)),
          );
          reread = actions.onSelectFile(name);
        }
        committed = true;
        saved.resolve(ack);
        expect(await save).toBe(false);
        if (path === "agent switch") {
          expect(editor()).toMatchObject({
            content: "research file",
            draft: "research file",
            workspace: "research",
          });
          select("main");
        }
      } else {
        state.requestGeneration++;
        files.invalidate();
        saved.resolve(ack);
        expect(await save).toBe(false);
      }
      expect(editor()).toMatchObject({ draft: original, version: { hash: loadedHash } });
      if (!reread) {
        request.mockResolvedValueOnce(observed);
        reread = actions.onSelectFile(name);
      }
      expect(await reread).toBe(true);
    }

    const expectedHash = confirmed ? writtenHash : loadedHash;
    expect(editor()).toMatchObject({
      content: submitted,
      draft: original,
      version: { hash: expectedHash },
      workspace: "workspace",
    });
    expect(isAgentFileDirty(editor())).toBe(true);
    if (confirmed) {
      request.mockResolvedValueOnce({ ok: true, ...fileResult(original, loadedHash) });
    } else {
      request.mockRejectedValueOnce(conflict());
    }
    expect(await actions.onFileSave(name)).toBe(confirmed);
    expect(request.mock.calls.at(-1)).toEqual(setCall(original, { expectedHash }));
    expect(state.agentFileConflict).toBe(confirmed ? null : name);
  });

  it.each(["onFileReload", "onFileOverwrite"] as const)(
    "pauses same-file actions through a restored read, then admits %s",
    async (recover) => {
      const name = "AGENTS.md";
      const original = "one\r\ntwo";
      const saved = createDeferred<AgentsFilesSetResult>();
      const read = createDeferred<AgentsFilesGetResult>();
      const request = vi
        .fn()
        .mockResolvedValueOnce(fileResult(original, loadedHash))
        .mockRejectedValueOnce(conflict())
        .mockReturnValueOnce(saved.promise)
        .mockReturnValueOnce(read.promise);
      const { actions, files, state, editor } = createFixture(request);
      const select = createFileSelection(state, files);
      await actions.onSelectFile(name);
      actions.onFileDraftChange(name, "submitted");
      expect(await actions.onFileSave(name)).toBe(false);
      const save = actions.onFileSave(name);
      select("research");
      select("main");
      const restoring = files.load("main");
      await Promise.resolve();

      const resolved = vi.fn();
      async function expectPaused() {
        const attempts = Promise.all([
          actions.onFileSave(name),
          actions.onFileReload(name, resolved),
          actions.onFileOverwrite(name, resolved),
        ]);
        expect(await Promise.race([attempts, nextEventLoopTurn()])).toEqual([false, false, false]);
        await files.load("main", true);
        expect(state.agents.refreshFiles).not.toHaveBeenCalled();
        expect(state.agentFileConflict).toBe(name);
        expect(resolved).not.toHaveBeenCalled();
      }

      actions.onFileDraftChange(name, "still\nediting");
      expect(editor()?.draft).toBe("still\r\nediting");
      await expectPaused();
      expect(request).toHaveBeenCalledTimes(3);

      saved.resolve({ ok: true, ...fileResult("submitted", writtenHash) });
      expect(await save).toBe(false);
      actions.onFileDraftChange(name, "one\ntwo");
      expect(editor()?.draft).toBe(original);
      await expectPaused();
      expect(request.mock.calls.slice(3)).toEqual([
        ["agents.files.get", { agentId: "main", name }],
      ]);

      const current = { ...fileResult("on disk", currentHash), workspace: "other" };
      if (recover === "onFileReload") {
        read.resolve(current);
      } else {
        read.reject(new Error("Read unavailable"));
      }
      await restoring;
      expect(await state.agentFileOutcome).toEqual(
        recover === "onFileReload" ? { result: true } : { error: "Read unavailable" },
      );
      expect(editor()).toMatchObject({
        draft: original,
        workspace: "workspace",
        version: { hash: loadedHash },
      });
      expect(request).toHaveBeenCalledTimes(4);
      request.mockRejectedValueOnce(conflict()).mockResolvedValueOnce(current);
      expect(await actions.onFileSave(name)).toBe(false);
      expect(request.mock.calls.at(-1)).toEqual(setCall(original));

      const content = recover === "onFileReload" ? "after reload" : original;
      request.mockResolvedValueOnce({
        ok: true,
        ...current,
        file: { ...current.file, content, hash: writtenHash },
      });
      expect(await actions[recover](name, resolved)).toBe(true);
      if (recover === "onFileReload") {
        expect(editor()?.draft).toBe("on disk");
        actions.onFileDraftChange(name, content);
        expect(await actions.onFileSave(name)).toBe(true);
      }
      expect(resolved).toHaveBeenCalledTimes(1);
      expect(state.agentFileConflict).toBeNull();
      expect(request.mock.calls.slice(5)).toEqual([
        ["agents.files.get", { agentId: "main", name }],
        [
          "agents.files.set",
          { agentId: "main", name, content, expectedWorkspace: "other", expectedHash: currentHash },
        ],
      ]);
    },
  );

  it.each(["selection", "in-flight GET", "onFileReload", "onFileOverwrite"] as const)(
    "retires a restored file read after a tab switch (%s)",
    async (action) => {
      const name = "AGENTS.md";
      const other = "SOUL.md";
      const original = "a\r\nb";
      const submitted = "xa\r\nb";
      const saved = createDeferred<AgentsFilesSetResult>();
      const lateRead = createDeferred<AgentsFilesGetResult>();
      const recovering = action === "onFileReload" || action === "onFileOverwrite";
      const soul = fileResult("soul");
      const request = vi.fn().mockResolvedValueOnce(fileResult(original, loadedHash));
      const { actions, files, state, editor } = createFixture(request);
      const select = createFileSelection(state, files);
      await actions.onSelectFile(name);
      actions.onFileDraftChange(name, "xa\nb");
      if (recovering) {
        request.mockRejectedValueOnce(conflict());
        expect(await actions.onFileSave(name)).toBe(false);
        expect(state.agentFileConflict).toBe(name);
      }
      request.mockReturnValueOnce(saved.promise);
      const save = actions.onFileSave(name);
      actions.onFileDraftChange(name, "a\nb");
      select("research");
      select("main");
      const restoredRead = actions.onSelectFile(name);
      const resolved = vi.fn();
      const recovery = recovering ? actions[action](name, resolved) : undefined;
      const ack = { ok: true as const, ...fileResult(submitted, writtenHash) };
      if (action === "in-flight GET") {
        request.mockReturnValueOnce(lateRead.promise);
        saved.resolve(ack);
        expect(await save).toBe(false);
        expect(state.agentFilesLoading).toBe(true);
      }

      request.mockResolvedValueOnce({ ...soul, file: { ...soul.file, name: other, path: other } });
      expect(await actions.onSelectFile(other)).toBe(true);
      const soulRead = state.agentFileRead;
      expect(await soulRead).toEqual({ result: true });
      expect(state.agentFileOutcome).toBe(soulRead);
      const editors = state.agentFileEditors;
      expect(editors[other]?.content).toBe("soul");

      if (action === "onFileOverwrite") {
        request.mockResolvedValueOnce(fileResult(appended, currentHash));
      } else {
        request.mockRejectedValueOnce(new Error("obsolete AGENTS read"));
      }
      saved.resolve(ack);
      lateRead.resolve(fileResult("obsolete read", currentHash));
      expect(await save).toBe(false);
      expect(await restoredRead).toBe(false);
      if (recovering) {
        expect(await recovery).toBe(false);
        expect(state.agentFileConflict).toBe(name);
        expect(resolved).not.toHaveBeenCalled();
      }
      expect(request.mock.calls).toEqual([
        ["agents.files.get", { agentId: "main", name }],
        setCall(submitted),
        ...(recovering ? [setCall(submitted)] : []),
        ...(action === "in-flight GET" ? [["agents.files.get", { agentId: "main", name }]] : []),
        ["agents.files.get", { agentId: "main", name: other }],
      ]);
      expect(state.agentFileActive).toBe(other);
      expect(state.agentFilesLoading).toBe(false);
      expect(state.agentFileRead).toBe(soulRead);
      expect(state.agentFileOutcome).toBe(soulRead);
      expect(state.agentFileEditors).toBe(editors);
      expect(editor()).toMatchObject({
        draft: original,
        version: { hash: loadedHash },
        workspace: "workspace",
      });
    },
  );

  it("preserves textarea line endings from the new source after an ordinary save", async () => {
    const name = "AGENTS.md";
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult("original\r\nfile", loadedHash))
      .mockResolvedValueOnce({ ok: true, ...fileResult("submitted", writtenHash) });
    const { actions, editor } = createFixture(request);
    await actions.onSelectFile(name);
    actions.onFileDraftChange(name, "submitted");
    expect(await actions.onFileSave(name)).toBe(true);
    actions.onFileDraftChange(name, "submitted\nagain");
    expect(editor()?.draft).toBe("submitted\nagain");
    actions.onFileDraftChange(name, "submitted");
    expect(isAgentFileDirty(editor())).toBe(false);
  });

  it.each(["success", "refusal"])("keeps edits during conflict Reload %s", async (outcome) => {
    const reload = createDeferred<AgentsFilesGetResult>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult("original", loadedHash))
      .mockRejectedValueOnce(conflict())
      .mockReturnValueOnce(reload.promise)
      .mockRejectedValueOnce(conflict());
    const { state, actions, editor } = createFixture(request);
    const resolved = vi.fn();
    await actions.onSelectFile("AGENTS.md");
    actions.onFileDraftChange("AGENTS.md", operatorDraft);
    await actions.onFileSave("AGENTS.md");

    const pending = actions.onFileReload("AGENTS.md", resolved);
    actions.onFileDraftChange("AGENTS.md", "Hello");
    if (outcome === "refusal") {
      reload.reject(new GatewayRequestError({ code: "UNAVAILABLE", message: "Reload refused" }));
    } else {
      reload.resolve({ ...fileResult(appended, currentHash), workspace: "other" });
    }
    await pending;

    if (outcome === "refusal") {
      expect(await state.agentFileOutcome).toEqual({ error: "Reload refused" });
    }
    expect(editor()?.draft).toBe("Hello");
    expect(state.agentFileConflict).toBe("AGENTS.md");
    expect(resolved).not.toHaveBeenCalled();
    await actions.onFileSave("AGENTS.md");
    expect(request.mock.calls[3]).toEqual(setCall("Hello"));
  });

  it.each([
    ["retry", false],
    ["refresh before save", false],
    ["refresh after conflict", false],
    ["reload", false],
    ["reload", true],
    ["overwrite", false],
    ["overwrite", true],
  ] as const)(
    "preserves conflict ancestry through %s (missing: %s)",
    async (operation, missing) => {
      const request = vi.fn().mockResolvedValueOnce(fileResult("original", loadedHash));
      const refreshed = fileResult(
        missing ? "" : appended,
        missing ? undefined : currentHash,
        missing,
      );
      if (operation === "refresh before save") {
        request.mockResolvedValueOnce(refreshed).mockRejectedValueOnce(conflict());
      } else {
        request.mockRejectedValueOnce(conflict());
        if (operation === "retry") {
          request.mockRejectedValueOnce(conflict());
        } else {
          request.mockResolvedValueOnce(refreshed);
          if (operation === "overwrite") {
            request.mockResolvedValueOnce({ ok: true, ...fileResult(operatorDraft, writtenHash) });
          }
        }
      }
      const { state, actions, startRefresh, editor } = createFixture(request);
      expect(await actions.onSelectFile("AGENTS.md")).toBe(true);
      setAgentFileValues(state, "draft", { "AGENTS.md": operatorDraft });
      if (operation === "refresh before save") {
        expect(await (await startRefresh()).completion).toBe(true);
        expect(editor()).toMatchObject({ content: appended, draft: operatorDraft });
        expect(editor()?.version).toEqual({ hash: loadedHash });
      }
      expect(await actions.onFileSave("AGENTS.md")).toBe(false);
      expect(state.agentFileConflict).toBe("AGENTS.md");

      if (operation === "retry") {
        expect(await actions.onFileSave("AGENTS.md")).toBe(false);
        expect(request.mock.calls.slice(1)).toEqual([
          setCall(operatorDraft),
          setCall(operatorDraft),
        ]);
        expect(editor()).toMatchObject({ content: "original", draft: operatorDraft });
        expect(editor()?.version).toEqual({ hash: loadedHash });
        expect((await state.agentFileOutcome)?.error).toContain("changed since it was read");
        expect(state).toMatchObject({ agentFileSaving: false, agentFilesLoading: false });
      } else if (operation === "refresh after conflict") {
        expect(await (await startRefresh()).completion).toBe(true);
        expect(state.agentFileConflict).toBe("AGENTS.md");
        expect(editor()?.version).toEqual({ hash: loadedHash });
      } else if (operation === "reload") {
        expect(await actions.onFileReload("AGENTS.md")).toBe(true);
        expect(request.mock.calls[2]).toEqual([
          "agents.files.get",
          { agentId: "main", name: "AGENTS.md" },
        ]);
        expect(editor()).toMatchObject({
          content: missing ? "" : appended,
          draft: missing ? "" : appended,
        });
        expect(editor()?.version).toEqual(missing ? { missing: true } : { hash: currentHash });
        expect(state.agentFileConflict).toBeNull();
      } else if (operation === "overwrite") {
        expect(await actions.onFileOverwrite("AGENTS.md")).toBe(true);
        expect(request.mock.calls[3]).toEqual(
          setCall(
            operatorDraft,
            missing ? { expectedMissing: true } : { expectedHash: currentHash },
          ),
        );
        expect(editor()?.content).toBe(operatorDraft);
        expect(editor()?.version).toEqual({ hash: writtenHash });
        expect(state.agentFileConflict).toBeNull();
        expect(await state.agentFileOutcome).toEqual({ result: true });
      }
    },
  );

  it("adopts the refreshed hash when an ordinary refresh rebases a clean draft", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(fileResult("original", loadedHash))
      .mockResolvedValueOnce(fileResult(appended, currentHash));
    const { actions, startRefresh, editor } = createFixture(request);
    expect(await actions.onSelectFile("AGENTS.md")).toBe(true);
    expect(await (await startRefresh()).completion).toBe(true);
    expect(editor()?.draft).toBe(appended);
    expect(editor()?.version).toEqual({ hash: currentHash });
  });
});
