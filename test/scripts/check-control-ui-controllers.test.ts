import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../scripts/check-control-ui-controllers.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

const observedBatches = vi.hoisted((): { current: string[][] | undefined } => ({
  current: undefined,
}));
vi.mock("../../scripts/lib/native-typescript.mts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../scripts/lib/native-typescript.mts")>();
  return {
    ...actual,
    createNativeTypeScriptParser: (
      ...args: Parameters<typeof actual.createNativeTypeScriptParser>
    ) => {
      const parser = actual.createNativeTypeScriptParser(...args);
      const parse = parser.parseSourceFiles;
      parser.parseSourceFiles = (sources) => {
        observedBatches.current?.push(sources.map(({ fileName }) => fileName));
        return parse(sources);
      };
      return parser;
    },
  };
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const errors = vi.fn();
beforeEach(() => {
  errors.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(errors);
});
afterEach(() => {
  observedBatches.current = undefined;
  vi.restoreAllMocks();
});

function write(root: string, file: string, source: string) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
}

function git(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, env: createNestedGitEnv(), stdio: "ignore" });
}

function fixture(source = "export {};\n") {
  const root = tempDirs.make("openclaw-controller-guard-");
  git(root, ["init"]);
  write(root, "ui/src/view.ts", source);
  return root;
}

function runLint(root: string, args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", path.resolve("scripts/tsx.mjs"), path.resolve("scripts/run-lint.mts"), ...args],
    {
      cwd: root,
      env: createNestedGitEnv(),
      encoding: "utf8",
    },
  );
}

describe("Control UI controller guard", () => {
  it("keeps parser batches bounded while checking every file in both passes", () => {
    const root = fixture();
    const files = Array.from(
      { length: 35 },
      (_, index) => `ui/src/batch/file-${String(index).padStart(2, "0")}.tsx`,
    );
    const safe = 'export const label = "Controller classList";';
    for (const file of files) {
      write(root, file, safe);
    }
    observedBatches.current = [];
    expect(main(root, [])).toBe(0);
    expect(observedBatches.current.map((batch) => batch.length)).toEqual([32, 3, 32, 3]);
    expect(observedBatches.current.flat()).toEqual([...files, ...files]);

    const last = files.at(-1)!;
    write(root, last, "export class LastController {};");
    observedBatches.current = [];
    errors.mockClear();
    expect(main(root, [])).toBe(1);
    expect(observedBatches.current.flat()).toEqual(files);
    expect(errors.mock.calls.flat().join("\n")).toContain(last);

    write(root, last, safe + "\nexport const view = <div classList={{ active: true }} />;");
    observedBatches.current = [];
    errors.mockClear();
    expect(main(root, [])).toBe(1);
    expect(observedBatches.current.flat()).toEqual([...files, ...files]);
    expect(errors.mock.calls.flat().join("\n")).toContain(`${last}:2: classList is removed`);
  });

  it("limits the opaque widget input runtime to one document-lifetime listener", () => {
    const root = fixture();
    const file = "ui/src/lib/widget-input-runtime.js";
    const listener = 'window.addEventListener("message", handler);';
    write(root, file, listener);
    expect(main(root, [])).toBe(0);
    write(root, file, listener + "\n" + listener);
    expect(main(root, [])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain(
      "opaque widget input runtime permits only one native listener",
    );
  });

  it.each([
    "extensions/workboard/browser/page.tsx",
    "extensions/memory-core/browser/page.tsx",
    "extensions/nostr/browser/page.tsx",
    "extensions/whatsapp/browser/page.tsx",
    "extensions/clawrouter/src/control-ui.tsx",
    "extensions/x/src/control-ui.tsx",
  ])("rejects forbidden Solid patterns in the plugin view %s", (file) => {
    const root = fixture();
    write(root, file, 'element.addEventListener("click", handler);');
    expect(main(root, [])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain(`${file}:1`);
  });

  it("permits Solid integrations without per-file budgets in host and plugin views", () => {
    const root = fixture();
    const source = [
      'import { createEffect, flush, getOwner, onCleanup, runWithOwner, untrack } from "solid-js";',
      "createEffect(read, apply); createEffect(other, sync);",
      "runWithOwner(getOwner(), () => untrack(read)); flush(); onCleanup(dispose);",
      'const panel = import("./panel.tsx");',
    ].join("\n");
    write(root, "ui/src/pages/view.tsx", source);
    write(
      root,
      "extensions/nostr/browser/lifetime.ts",
      `${source}\nsocket.addEventListener("open", start); socket.addEventListener("close", stop);`,
    );
    write(
      root,
      "ui/src/components/markdown.ts",
      'root.querySelectorAll("a"); root.querySelector("b");',
    );
    write(root, "extensions/nostr/src/server.ts", 'element.querySelector("button");');
    write(root, "extensions/nostr/browser/profile.test.tsx", 'element.querySelector("button");');
    write(
      root,
      "extensions/workboard/browser/test/dom-host.ts",
      'element.querySelector("button");',
    );
    expect(main(root, []), errors.mock.calls.flat().join("\n")).toBe(0);
  });

  it.each([
    'import { createRenderEffect as render } from "solid-js"; render(() => 1, () => {});',
    'import * as solid from "solid-js"; solid.createRenderEffect(() => 1, () => {});',
    'element["addEventListener"]("click", handler);',
    'element?.querySelector<HTMLElement>("button");',
    'element[`querySelectorAll`]("button");',
    String.raw`import { root } from "./root"; root["query\u0053elector"]("button");`,
    'import { createComponent as render } from "solid-js"; render(View, {});',
    'import * as solid from "solid-js"; solid["createComponent"]?.(View, {});',
    "const view = <div classList={{ active: true }} />;",
    "const view = <div {...{ classList: { active: true } }} />;",
    "const view = <div {...{ classList }} />;",
  ])("rejects forbidden production call syntax: %s", (source) => {
    const root = fixture();
    write(root, "ui/src/new.tsx", source);
    expect(main(root, [])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain("ui/src/new.tsx:1");
    expect(errors.mock.calls.flat().join("\n")).toContain("refactor-checklist.md");
  });

  it("excludes test helpers, comments, and strings; permits primitive render effects", () => {
    const root = fixture('// createEffect(() => {});\nconst example = "element.querySelector()";');
    write(root, "ui/src/text.ts", String.raw`const example = "query\u0053elector";`);
    write(root, "ui/src/lib/reactive/binding.ts", "createRenderEffect(read, write);");
    for (const name of [
      "view.test.tsx",
      "view.test-helpers.ts",
      "view.test-support.ts",
      "view.test-harness.ts",
    ]) {
      write(
        root,
        `ui/src/${name}`,
        'import { createComponent, onCleanup } from "solid-js"; createComponent(View, {}); onCleanup(dispose); const view = <div classList={{ active: true }} />; element.querySelector("button");',
      );
    }
    expect(main(root, [])).toBe(0);
  });

  it("permits the remaining context factory, native classList, and unrelated factory names", () => {
    const root = fixture();
    write(
      root,
      "ui/src/lib/reactive/context.ts",
      'import { createComponent } from "solid-js"; createComponent(Context, props);',
    );
    write(
      root,
      "ui/src/view.tsx",
      [
        'import { createComponent as render } from "./factory.ts";',
        'import { createComponent } from "solid-js";',
        'render(View, {}); element.classList.toggle("active");',
        "function local(createComponent: any) { createComponent(View, {}); }",
        "// <div classList={{ active: true }} />",
      ].join("\n"),
    );
    expect(main(root, [])).toBe(0);
  });

  it.each([
    'import { createMemo as memo } from "solid-js"; memo(() => true);',
    'import * as solid from "solid-js"; solid.createMemo(() => { return "ready"; });',
  ])("rejects a memo that only returns a literal: %s", (source) => {
    const root = fixture(source);
    expect(main(root, [])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain("createMemo of a literal is unnecessary");
  });

  it("preserves equality, async, option-bearing, and non-Solid memos", () => {
    const root = fixture(
      [
        'import { createMemo } from "solid-js";',
        'import { createMemo as otherMemo } from "./owner.ts";',
        "createMemo(() => props.value);",
        "createMemo(() => false, { equals: false });",
        "createMemo(async () => true);",
        "createMemo((previous) => 0);",
        "createMemo(() => { track(); return 1; });",
        "createMemo(() => ({}));",
        "createMemo(() => undefined);",
        "otherMemo(() => true);",
        "function local(createMemo: any) { createMemo(() => true); }",
      ].join("\n"),
    );
    expect(main(root, [])).toBe(0);
  });

  it("ignores type-only imports and omitted bindings", () => {
    const root = fixture(
      [
        'import type { flush, createMemo } from "solid-js";',
        'import { type getOwner } from "@solidjs/signals";',
        "const [, second] = pair;",
        "flush(); getOwner(); createMemo(() => true);",
      ].join("\n"),
    );
    expect(main(root, [])).toBe(0);
  });

  it("checks staged host and plugin sources instead of the working tree", () => {
    const root = fixture();
    const files = ["ui/src/view.ts", "extensions/nostr/browser/lifetime.ts"];
    for (const file of files) {
      write(root, file, 'root.querySelector("button");');
    }
    git(root, ["add", "."]);
    for (const file of files) {
      write(root, file, "export {};\n");
    }
    expect(main(root, ["--staged"])).toBe(1);
    for (const file of files) {
      expect(errors.mock.calls.flat().join("\n")).toContain(`${file}:1: querySelector`);
    }
    expect(main(root, [])).toBe(0);
  });

  it.each(["./lib/reactive/solid-controller-host.ts", "./lib/subscriptions-controller.ts"])(
    "rejects existing and new production or test consumers of retired %s",
    (module) => {
      const root = fixture(`import "${module}";\n`);
      expect(main(root, [])).toBe(1);
      fs.writeFileSync(path.join(root, "ui/src/view.ts"), "export {};\n");
      for (const name of ["new.ts", "new.test.ts"]) {
        const target = path.join(root, "ui/src", name);
        for (const source of [
          `import type { LegacyHost } from "${module}";`,
          `export { LegacyHost } from "${module}";`,
          `const load = () => import("${module}");`,
          `const load = () => import(\`${module}\`);`,
          `type Host = import("${module}").LegacyHost;`,
        ]) {
          fs.writeFileSync(target, source);
          expect(main(root, []), source).toBe(1);
        }
        fs.writeFileSync(target, `// import "${module}";\nconst example = "${module}";\n`);
      }
      expect(main(root, [])).toBe(0);
    },
  );

  it.each([
    "ui/src/lib/reactive/solid-controller-host.ts",
    "ui/src/lib/subscriptions-controller.ts",
  ])("rejects restoring retired %s without an importer", (file) => {
    const root = fixture("export {};\n");
    write(root, file, "export {};\n");
    expect(main(root, [])).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain(file);
  });

  it("rejects retired host contracts under other production or test paths", () => {
    const root = fixture("export {};\n");
    for (const name of ["replacement.ts", "replacement.test.ts"]) {
      const file = `ui/src/${name}`;
      const target = path.join(root, file);
      for (const source of [
        "export interface SolidController {}",
        "export interface SolidControllerHost {}",
        "interface ReplacementHost { addController(controller: unknown): void }",
        "const retire = (host: { removeController(): void }) => host.removeController();",
        'import type { SolidController as LegacyController } from "./other.ts";',
        'import type { LegacyHost as SolidControllerHost } from "./other.ts";',
        'type Host = import("./other.ts").SolidControllerHost;',
      ]) {
        errors.mockClear();
        fs.writeFileSync(target, source);
        expect(main(root, []), source).toBe(1);
        expect(errors.mock.calls.flat().join("\n")).toContain(file);
      }
      fs.writeFileSync(
        target,
        '// interface SolidController {}\nconst example = "SolidControllerHost";\ninterface SolidControllerOptions {}\n',
      );
    }
    expect(main(root, [])).toBe(0);
  });

  it.each([
    "class NewController {}",
    "const Controller = class NewController {};",
    "const host = { hostConnected() {} };",
    "const host = { hostDisconnected() {} };",
  ])("rejects production controller patterns: %s", (source) => {
    const root = fixture(source);
    expect(main(root, []), source).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain("ui/src/view.ts");
    fs.writeFileSync(path.join(root, "ui/src/view.ts"), "export {};\n");
    expect(main(root, [])).toBe(0);
  });

  it("ignores examples and test-only lifecycle/class patterns", () => {
    const root = fixture('// class OldController {}\nconst text = "hostConnected";\n');
    write(root, "ui/src/view.test.ts", "class TestController { hostDisconnected() {} }\n");
    expect(main(root, [])).toBe(0);
  });

  it("rejects redraw contracts in production and tests independently of controller retirement", () => {
    const root = fixture();
    for (const name of ["new.tsx", "new.test.tsx"]) {
      const target = path.join(root, "ui/src", name);
      for (const source of [
        "interface Host { requestUpdate(): void }",
        "host.requestUpdate?.();",
        'host["requestUpdate"]();',
        'vi.spyOn(host, "requestUpdate");',
      ]) {
        errors.mockClear();
        fs.writeFileSync(target, source);
        expect(main(root, []), source).toBe(1);
        expect(errors.mock.calls.flat().join("\n")).toContain(`ui/src/${name}`);
      }
      fs.writeFileSync(
        target,
        '// requestUpdate() is retired.\nconst text = "Use signals instead of requestUpdate.";\n',
      );
    }
    expect(main(root, [])).toBe(0);
  });

  it("preserves staged scope through the full lint entry point", () => {
    const root = fixture();
    const source = path.join(root, "ui/src/new.ts");
    fs.writeFileSync(source, "class NewController {}\n");
    git(root, ["add", "."]);
    fs.writeFileSync(source, "export {};\n");
    const staged = runLint(root, ["--staged", "--only=extensions"]);
    expect(staged.error).toBeUndefined();
    expect(staged.status, staged.stderr).toBe(1);
    expect(staged.stderr).toContain("ui/src/new.ts");
  });
});
