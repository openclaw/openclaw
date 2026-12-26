import fs from "node:fs";
import { createRequire } from "node:module";
import { type as osType } from "node:os";
import path, { sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const nativeRequire = createRequire(import.meta.url);

// oxlint-disable-next-line eslint/no-underscore-dangle -- Vitest owns this exact published global name.
declare const __vitest_mocker__: {
  resolveId: (id: string, importer?: string) => Promise<unknown>;
  resolveMocks: () => Promise<void>;
  moduleRunner: {
    vitestOptions: {
      transport: { fetchModule: (...args: unknown[]) => Promise<unknown> };
    };
  };
};

function observeFetch(id: string, onFetch: () => void) {
  const { transport } = __vitest_mocker__.moduleRunner.vitestOptions;
  const fetchModule = transport.fetchModule.bind(transport);
  return vi.spyOn(transport, "fetchModule").mockImplementation((...args) => {
    const result = fetchModule(...args);
    if (args[0] === id) {
      onFetch();
    }
    return result;
  });
}

afterEach(async () => {
  vi.doUnmock("node:path");
  vi.doUnmock("node:os");
  await __vitest_mocker__.resolveMocks();
  vi.resetModules();
});

it("loads one native source graph while preserving Vitest module mocks", async () => {
  const root = tempDirs.make("openclaw-vitest-native-source-");
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  fs.writeFileSync(
    path.join(root, "leaf.ts"),
    "export enum State { Waiting, Ready }\nexport const token = {};",
  );
  fs.writeFileSync(
    path.join(root, "sdk.ts"),
    'import { State, token } from "./leaf.js"; export { token }; export const state = State.Ready;',
  );
  const probePath = path.join(root, "probe.cjs");
  fs.writeFileSync(
    probePath,
    `module.exports = async () => {
      const required = require("./sdk.ts");
      const imported = await import("./sdk.ts");
      return { sameOwner: required.token === imported.token, state: required.state };
    };`,
  );
  vi.doMock("node:path", () => ({ sep: "mocked" }));
  expect((await import("node:path")).sep).toBe("mocked");
  const probe: unknown = nativeRequire(probePath);
  if (typeof probe !== "function") {
    throw new Error("Native source fixture did not export its probe");
  }
  expect(await probe()).toEqual({ sameOwner: true, state: 1 });
  expect((await import("node:path")).sep).toBe("mocked");
});

it("waits for an in-flight unmock before another import reads its registry", async () => {
  vi.doMock("node:path", () => ({ sep: "mocked" }));
  expect((await import("node:path")).sep).toBe("mocked");
  const mocker = __vitest_mocker__;
  const resolveId = mocker.resolveId;
  const resolving = createDeferred();
  const release = createDeferred();
  const fetching = createDeferred();
  mocker.resolveId = async (id, importer) => {
    if (id === "node:path") {
      resolving.resolve();
      await release.promise;
    }
    return resolveId.call(mocker, id, importer);
  };
  vi.doUnmock("node:path");
  const first = import("node:os");
  let second: Promise<string> | undefined;
  try {
    await resolving.promise;
    using _ = observeFetch("node:path", fetching.resolve);
    let completed = false;
    second = import("node:path").then((module) => {
      completed = true;
      return module.sep;
    });
    await fetching.promise;
    await nextTurn();
    expect.soft(completed).toBe(false);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    mocker.resolveId = resolveId;
  }
  await expect(first).resolves.toBeDefined();
  await expect(second).resolves.toBe(sep);
});

it("applies a replacement queued while the first import resolves", async () => {
  const mocker = __vitest_mocker__;
  const resolveId = mocker.resolveId.bind(mocker);
  using resolver = vi.spyOn(mocker, "resolveId");
  resolver.mockImplementationOnce(async (id, importer) => {
    const resolved = await resolveId(id, importer);
    vi.doMock("node:path", () => ({ sep: "latest" }));
    return resolved;
  });
  vi.doMock("node:path", () => ({ sep: "first" }));
  expect((await import("node:path")).sep).toBe("latest");
});

it("allows a mock factory to import actual exports and register another mock", async () => {
  vi.doMock("node:path", async () => {
    const actual = await vi.importActual<typeof import("node:path")>("node:path");
    vi.doMock("node:os", () => ({ type: () => "nested" }));
    const nested = await import("node:os");
    return { sep: `${actual.sep}:${nested.type()}` };
  });
  expect((await import("node:path")).sep).toBe(`${sep}:nested`);
});

it.each(["real", "mocked"])("isolates a failed mock from a %s import", async (mode) => {
  const mocker = __vitest_mocker__;
  const resolveId = mocker.resolveId;
  const resolving = createDeferred();
  const release = createDeferred();
  const failure = new Error("synthetic mock resolution failure");
  mocker.resolveId = async (id, importer) => {
    if (id === "node:path") {
      resolving.resolve();
      await release.promise;
      throw failure;
    }
    return resolveId.call(mocker, id, importer);
  };
  vi.doMock("node:path", () => ({ sep: "unresolved" }));
  const first = import("node:path").catch((error: unknown) => error);
  let second: Promise<typeof import("node:os")> | undefined;
  try {
    await resolving.promise;
    if (mode === "mocked") {
      vi.doMock("node:os", () => ({ type: () => "recovered" }));
    }
    using _ = observeFetch("node:os", release.resolve);
    second = import("node:os");
    expect(await first).toMatchObject({ name: "Error", message: failure.message });
    expect((await second).type()).toBe(mode === "mocked" ? "recovered" : osType());
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    mocker.resolveId = resolveId;
  }
});

it("rejects the affected import when an unrelated import starts registration", async () => {
  const resolving = createDeferred();
  const release = createDeferred();
  const failure = new Error("node:path registration failed");
  using resolver = vi.spyOn(__vitest_mocker__, "resolveId");
  resolver.mockImplementationOnce(async () => {
    resolving.resolve();
    await release.promise;
    throw failure;
  });
  vi.doMock("node:path", () => ({ sep: "mocked" }));
  const os = import("node:os");
  await resolving.promise;
  using _ = observeFetch("node:path", release.resolve);
  const [, affected] = await Promise.allSettled([os, import("node:path")]);
  expect(affected).toMatchObject({ status: "rejected", reason: { message: failure.message } });
  expect((await os).type()).toBe(osType());
});

it("reports a failed in-flight registration to cleanup joining with an empty queue", async () => {
  const mocker = __vitest_mocker__;
  const failure = new Error("mock registration failed during cleanup");
  using resolver = vi.spyOn(mocker, "resolveId");
  resolver.mockRejectedValueOnce(failure);
  vi.doMock("node:path", () => ({ sep: "mocked" }));
  const results = await Promise.allSettled([mocker.resolveMocks(), mocker.resolveMocks()]);
  expect(results).toEqual([
    { status: "rejected", reason: failure },
    { status: "rejected", reason: failure },
  ]);
});

it.each(["unmock", "replacement"])("recovers via a root-relative %s", async (action) => {
  using resolver = vi.spyOn(__vitest_mocker__, "resolveId");
  resolver.mockRejectedValueOnce(new Error("relative mock failed"));
  vi.doMock("../helpers/promise.ts");
  try {
    expect((await import("node:os")).type()).toBe(osType());
    await expect(import("../helpers/promise.ts")).rejects.toThrow("relative mock failed");
    if (action === "unmock") {
      vi.doUnmock("/test/helpers/promise.ts");
      const actual = await import("../helpers/promise.ts");
      expect(actual.createDeferred().promise).toBeInstanceOf(Promise);
    } else {
      vi.doMock("/test/helpers/promise.ts", async (importOriginal) => ({
        ...(await importOriginal<typeof import("../helpers/promise.ts")>()),
        createDeferred: () => "replaced",
      }));
      const explicit =
        await vi.importMock<typeof import("../helpers/promise.ts")>("../helpers/promise.ts");
      expect(explicit.createDeferred()).toBe("replaced");
      expect((await import("../helpers/promise.ts")).createDeferred()).toBe("replaced");
    }
    await __vitest_mocker__.resolveMocks();
  } finally {
    vi.doUnmock("../helpers/promise.ts");
  }
});

it.each([
  {
    specifier: "../helpers/promise.js",
    target: "/test/helpers/promise.ts",
    literal: () => import("../helpers/promise.js"),
    mapped: () => import("../helpers/promise.ts"),
  },
  {
    specifier: "zod",
    target: "/test/vitest/zod-runtime.ts",
    literal: () => import("zod"),
    mapped: () => import("../vitest/zod-runtime.ts"),
  },
])(
  "retains the original $specifier error until unmocked by target",
  async ({ specifier, target, literal, mapped }) => {
    const mocker = __vitest_mocker__;
    const stale = vi.fn(() => ({ stale: true }));
    vi.doMock(target, stale);
    await mocker.resolveMocks();
    const failure = new Error("mock registration failed");
    using resolver = vi.spyOn(mocker, "resolveId");
    resolver
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(new Error("identity lookup failed"));
    vi.doMock(specifier);
    try {
      await expect(mocker.resolveMocks()).rejects.toBe(failure);
      await expect.soft(vi.importMock(target)).rejects.toBe(failure);
      expect(stale).not.toHaveBeenCalled();
      await expect.soft(literal()).rejects.toThrow(failure.message);
      await expect.soft(mapped()).rejects.toThrow(failure.message);
      await expect.soft(import(specifier)).rejects.toThrow(failure.message);
      expect((await import("node:os")).type()).toBe(osType());
      vi.doUnmock(target);
      await mocker.resolveMocks();
      await expect(mapped()).resolves.toBeDefined();
    } finally {
      vi.doUnmock(specifier);
    }
  },
);

it("recovers a shared resolved virtual mock from another importer", async () => {
  const root = tempDirs.make("vitest-virtual-", import.meta.dirname);
  async function install(name: string): Promise<{
    register: () => void;
    clear: () => void;
    load: () => Promise<{ name: string }>;
  }> {
    const file = path.join(root, `${name}.ts`);
    fs.writeFileSync(
      file,
      `import { vi } from "vitest";
         const id = "virtual:shared";
         export const register = () => { vi.doMock(id, () => ({ name: ${JSON.stringify(name)} })); };
         export const clear = () => { vi.doUnmock(id); };
         export const load = async () => await vi.importMock(id);`,
    );
    return import(file);
  }
  const first = await install("first");
  const second = await install("second");
  const failure = new Error("shared mock registration failed");
  using resolver = vi.spyOn(__vitest_mocker__, "resolveId");
  resolver.mockResolvedValue({
    id: "virtual:shared",
    url: "/@id/virtual:shared",
    file: "virtual:shared",
    external: "virtual:shared",
  });
  resolver.mockRejectedValueOnce(failure);
  first.register();
  try {
    await expect(__vitest_mocker__.resolveMocks()).rejects.toBe(failure);
    second.register();
    await expect(__vitest_mocker__.resolveMocks()).resolves.toBeUndefined();
    await expect(second.load()).resolves.toMatchObject({ name: "second" });
  } finally {
    first.clear();
    await __vitest_mocker__.resolveMocks();
  }
});

it.each([
  { relative: false, failedFirst: true, missingSecond: false },
  { relative: false, failedFirst: false, missingSecond: false },
  { relative: true, failedFirst: true, missingSecond: false },
  { relative: true, failedFirst: true, missingSecond: true },
])(
  "isolates copies with relative=$relative, failedFirst=$failedFirst, missingSecond=$missingSecond",
  async ({ relative, failedFirst, missingSecond }) => {
    const root = tempDirs.make("vitest-copies-", import.meta.dirname);
    const modulePath = relative ? "adapter.mjs" : "node_modules/example-dep/index.mjs";
    async function install(copy: string): Promise<{
      register: () => void;
      clear: () => void;
      load: () => Promise<{ default: string }>;
    }> {
      const dir = path.join(root, copy);
      const file = path.join(dir, modulePath);
      const dep = path.dirname(file);
      fs.mkdirSync(dep, { recursive: true });
      if (!relative) {
        fs.writeFileSync(path.join(dep, "package.json"), '{"exports":"./index.mjs"}');
      }
      if (!relative || (copy !== "first" && !missingSecond)) {
        fs.writeFileSync(file, `export default ${JSON.stringify(copy)};`);
      }
      const helper = path.join(dir, "helper.ts");
      fs.writeFileSync(
        helper,
        `import { vi } from "vitest";
       const id = ${JSON.stringify(relative ? "./adapter.mjs" : "example-dep")};
       export const register = () => { vi.doMock(id); };
       export const clear = () => { vi.doUnmock(id); };
       export const load = async () => ${relative ? "await vi.importMock(id)" : "import(id)"};`,
      );
      return import(helper);
    }
    const first = await install("first");
    const second = await install("second");
    const loadFirst = () => import(path.join(root, "first", modulePath));
    const failure = new Error("first copy registration failed");
    using resolver = vi.spyOn(__vitest_mocker__, "resolveId");
    resolver.mockRejectedValueOnce(failure);
    first.register();
    try {
      await expect(__vitest_mocker__.resolveMocks()).rejects.toBe(failure);
      if (!missingSecond) {
        const leading = failedFirst ? first.load() : second.load();
        const trailing = failedFirst ? second.load() : first.load();
        const [failed, healthy] = await Promise.allSettled(
          failedFirst ? [leading, trailing] : [trailing, leading],
        );
        expect
          .soft(failed)
          .toMatchObject({ status: "rejected", reason: { message: failure.message } });
        expect.soft(healthy).toMatchObject({ status: "fulfilled", value: { default: "second" } });
      }
      second.clear();
      await expect.soft(__vitest_mocker__.resolveMocks()).rejects.toBe(failure);
      await expect.soft(loadFirst()).rejects.toThrow(failure.message);
    } finally {
      if (relative) {
        fs.writeFileSync(path.join(root, "first", modulePath), 'export default "first";');
      }
      first.clear();
      await __vitest_mocker__.resolveMocks();
    }
    await expect(loadFirst()).resolves.toMatchObject({ default: "first" });
  },
);
