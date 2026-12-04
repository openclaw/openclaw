/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  AgentsFilesGetResult,
  AgentsFilesListResult,
  AgentsFilesSetResult,
} from "../../api/types.ts";
import { createAgentCapability } from "../../lib/agents/index.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import {
  agentsCapability,
  agentsList,
  agentsRouteData,
  createAgentsPage,
  gateway,
  pageContext,
  snapshot as gatewaySnapshot,
} from "./agents-page.test-support.ts";
import { Agents } from "./view.tsx";

const AGENT_FILE_GATEWAY_HELLO = gatewayHelloForMethods([
  "agents.files.list",
  "agents.files.get",
  "agents.files.set",
]);

function snapshot(client: GatewayBrowserClient) {
  return { ...gatewaySnapshot(client), hello: AGENT_FILE_GATEWAY_HELLO };
}

function createFilePage(
  currentGateway: Parameters<typeof pageContext>[0],
  agents: Parameters<typeof pageContext>[1],
) {
  const context = pageContext(currentGateway, agents);
  return createAgentsPage(
    context,
    agentsRouteData(currentGateway, agentsList, "main", context.settingsAgentSelection),
  );
}

const workspace = "/tmp/workspace";
const agentFile = { name: "AGENTS.md", path: `${workspace}/AGENTS.md` };

function fileList(): AgentsFilesListResult {
  return {
    agentId: "main",
    workspace,
    files: [{ ...agentFile, missing: false }],
  };
}

function fileResult(content: string, missing = false): AgentsFilesGetResult {
  return {
    agentId: "main",
    workspace,
    file: { ...agentFile, missing, content },
  };
}

describe("agent file lifecycle", () => {
  it("hydrates a file selected by an early list publication after list loading settles", async () => {
    const list = fileList();
    const request = vi.fn(async () => ({
      ...list,
      file: { ...list.files[0], content: "# Instructions" },
    }));
    const pending = createDeferred<AgentsFilesListResult>();
    type AgentListener = Parameters<ReturnType<typeof agentsCapability>["subscribe"]>[0];
    const listeners = new Set<AgentListener>();
    let published: AgentsFilesListResult | null = null;
    let loading = false;
    const completion = pending.promise.then((result) => {
      loading = false;
      return { result };
    });
    let read: typeof completion | null = null;
    const agents = {
      ...agentsCapability(() => pending.promise),
      files: () => ({ list: published, loading, read }),
      ensureFiles: () => {
        loading = true;
        read = completion;
        return pending.promise;
      },
      recordFile: () => list,
      subscribe: (listener: AgentListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const currentGateway = gateway(snapshot({ request } as unknown as GatewayBrowserClient));
    const page = createFilePage(currentGateway, agents);
    published = list;
    listeners.forEach((listener) => listener(agents.state));
    expect(page.data().agentFileActive).toBe("AGENTS.md");
    expect(request).not.toHaveBeenCalled();

    pending.resolve(list);
    await vi.waitFor(() =>
      expect(page.data().agentFileEditors["AGENTS.md"]?.content).toBe("# Instructions"),
    );
  });

  it("keeps a failed initial inventory visible until explicit retry", async () => {
    const failed = createDeferred<AgentsFilesListResult>();
    const retry = createDeferred<AgentsFilesListResult>();
    let listCalls = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "agents.files.list") {
        return ++listCalls === 1 ? failed.promise : retry.promise;
      }
      if (method === "agents.list") {
        return agentsList;
      }
      if (method === "agents.files.get") {
        return fileResult("recovered");
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const currentGateway = gateway(snapshot({ request } as unknown as GatewayBrowserClient));
    const agents = createAgentCapability(currentGateway);
    await agents.ensureList();
    const initial = agents.ensureFiles("main");
    const page = createFilePage(currentGateway, agents);
    const mounted = mountSolid(Agents, page.read());
    try {
      failed.reject(new Error("inventory unavailable"));
      await initial;
      await vi.waitFor(() => {
        mounted.update(page.read());
        expect(mounted.container.querySelector(".callout.danger")?.textContent).toBe(
          "inventory unavailable",
        );
      });
      expect(listCalls).toBe(1);
      page.read().agentFiles.onLoadFiles("main");
      expect(listCalls).toBe(2);
      retry.resolve(fileList());
      await vi.waitFor(() => {
        mounted.update(page.read());
        expect(
          mounted.container.querySelector<HTMLTextAreaElement>(".agent-file-textarea")?.value,
        ).toBe("recovered");
        expect(mounted.container.querySelector(".callout.danger")).toBeNull();
      });
    } finally {
      page.dispose();
      agents.dispose();
      mounted.dispose();
    }
  });

  it.each(["content read", "file list", "invalidated cache"] as const)(
    "keeps saved file metadata through a pending %s and unrelated agent publication",
    async (pendingRequest) => {
      const missingFile = { name: "AGENTS.md", path: "/tmp/workspace/AGENTS.md", missing: true };
      const missingList = { ...fileList(), files: [missingFile] };
      const savedFile = { ...missingFile, missing: false, content: "saved content", size: 13 };
      const savedList = { ...missingList, files: [savedFile] };
      const savedResult = { agentId: "main", workspace: missingList.workspace, file: savedFile };
      const contentRead = createDeferred<AgentsFilesGetResult>();
      const listRead = createDeferred<AgentsFilesListResult>();
      let listCalls = 0;
      let contentCalls = 0;
      const request = vi.fn(async (method: string) => {
        if (method === "agents.files.list") {
          listCalls += 1;
          if (listCalls === 1) {
            return missingList;
          }
          return pendingRequest === "file list" && listCalls === 2
            ? await listRead.promise
            : savedList;
        }
        if (method === "agents.files.get") {
          contentCalls += 1;
          if (contentCalls === 1) {
            return fileResult("", true);
          }
          return pendingRequest !== "file list" && contentCalls === 2
            ? await contentRead.promise
            : savedResult;
        }
        if (method === "agents.files.set") {
          return { ok: true, ...savedResult };
        }
        if (method === "agents.list") {
          return { defaultId: "main", agents: [{ id: "main" }] };
        }
        throw new Error(`Unexpected request: ${method}`);
      });
      const client = { request } as unknown as GatewayBrowserClient;
      const currentGateway = gateway(snapshot(client));
      const agents = createAgentCapability(currentGateway);
      await agents.ensureFiles("main");
      await agents.ensureList();
      const page = createFilePage(currentGateway, agents);
      await vi.waitFor(() =>
        expect(page.data().agentFileEditors[missingFile.name]?.content).toBe(""),
      );
      page.read().agentFiles.onFileDraftChange(missingFile.name, savedFile.content);
      page.read().agentFiles.onLoadFiles("main");
      if (pendingRequest !== "file list") {
        await vi.waitFor(() => expect(contentCalls).toBe(2));
      }

      const expectSavedMetadata = () => {
        expect(page.data().agentFilesList?.files).toEqual([
          expect.objectContaining({ name: missingFile.name, missing: false, size: 13 }),
        ]);
      };
      try {
        expect(page.data().agentFilesLoading || agents.files("main").loading).toBe(true);
        if (pendingRequest === "invalidated cache") {
          agents.invalidateFiles(["main"]);
        }
        void page.read().agentFiles.onFileSave(missingFile.name);
        await vi.waitFor(() => {
          expect(page.data().agentFileSaving).toBe(false);
          expect(page.data().agentFileEditors[missingFile.name]?.content).toBe(savedFile.content);
        });
        expectSavedMetadata();

        contentRead.resolve(savedResult);
        listRead.resolve(missingList);
        await vi.waitFor(() => expect(page.data().agentFilesLoading).toBe(false));
        expectSavedMetadata();
        expect(page.data().agentFileActive).toBe(missingFile.name);

        await agents.refreshList();

        expectSavedMetadata();
        expect(page.data().agentFileEditors[missingFile.name]).toMatchObject({
          content: savedFile.content,
          draft: savedFile.content,
        });
        expect((await page.data().agentFileOutcome)?.error).toBeUndefined();
      } finally {
        page.dispose();
        contentRead.resolve(savedResult);
        listRead.resolve(missingList);
        agents.dispose();
      }
    },
  );

  it.each([false, true])(
    "renders a failed cache rebuild and gives a subsequent save error precedence: %s",
    async (newerSaveFails) => {
      const list = fileList();
      const savedContent = "saved content";
      const rebuildError = "workspace metadata refresh failed";
      const writeError = "newer workspace write failed";
      const rebuild = createDeferred<AgentsFilesListResult>();
      const firstWrite = createDeferred<AgentsFilesSetResult>();
      let listCalls = 0;
      let writeCalls = 0;
      const request = vi.fn(async (method: string) => {
        if (method === "agents.files.list") {
          listCalls += 1;
          return listCalls === 1 ? list : await rebuild.promise;
        }
        if (method === "agents.files.set") {
          writeCalls += 1;
          if (writeCalls > 1) {
            throw new Error(writeError);
          }
          return await firstWrite.promise;
        }
        if (method === "agents.list") {
          return agentsList;
        }
        if (method === "agents.files.get") {
          return fileResult("original");
        }
        throw new Error(`Unexpected request: ${method}`);
      });
      const client = { request } as unknown as GatewayBrowserClient;
      const currentGateway = gateway(snapshot(client));
      const agents = createAgentCapability(currentGateway);
      await agents.ensureFiles("main");
      await agents.ensureList();
      const page = createFilePage(currentGateway, agents);
      await vi.waitFor(() =>
        expect(page.data().agentFileEditors["AGENTS.md"]?.content).toBe("original"),
      );
      page.read().agentFiles.onFileDraftChange("AGENTS.md", savedContent);
      const mounted = mountSolid(Agents, page.read());
      const { container } = mounted;
      const saveDraft = async () => {
        const button = await vi.waitFor(() => {
          mounted.update(page.read());
          const save = container.querySelector<HTMLButtonElement>(
            ".agent-file-header .agent-file-actions button.primary",
          );
          expect(save?.disabled).toBe(false);
          return save!;
        });
        button.click();
      };

      try {
        await saveDraft();
        await vi.waitFor(() => expect(writeCalls).toBe(1));
        // A write already admitted may confirm after its cached inventory is retired.
        agents.invalidateFiles(["main"]);
        firstWrite.resolve({ ok: true, ...fileResult(savedContent) });
        await vi.waitFor(() => {
          expect(page.data().agentFileSaving).toBe(false);
          expect(page.data().agentFileEditors["AGENTS.md"]?.content).toBe(savedContent);
          expect(listCalls).toBe(2);
        });
        mounted.update(page.read());
        rebuild.reject(new Error(rebuildError));
        await expect(agents.files("main").read).resolves.toEqual({ error: rebuildError });
        await vi.waitFor(() =>
          expect(container.querySelector(".callout.danger")?.textContent).toBe(rebuildError),
        );

        if (newerSaveFails) {
          page.read().agentFiles.onFileDraftChange("AGENTS.md", "newer draft");
          await saveDraft();
          expect(await page.data().agentFileOutcome).toEqual({ error: writeError });
        }
        mounted.update(page.read());

        await vi.waitFor(() =>
          expect(container.querySelector(".callout.danger")?.textContent).toBe(
            newerSaveFails ? writeError : rebuildError,
          ),
        );
        expect(container.querySelector<HTMLTextAreaElement>(".agent-file-textarea")?.value).toBe(
          newerSaveFails ? "newer draft" : savedContent,
        );
        expect(page.data().agentFileEditors["AGENTS.md"]?.content).toBe(savedContent);
      } finally {
        page.dispose();
        firstWrite.resolve({ ok: true, ...fileResult(savedContent) });
        rebuild.resolve(list);
        agents.dispose();
        mounted.dispose();
      }
    },
  );
});
