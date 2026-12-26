/* @vitest-environment jsdom */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createComponent } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../../test/helpers/temp-dir.ts";
import { i18n } from "../../../i18n/index.ts";
import { pt_BR } from "../../../i18n/locales/pt-BR.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { ChatConversationNoticesContent } from "../chat-view-notices-content.tsx";
import { workspaceConflictGitCommands } from "./chat-workspace-conflict-actions.tsx";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const conflict = {
  paths: ["src/local.ts"],
  stagedResultRef: "refs/openclaw/worker-results/claim-test",
};

afterEach(async () => {
  i18n.registerTranslation("pt-BR", pt_BR);
  await i18n.setLocale("en");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "execCommand");
  document.body.replaceChildren();
});

describe("workspace conflict copy actions", () => {
  it("renders the compact summary and command disclosure from the active locale", async () => {
    i18n.registerTranslation("pt-BR", {
      chat: {
        workspaceConflict: {
          titleOne: "1 conflito de workspace na nuvem",
          summary: "Versoes locais mantidas.",
          showCommands: "Mostrar comandos",
          inspectCloud: "Inspecionar versao da nuvem",
          saveCopy: "Salvar versao da nuvem",
          stagedResult: "Resultado preparado",
          copyStagedResult: "Copiar referencia",
          copyInspectCommand: "Copiar comando de inspecao",
          copySaveCommand: "Copiar comando da nuvem",
          commandHelp: "Execute estes comandos.",
        },
      },
    });
    await i18n.setLocale("pt-BR");
    const container = document.body.appendChild(document.createElement("div"));

    mountSolid(
      () => createComponent(ChatConversationNoticesContent, { workspaceConflict: conflict }),
      {
        container,
      },
    );

    expect(container.querySelector(".chat-composer-neighbor-card__copy")?.textContent).toContain(
      "Versoes locais mantidas.",
    );
    expect(
      container.querySelector(".chat-workspace-conflict-commands-disclosure summary")?.textContent,
    ).toBe("Mostrar comandos");
  });

  it.each([
    { copied: true, expected: "Copied" },
    { copied: false, expected: "Couldn’t copy. Try again." },
  ])("shows visible feedback when clipboard success is $copied", async ({ copied, expected }) => {
    const writeText = copied
      ? vi.fn().mockResolvedValue(undefined)
      : vi.fn().mockRejectedValue(new DOMException("Clipboard access denied"));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    const container = document.body.appendChild(document.createElement("div"));
    mountSolid(
      () => createComponent(ChatConversationNoticesContent, { workspaceConflict: conflict }),
      {
        container,
      },
    );

    const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
      candidate.textContent?.includes("Copy cloud inspect command"),
    );
    button?.click();

    await vi.waitFor(() => expect(button?.textContent?.trim()).toBe(expected));
    expect(button?.getAttribute("aria-label")).toBeNull();
    expect(writeText).toHaveBeenCalledWith(
      "git show 'refs/openclaw/worker-results/claim-test:src/local.ts'",
    );
  });

  it("saves cloud versions beside later edits without replacing anything", () => {
    const root = tempDirs.make("openclaw-conflict-copy-");
    const at = (entryPath: string) => path.join(root, entryPath);
    const sh = (command: string, cwd = root) =>
      execFileSync("bash", ["-c", command], { cwd, encoding: "utf8", stdio: "pipe" });
    const file = "src/[...it's]/plan.txt";
    const cloud = "one\ntwo\r\n$Id$\n";
    const stagedResultRef = "refs/openclaw/worker-results/2d47a263-5072-4caf-9aef-a300851ac701";
    const save = (entryPath: string, cwd?: string) =>
      sh(workspaceConflictGitCommands({ paths: [entryPath], stagedResultRef })!.saveCopy, cwd);
    fs.mkdirSync(at("src/folder"), { recursive: true });
    fs.mkdirSync(at("src/[...it's]"));
    fs.writeFileSync(at(file), cloud, { mode: 0o755 });
    fs.writeFileSync(at("src/folder/new.txt"), "from the cloud");
    fs.symlinkSync("target", at("link"));
    sh(
      `git init -q && git add . && git -c user.name=t -c user.email=t@example.invalid commit -qm cloud && git update-ref ${stagedResultRef} HEAD`,
    );
    fs.writeFileSync(at(".gitattributes"), "*.txt text eol=crlf ident\n");
    sh("git add .gitattributes");
    fs.writeFileSync(at(file), "edited weeks later");
    fs.renameSync(at("src/folder"), at("src/moved"));

    save(file, at("src/moved"));
    save("src/folder");
    save("src/folder/new.txt");
    save("link");

    const copy = at(`${file}.cloud-851ac701/plan.txt`);
    expect(fs.readFileSync(copy, "utf8")).toBe(cloud);
    expect(fs.statSync(copy).mode & 0o100).toBe(0o100);
    expect(fs.readFileSync(at("src/folder.cloud-851ac701/folder/new.txt"), "utf8")).toBe(
      "from the cloud",
    );
    expect(fs.existsSync(at("src/folder/new.txt.cloud-851ac701/new.txt"))).toBe(true);
    expect(fs.readlinkSync(at("link.cloud-851ac701/link"))).toBe("target");
    fs.writeFileSync(copy, "edited copy");
    expect(() => save(file)).toThrow();
    expect(() => save("src/deleted.ts")).toThrow();
    expect(fs.existsSync(at("src/deleted.ts.cloud-851ac701"))).toBe(false);
    expect(fs.readFileSync(copy, "utf8")).toBe("edited copy");
    expect(fs.readFileSync(at(file), "utf8")).toBe("edited weeks later");
  });
});
