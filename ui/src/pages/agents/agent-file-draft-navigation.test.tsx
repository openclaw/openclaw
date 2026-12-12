/* @vitest-environment jsdom */
import { createMemo } from "solid-js";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import {
  agentsList,
  agentsRouteData,
  gateway,
  ownedAgentsContext,
  snapshot,
  createAgentsPage,
  emitGatewaySnapshot,
} from "./agents-page.test-support.ts";
import { Agents } from "./view.tsx";

it.each([
  "file tabs",
  "empty draft",
  "external update",
  "missing file",
  "matching external update",
  "pending save",
  "pending refresh",
  "failed refresh",
  "pending reconnect",
  "connection replacement",
  "reconnect",
])("retains an unsaved file edit across %s", async (transition) => {
  const roster = { ...agentsList, agents: [{ id: "main" }, { id: "research" }] };
  let mainMissing = transition === "missing file";
  const fileList = (agentId: string) => ({
    agentId,
    workspace: `/tmp/${agentId}`,
    files: ["AGENTS.md", "SOUL.md"].map((name) => ({
      name,
      path: `/tmp/${agentId}/${name}`,
      missing: agentId === "main" && name === "AGENTS.md" && mainMissing,
      expectedAbsent: true,
    })),
  });
  let mainContent = mainMissing ? "" : "main AGENTS.md saved";
  let mainHash = "a".repeat(64);
  const draft = transition === "empty draft" ? "" : "unsaved local instructions";
  const pendingSave = createDeferred();
  const pendingRefresh = createDeferred();
  let holdRefresh = false;
  const request = vi.fn(
    async (
      method: string,
      params: {
        agentId: string;
        name: string;
        content?: string;
        expectedHash?: string;
        expectedMissing?: true;
      },
    ) => {
      if (method === "agents.list") {
        return roster;
      }
      if (method === "agents.files.list") {
        if (holdRefresh) {
          await pendingRefresh.promise;
        }
        return fileList(params.agentId);
      }
      if (method === "agents.files.set") {
        if (params.expectedMissing ? !mainMissing : params.expectedHash !== mainHash) {
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "File changed on disk",
            details: { type: "agent_file_conflict" },
          });
        }
        mainContent = params.content ?? "";
        if (transition === "pending save" || transition === "pending reconnect") {
          mainHash = "c".repeat(64);
          await pendingSave.promise;
        }
      } else if (method !== "agents.files.get") {
        throw new Error(`Unexpected method ${method}`);
      }
      return {
        agentId: params.agentId,
        workspace: `/tmp/${params.agentId}`,
        file: {
          name: params.name,
          path: `/tmp/${params.agentId}/${params.name}`,
          missing: params.agentId === "main" && params.name === "AGENTS.md" && mainMissing,
          content:
            params.agentId === "main" && params.name === "AGENTS.md"
              ? mainContent
              : `${params.agentId} ${params.name} saved`,
          hash: params.agentId === "main" && mainMissing ? undefined : mainHash,
        },
      };
    },
  );
  const client = { request } as unknown as GatewayBrowserClient;
  const connected = {
    ...snapshot(client),
    hello: gatewayHelloForMethods(["agents.files.list", "agents.files.get", "agents.files.set"]),
  };
  const currentGateway = gateway(connected);
  const baseContext = await ownedAgentsContext(currentGateway);
  const selection = baseContext.settingsAgentSelection;
  const context = {
    ...baseContext,
    basePath: "",
    settingsAgentSelection: selection,
    runtimeConfig: {
      state: { configForm: {}, configSnapshot: {} },
      subscribe: () => () => undefined,
    },
    navigation: { snapshot: { pinnedAgentIds: [] }, subscribe: () => () => undefined },
  } as unknown as ApplicationContext;
  const page = createAgentsPage(
    context,
    agentsRouteData(currentGateway, roster, "main", selection),
  );
  const mounted = mountSolid(() => {
    const props = createMemo(() => page.read());
    return <Agents {...props()} />;
  });
  const { container } = mounted;
  const textarea = () => {
    const input = container.querySelector<HTMLTextAreaElement>(".agent-file-textarea");
    expect(input).not.toBeNull();
    return input!;
  };
  const settle = async () => {
    await vi.waitFor(() => {
      expect(
        page.read().readData().agentFileEditors[page.read().readData().agentFileActive ?? ""]
          ?.content,
      ).toBeDefined();
      expect(page.read().readData().agentFilesList?.agentId).toBe(selection.state.selectedId);
      expect(page.read().readData().agentFilesLoading).toBe(false);
      const data = page.read().readData();
      const editor = data.agentFileEditors[data.agentFileActive ?? ""];
      expect(container.querySelector<HTMLTextAreaElement>(".agent-file-textarea")?.value).toBe(
        editor?.draft ?? editor?.content,
      );
      expect(
        container.querySelector<HTMLButtonElement>(
          '.agent-file-tabs [role="tab"][aria-selected="true"]',
        )?.disabled,
      ).toBe(false);
    });
  };
  const tab = (name: string) => {
    const target = container.querySelector<HTMLButtonElement>(
      `.agent-file-tabs [role="tab"][data-tab-value="${name}"]`,
    );
    expect(target).not.toBeNull();
    target!.click();
  };
  const save = () => {
    const button = container.querySelector<HTMLButtonElement>(".agent-file-actions .primary");
    expect(button).not.toBeNull();
    return button!;
  };
  try {
    await settle();
    expect(textarea().value).toBe(mainContent);
    const editor = textarea();
    expect(editor.disabled).toBe(false);
    editor.value = draft;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    expect(textarea().value).toBe(draft);
    await vi.waitFor(() => expect(save().disabled).toBe(false));
    if (transition === "pending refresh" || transition === "failed refresh") {
      const reset = () => mounted.getByRole<HTMLButtonElement>("button", { name: "Reset" });
      const refresh = container.querySelector<HTMLButtonElement>("#agent-panel .refresh-button");
      expect(refresh?.disabled).toBe(false);
      expect(reset().disabled).toBe(false);
      holdRefresh = true;
      refresh!.click();
      expect(request.mock.calls.filter(([method]) => method === "agents.files.list")).toHaveLength(
        2,
      );
      await vi.waitFor(() => {
        expect(save().disabled).toBe(true);
        expect(reset().disabled).toBe(true);
      });
      save().click();
      reset().click();
      expect(request.mock.calls.some(([method]) => method === "agents.files.set")).toBe(false);
      expect(textarea().value).toBe(draft);
      if (transition === "failed refresh") {
        pendingRefresh.reject(new Error("Inventory unavailable"));
        await vi.waitFor(() =>
          expect(container.querySelector(".callout.danger")?.textContent).toBe(
            "Inventory unavailable",
          ),
        );
      } else {
        pendingRefresh.resolve();
      }
      await vi.waitFor(() => {
        expect(save().disabled).toBe(false);
        expect(reset().disabled).toBe(false);
      });
      expect(textarea().value).toBe(draft);
      return;
    }
    if (transition === "file tabs") {
      tab("SOUL.md");
      await settle();
      expect(textarea().value).toBe("main SOUL.md saved");
      tab("AGENTS.md");
      await settle();
    } else if (transition !== "reconnect") {
      if (transition === "pending save" || transition === "pending reconnect") {
        save().focus();
        save().click();
        await vi.waitFor(() => {
          expect(request).toHaveBeenCalledWith("agents.files.set", {
            agentId: "main",
            name: "AGENTS.md",
            content: draft,
            expectedWorkspace: "/tmp/main",
            expectedHash: "a".repeat(64),
          });
          expect(save().textContent).toContain("Saving");
          expect(save().getAttribute("aria-disabled")).toBe("true");
          expect(save().disabled).toBe(false);
          expect(document.activeElement).toBe(save());
        });
        save().click();
        expect(request.mock.calls.filter(([method]) => method === "agents.files.set")).toHaveLength(
          1,
        );
        // The next user input starts in a new browser task, after the action's first frame.
        await new Promise((resolve) => {
          setTimeout(resolve, 0);
        });
      }
      if (transition === "pending reconnect") {
        emitGatewaySnapshot(currentGateway, { ...connected, phase: "reconnecting" });
        emitGatewaySnapshot(currentGateway, connected);
        await settle();
        expect(save().textContent).not.toContain("Saving");
        expect(textarea().disabled).toBe(false);
        expect(textarea().value).toBe(draft);
        pendingSave.resolve();
        return;
      }
      selection.set("research");
      await settle();
      expect(textarea().value).toBe("research AGENTS.md saved");
      if (transition === "pending save") {
        expect(save().textContent).not.toContain("Saving");
        expect(textarea().disabled).toBe(false);
        pendingSave.resolve();
        await request.mock.results.find(
          (_, index) => request.mock.calls[index]?.[0] === "agents.files.set",
        )?.value;
        expect(textarea().value).toBe("research AGENTS.md saved");
      }
      if (
        transition === "external update" ||
        transition === "missing file" ||
        transition === "matching external update"
      ) {
        mainContent = transition === "matching external update" ? draft : "changed on disk";
        mainHash = "b".repeat(64);
        mainMissing = false;
      } else if (transition === "connection replacement") {
        mainContent = "replacement Gateway instructions";
        const replacement = { request } as unknown as GatewayBrowserClient;
        emitGatewaySnapshot(currentGateway, { ...connected, client: replacement });
        await settle();
      }
      selection.set("main");
      await settle();
    } else {
      emitGatewaySnapshot(currentGateway, { ...connected, phase: "reconnecting" });
      emitGatewaySnapshot(currentGateway, connected);
      await settle();
    }
    expect(textarea().value).toBe(transition === "connection replacement" ? mainContent : draft);
    if (transition !== "pending save") {
      expect(request.mock.calls.some(([method]) => method === "agents.files.set")).toBe(false);
    } else {
      expect(save().disabled).toBe(true);
    }
    if (transition === "external update" || transition === "missing file") {
      expect(page.read().readData().agentFileEditors["AGENTS.md"]?.content).toBe("changed on disk");
      save().click();
      await vi.waitFor(() => {
        expect(container.textContent).toContain("File changed on disk");
      });
      expect(request).toHaveBeenLastCalledWith("agents.files.set", {
        agentId: "main",
        name: "AGENTS.md",
        content: draft,
        expectedWorkspace: "/tmp/main",
        ...(transition === "missing file"
          ? { expectedMissing: true }
          : { expectedHash: "a".repeat(64) }),
      });
      selection.set("research");
      await settle();
      selection.set("main");
      await settle();
      expect(textarea().value).toBe(draft);
      expect(container.querySelector(".callout.danger")?.textContent).toContain("Overwrite");
    } else if (transition === "matching external update") {
      expect(save().disabled).toBe(true);
      const next = textarea();
      next.value = "next edit";
      next.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.waitFor(() => expect(save().disabled).toBe(false));
      save().click();
      await vi.waitFor(() =>
        expect(page.read().readData().agentFileEditors["AGENTS.md"]?.content).toBe("next edit"),
      );
      expect(save().disabled).toBe(true);
      expect(request).toHaveBeenLastCalledWith("agents.files.set", {
        agentId: "main",
        name: "AGENTS.md",
        content: "next edit",
        expectedWorkspace: "/tmp/main",
        expectedHash: "b".repeat(64),
      });
    }
  } finally {
    pendingSave.resolve();
    pendingRefresh.resolve();
    page.dispose();
    mounted.unmount();
  }
});
