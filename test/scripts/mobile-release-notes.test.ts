import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateMobileReleaseNotes,
  renderMobileReleaseNotes,
} from "../../scripts/lib/mobile-release-notes.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  commit as commitRepo,
  git,
  initGit,
  write as writeFile,
} from "./mobile-release-git.test-support.js";

const api = vi.hoisted(() => ({ parse: vi.fn(), useSdk: false }));
vi.mock("openai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openai")>();
  return {
    ...actual,
    default: class {
      responses: Pick<InstanceType<typeof actual.default>["responses"], "parse">;
      constructor(options: ConstructorParameters<typeof actual.default>[0]) {
        this.responses = api.useSdk ? new actual.default(options).responses : { parse: api.parse };
      }
    },
  };
});
const temporary = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  api.parse.mockReset();
  api.useSdk = false;
});

function fixture(platform: "ios" | "android" = "ios") {
  const rootDir = temporary.make("mobile-notes-");
  const write = (file: string, text: string) => writeFile(rootDir, file, text);
  const ref = (name: string, sha: string) => git(rootDir, "update-ref", name, sha);
  initGit(rootDir, { name: "Notes Fixture", email: "notes@example.invalid" });
  git(rootDir, "remote", "add", "origin", rootDir);
  const file =
    platform === "ios" ? "apps/ios/Sources/Chat.swift" : "apps/android/app/src/play/java/Chat.kt";
  write(file, 'let label = "Send"\n');
  if (platform === "android") {
    write("apps/android/wear/src/main/java/Watch.kt", 'val label = "Talk"\n');
    write(
      "apps/android/app/src/play/java/ai/openclaw/app/SensitiveFeatureConfig.kt",
      "object SensitiveFeatureConfig {\n  const val smsEnabled = false\n  const val accessibilityControlEnabled = false\n}\n",
    );
  }
  const base = commitRepo(rootDir, "Published app");
  ref(
    `refs/openclaw/mobile-releases/${platform}/2026.7.3-${platform === "ios" ? "1" : "2026070301"}`,
    base,
  );
  write(file, 'let label = "Send message"\n');
  write("src/gateway/new-feature.ts", "export const unrelated = true;\n");
  write("apps/ios/Tests/Fixture.swift", "let unsupported = true\n");
  const sourceSha = commitRepo(
    rootDir,
    "Clarify send button; commit prose is supporting evidence only",
  );
  const baselines = (platform === "ios" ? ["ios"] : ["phone", "wear"]).map((audience) => ({
    audience,
    version: "2026.7.3",
    build: audience === "ios" ? "1" : audience === "phone" ? "2026070301" : "2026070351",
  }));
  const plan = {
    ...(platform === "ios"
      ? { appStoreVersion: "2026.7.40", buildNumber: 2 }
      : { version: "2026.7.4", versionCode: 2026070401, wearVersionCode: 2026070451 }),
    sourceSha,
    releaseNotesBaselines: baselines,
  };
  const planPath = path.join(rootDir, "plan.json");
  fs.writeFileSync(planPath, JSON.stringify(plan));
  const outputPath = path.join(rootDir, "notes.json");
  vi.stubEnv("OPENAI_API_KEY", "synthetic-key");
  return { rootDir, platform, planPath, outputPath, sourceSha, plan, base, file, write, ref };
}

const claim = { text: "Clearer labels when sending messages.", evidenceIds: ["e1"] };
const noisyTranslation = { state: "translated", value: "LOCALIZATION_ONLY_NOISE".repeat(24) };
const renderIdentity = { version: "2026.7.40", build: "2", audience: "ios" as const };
const completed = (output_parsed: unknown) => ({ status: "completed", output_parsed, output: [] });
const approvedReview = completed({ approved: true, problems: [] });
const requestInput = (index: number) => JSON.parse(api.parse.mock.calls[index]![0].input);
const savePlan = (f: ReturnType<typeof fixture>, overrides: object = {}) =>
  fs.writeFileSync(f.planPath, JSON.stringify({ ...f.plan, ...overrides }));
const saveNotes = (f: ReturnType<typeof fixture>, notes: unknown) =>
  fs.writeFileSync(f.outputPath, JSON.stringify(notes));
const readNotes = (f: ReturnType<typeof fixture>) => fs.readFileSync(f.outputPath, "utf8");
const labelEvidence = (file: string, fields: object = {}) =>
  expect.objectContaining({
    file,
    patch: expect.stringContaining('+let label = "Send message"'),
    ...fields,
  });
function commit(f: ReturnType<typeof fixture>, message: string, ...files: string[]) {
  f.sourceSha = commitRepo(f.rootDir, message, ...files);
  f.plan.sourceSha = f.sourceSha;
}
const renderOptions = (f: ReturnType<typeof fixture>) => ({
  ...f,
  ...renderIdentity,
  artifactPath: f.outputPath,
});
type Inventory = { files: Array<{ id: string; file: string; summary?: unknown }> };
function selection(inventory: Inventory, file: string, focus = "label") {
  const entry = inventory.files.find((candidate) => candidate.file === file);
  if (!entry) {
    throw new Error(`Missing fixture selection: ${file}`);
  }
  return { id: entry.id, focus: [focus] };
}
function select(file: string, focus = "label") {
  api.parse.mockImplementationOnce((request: { input: string }) => {
    return completed({ files: [selection(JSON.parse(request.input), file, focus)] });
  });
}

function accept(file: string, changes = [claim], focus = "label") {
  select(file, focus);
  api.parse.mockResolvedValueOnce(completed({ changes })).mockResolvedValueOnce(approvedReview);
}

describe("generated mobile store notes", () => {
  it.each(["ios", "android"] as const)(
    "retries a token-limited %s review without accepting partial notes",
    async (platform) => {
      const f = fixture(platform);
      api.useSdk = true;
      const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {});
      const reviewLimits: number[] = [];
      const stages: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          if (typeof init?.body !== "string") {
            throw new Error("Expected a serialized Responses request.");
          }
          const request = JSON.parse(init.body);
          const stage = request.text.format.name;
          const isWear = request.instructions.includes("Target audience: wear.");
          stages.push(`${isWear ? "wear" : platform === "ios" ? "ios" : "phone"}:${stage}`);
          let output: unknown;
          if (stage === "release_notes_selection") {
            output = { files: [selection(JSON.parse(request.input), f.file)] };
          } else if (stage === "release_notes") {
            output = { changes: isWear ? [] : [claim] };
          } else if (stage === "release_notes_review") {
            if (!isWear) {
              reviewLimits.push(request.max_output_tokens);
              if (reviewLimits.length === 1) {
                return Response.json({
                  status: "incomplete",
                  incomplete_details: { reason: "max_output_tokens" },
                  usage: {
                    input_tokens: 1200,
                    output_tokens: 4000,
                    output_tokens_details: { reasoning_tokens: 3900 },
                  },
                  output: [
                    {
                      type: "message",
                      role: "assistant",
                      content: [
                        {
                          type: "output_text",
                          text: '{"private":"DO_NOT_LOG","approved":',
                          annotations: [],
                        },
                      ],
                    },
                  ],
                });
              }
            }
            output = { approved: true, problems: [] };
          } else {
            throw new Error(`Unexpected notes stage: ${stage}`);
          }
          return Response.json({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: JSON.stringify(output), annotations: [] }],
              },
            ],
          });
        }),
      );

      const saved = await generateMobileReleaseNotes(f);
      expect(saved.entries.map(({ audience, text }) => [audience, text])).toEqual([
        [platform === "ios" ? "ios" : "phone", `- ${claim.text}`],
        ...(platform === "android" ? [["wear", "Bug fixes and improvements."]] : []),
      ]);
      expect(JSON.parse(readNotes(f))).toEqual(saved);
      expect(reviewLimits).toEqual([4000, 16000]);
      expect(stages.slice(0, 4)).toEqual(
        [
          "release_notes_selection",
          "release_notes",
          "release_notes_review",
          "release_notes_review",
        ].map((stage) => `${platform === "ios" ? "ios" : "phone"}:${stage}`),
      );
      expect(stages.slice(4)).toEqual(
        platform === "android"
          ? ["wear:release_notes_selection", "wear:release_notes", "wear:release_notes_review"]
          : [],
      );
      const logged = diagnostics.mock.calls.flat().join("\n");
      expect(logged).toContain('"incompleteReason":"max_output_tokens"');
      expect(logged).toContain('"inputTokens":1200');
      expect(logged).toContain('"outputTokens":4000');
      expect(logged).toContain('"reasoningTokens":3900');
      expect(logged).not.toContain("DO_NOT_LOG");
    },
  );

  it.each(["exhausted", "filtered", "refused", "deadline"] as const)(
    "stops an %s review without saving or leaking partial notes",
    async (failure) => {
      const f = fixture();
      api.useSdk = true;
      const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {});
      const limits: number[] = [];
      const started = Date.now();
      let now = started;
      if (failure === "deadline") {
        vi.spyOn(Date, "now").mockImplementation(() => now);
      }
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
          if (typeof init?.body !== "string") {
            throw new Error("Expected a serialized Responses request.");
          }
          const request = JSON.parse(init.body);
          const stage = request.text.format.name;
          if (stage === "release_notes_review") {
            limits.push(request.max_output_tokens);
            if (failure === "deadline") {
              now = started + 300_001;
            }
            return Response.json({
              status: failure === "refused" ? "completed" : "incomplete",
              incomplete_details:
                failure === "refused"
                  ? null
                  : { reason: failure === "filtered" ? "content_filter" : "max_output_tokens" },
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [
                    failure === "refused"
                      ? { type: "refusal", refusal: "DO_NOT_LOG" }
                      : { type: "output_text", text: '{"private":"DO_NOT_LOG",', annotations: [] },
                  ],
                },
              ],
            });
          }
          const output =
            stage === "release_notes_selection"
              ? { files: [selection(JSON.parse(request.input), f.file)] }
              : { changes: [claim] };
          return Response.json({
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: JSON.stringify(output), annotations: [] }],
              },
            ],
          });
        }),
      );

      await expect(generateMobileReleaseNotes(f)).rejects.toThrow(
        failure === "deadline" ? /budget/u : /did not complete/u,
      );
      expect(limits).toEqual(failure === "exhausted" ? [4000, 16000] : [4000]);
      expect(fs.existsSync(f.outputPath)).toBe(false);
      const logged = diagnostics.mock.calls.flat().join("\n");
      expect(logged).not.toContain("DO_NOT_LOG");
      if (failure === "refused") {
        expect(logged).toContain('"refused":true');
      }
    },
  );

  it.each(["timeout", "server", "permanent", "exhausted", "deadline"] as const)(
    "handles %s transport failures without bypassing review or its generation deadline",
    async (failure) => {
      const f = fixture("android");
      api.useSdk = true;
      const stages: string[] = [];
      let reviewAttempts = 0;
      const started = Date.now();
      let now = started;
      if (failure === "deadline") {
        vi.spyOn(Date, "now").mockImplementation(() => now);
      }
      const transport = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body !== "string") {
          throw new Error("Expected a serialized Responses request.");
        }
        const request: { instructions: string; input: string; text: { format: { name: string } } } =
          JSON.parse(init.body);
        const stage = request.text.format.name;
        const isWear = request.instructions.includes("Target audience: wear.");
        stages.push(`${isWear ? "wear" : "phone"}:${stage}`);
        let output: unknown;
        if (stage === "release_notes_selection") {
          output = { files: [selection(JSON.parse(request.input), f.file)] };
        } else if (stage === "release_notes") {
          output = { changes: isWear ? [] : [claim] };
          if (failure === "deadline") {
            now = started + 299_990;
          }
        } else if (stage === "release_notes_review") {
          if (!isWear) {
            reviewAttempts++;
          }
          expect(fs.existsSync(f.outputPath)).toBe(false);
          if (
            !isWear &&
            (failure === "permanent" || failure === "exhausted" || reviewAttempts === 1)
          ) {
            if (failure === "timeout" || failure === "deadline") {
              throw new DOMException("The operation was aborted.", "AbortError");
            }
            return Response.json(
              { error: { message: "Synthetic provider failure", type: "api_error" } },
              { status: failure === "permanent" ? 401 : 503, headers: { "retry-after-ms": "1" } },
            );
          }
          output = { approved: true, problems: [] };
        } else {
          throw new Error(`Unexpected notes stage: ${stage}`);
        }
        return Response.json({
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: JSON.stringify(output), annotations: [] }],
            },
          ],
        });
      });
      vi.stubGlobal("fetch", transport);
      if (failure === "timeout" || failure === "server") {
        const saved = await generateMobileReleaseNotes(f);
        expect(saved.entries.map(({ audience, text }) => [audience, text])).toEqual([
          ["phone", `- ${claim.text}`],
          ["wear", "Bug fixes and improvements."],
        ]);
        expect(JSON.parse(readNotes(f))).toEqual(saved);
        expect(reviewAttempts).toBe(2);
      } else {
        await expect(generateMobileReleaseNotes(f)).rejects.toThrow(
          failure === "deadline" ? /aborted|budget/iu : /Synthetic provider failure/u,
        );
        expect(fs.existsSync(f.outputPath)).toBe(false);
        expect(reviewAttempts).toBe(failure === "exhausted" ? 2 : 1);
      }
      expect(stages.slice(0, 3)).toEqual([
        "phone:release_notes_selection",
        "phone:release_notes",
        "phone:release_notes_review",
      ]);
      expect(stages.slice(3)).toEqual([
        ...(reviewAttempts === 2 ? ["phone:release_notes_review"] : []),
        ...(failure === "timeout" || failure === "server"
          ? ["wear:release_notes_selection", "wear:release_notes", "wear:release_notes_review"]
          : []),
      ]);
    },
  );

  it("selects bounded app evidence and freezes notes for replay with source, identity, baseline, and text validation", async () => {
    const f = fixture();
    const watchFile = "apps/shared/OpenClawWatchRTC/src/lib.rs";
    f.write(watchFile, "pub fn reconnect_enabled() -> bool { true }\n");
    commit(f, "Enable watch reconnect", watchFile);
    const generatedFile = "apps/shared/OpenClawKit/Sources/OpenClawProtocol/GatewayModels.swift";
    const uiTestFile = "apps/ios/UITests/ReleaseTests.swift";
    const localizationFile = "apps/ios/Resources/Localizable.xcstrings";
    f.write(
      generatedFile,
      "// Generated file. Do not edit.\n" + "struct GeneratedModel {}\n".repeat(6000),
    );
    f.write(uiTestFile, "func testUnsupportedFeature() {}\n".repeat(6000));
    const strings = Object.fromEntries(
      Array.from({ length: 500 }, (_, index) => [
        `message-${index}`,
        { localizations: { es: { stringUnit: noisyTranslation } } },
      ]),
    );
    f.write(localizationFile, JSON.stringify({ sourceLanguage: "en", version: "1.0", strings }));
    commit(f, "Refresh non-feature changes", generatedFile, uiTestFile, localizationFile);
    savePlan(f);
    api.parse.mockImplementationOnce((request: { input: string }) => {
      expect(request.input.length).toBeLessThan(60_000);
      const inventory: Inventory = JSON.parse(request.input);
      for (const file of [generatedFile, uiTestFile]) {
        expect(inventory.files).not.toContainEqual(expect.objectContaining({ file }));
      }
      const localization = inventory.files.find((entry) => entry.file === localizationFile);
      expect(localization?.summary).toBeDefined();
      expect(JSON.stringify(localization)).toContain("es");
      expect(request.input).not.toContain("LOCALIZATION_ONLY_NOISE");
      return completed({
        files: [selection(inventory, f.file), selection(inventory, watchFile, "reconnect_enabled")],
      });
    });
    api.parse
      .mockResolvedValueOnce(completed({ changes: [claim] }))
      .mockResolvedValueOnce(approvedReview);

    const saved = await generateMobileReleaseNotes(f);
    expect(git(f.rootDir, "rev-parse", "--is-shallow-repository")).toBe("false");
    for (const index of [1, 2]) {
      const request = api.parse.mock.calls[index]![0];
      expect(request.input.length).toBeLessThan(60_000);
      expect(JSON.parse(request.input).evidence).toContainEqual(labelEvidence(f.file));
      expect(request.input).not.toMatch(
        /LOCALIZATION_ONLY_NOISE|testUnsupportedFeature|struct GeneratedModel/,
      );
    }
    const evidence = requestInput(1).evidence.filter(
      (entry: { kind?: string }) => entry.kind !== "context",
    );
    expect(evidence).toMatchObject([labelEvidence(f.file), { file: watchFile }]);
    expect(saved).toMatchObject({
      entries: [{ text: `- ${claim.text}`, baseline: { sourceSha: f.base } }],
      promptVersion: 3,
    });
    const historical = { ...saved, promptVersion: 2 };
    saveNotes(f, historical);
    const historicalBytes = readNotes(f);
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(await generateMobileReleaseNotes(f)).toEqual(historical);
    expect(readNotes(f)).toBe(historicalBytes);
    expect(api.parse).toHaveBeenCalledTimes(3);
    const render = renderOptions(f);
    expect(renderMobileReleaseNotes(render)).toBe(saved.entries[0]?.text);
    expect(() => renderMobileReleaseNotes({ ...render, build: "3" })).toThrow("build must match");
    git(f.rootDir, "checkout", "--detach", f.base);
    expect(() => renderMobileReleaseNotes(render)).toThrow("sourceSha must match");
    git(f.rootDir, "checkout", "main");
    const changed = structuredClone(saved);
    changed.entries[0]!.text = "Invented feature";
    saveNotes(f, changed);
    expect(() => renderMobileReleaseNotes(render)).toThrow("content digest");
    saveNotes(f, saved);
    f.plan.releaseNotesBaselines[0]!.build = "2";
    savePlan(f);
    await expect(generateMobileReleaseNotes(f)).rejects.toThrow("different production baseline");
  });

  it("keeps v2 phone and legacy Wear notes separate from shallow source", async () => {
    const f = fixture("android");
    const sourceRef = "refs/openclaw/mobile-releases/android/v2/2026.7.3/0/1/2026070449-2026070450";
    const wearBase = f.sourceSha;
    f.ref("refs/openclaw/mobile-releases/android/2026.7.3-2026070302", wearBase);
    f.plan.releaseNotesBaselines[1]!.build = "2026070352";
    const wearFile = "apps/android/wear/src/main/java/Watch.kt";
    f.write(wearFile, 'val label = "Start talking"\n');
    commit(f, "Clarify watch voice action", wearFile);
    f.ref(sourceRef, f.base);
    Object.assign(f.plan.releaseNotesBaselines[0]!, {
      version: "2026.7.30",
      build: "2026070449",
      sourceRef,
    });
    savePlan(f);
    const rootDir = temporary.make("mobile-notes-shallow-");
    git(f.rootDir, "config", "uploadpack.allowFilter", "true");
    git(f.rootDir, "clone", "--depth=1", pathToFileURL(f.rootDir).href, rootDir);
    const options = { ...f, rootDir };
    accept(f.file);
    accept(wearFile, [{ text: "Clearer watch voice controls.", evidenceIds: ["e1"] }]);
    const saved = await generateMobileReleaseNotes(options);
    expect(git(rootDir, "rev-parse", "HEAD")).toBe(f.sourceSha);
    expect(requestInput(3).files).toContainEqual(expect.objectContaining({ file: wearFile }));
    expect(requestInput(3).files).not.toContainEqual(expect.objectContaining({ file: f.file }));
    for (const index of [2, 5]) {
      expect(requestInput(index).evidence).toContainEqual(
        expect.objectContaining({
          file: "apps/android/app/src/play/java/ai/openclaw/app/SensitiveFeatureConfig.kt",
          kind: "context",
          patch: expect.stringContaining("smsEnabled = false"),
        }),
      );
    }
    const rows = saved.entries.map(({ audience, baseline: { build, sourceSha }, text }) => [
      audience,
      build,
      sourceSha,
      text,
    ]);
    expect(rows).toEqual([
      ["phone", "2026070449", f.base, `- ${claim.text}`],
      ["wear", "2026070352", wearBase, "- Clearer watch voice controls."],
    ]);
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(await generateMobileReleaseNotes(options)).toEqual(saved);
    fs.rmSync(f.outputPath);
    vi.stubEnv("OPENAI_API_KEY", "synthetic-key");
    f.plan.releaseNotesBaselines[0]!.build = "2026070450";
    savePlan(f);
    await expect(generateMobileReleaseNotes(options)).rejects.toThrow(
      "does not match its recorded store identity",
    );
  });

  it("does not invent notes for a fully reverted app change", async () => {
    const f = fixture();
    f.write(f.file, 'let label = "Send"\n');
    commit(f, "Revert candidate UI change", f.file);
    savePlan(f);
    const saved = await generateMobileReleaseNotes(f);
    expect(saved.entries[0]?.text).toBe("Bug fixes and improvements.");
    expect(api.parse).not.toHaveBeenCalled();
  });

  it.each([
    ["empty shortlist", [], /too small/iu],
    ["unknown shortlist", [{ id: "f9999", focus: ["label"] }], /selection|selected|unknown/iu],
    ["incomplete response", undefined, /did not complete/u],
    ["expired budget", [{ id: "f1", focus: ["label"] }], /budget|deadline|timed out/iu],
    ["missing source mapping", undefined, /Missing source mapping/u],
  ] as const)("rejects %s without saving partial notes", async (name, files, error) => {
    const f = fixture();
    if (name === "missing source mapping") {
      git(f.rootDir, "update-ref", "-d", "refs/openclaw/mobile-releases/ios/2026.7.3-1");
    } else if (name === "expired budget") {
      const started = Date.now();
      let now = started;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      api.parse.mockImplementationOnce(() => {
        now = started + 300_001;
        return completed({ files });
      });
    } else {
      api.parse.mockResolvedValueOnce(
        files
          ? completed({ files })
          : { status: "incomplete", output_parsed: { changes: [] }, output: [] },
      );
    }
    await expect(generateMobileReleaseNotes(f)).rejects.toThrow(error);
    expect(api.parse).toHaveBeenCalledTimes(name === "missing source mapping" ? 0 : 1);
    expect(fs.existsSync(f.outputPath)).toBe(false);
  });

  it("supplies current capabilities when there is no public release baseline", async () => {
    const f = fixture();
    savePlan(f, { releaseNotesBaselines: [{ audience: "ios", version: null, build: null }] });
    git(f.rootDir, "remote", "remove", "origin");
    accept(f.file, [{ text: "Send messages in chat.", evidenceIds: ["e1"] }]);
    const saved = await generateMobileReleaseNotes(f);
    expect(requestInput(1).evidence[0].patch).toBe('let label = "Send message"\n');
    expect(saved.entries[0]).toMatchObject({
      baseline: { sourceSha: null },
      text: "- Send messages in chat.",
    });
  });

  it("keeps exact Android resource moves as path-sensitive release evidence", async () => {
    const f = fixture("android");
    const original = "apps/android/app/src/main/res/values/strings.xml";
    const moved = "apps/android/app/src/main/res/values-en/strings.xml";
    f.write(original, '<resources><string name="send">Send message</string></resources>\n');
    commit(f, "Published resource", original);
    f.ref("refs/openclaw/mobile-releases/android/2026.7.3-2026070301", "HEAD");
    fs.mkdirSync(path.dirname(path.join(f.rootDir, moved)), { recursive: true });
    fs.renameSync(path.join(f.rootDir, original), path.join(f.rootDir, moved));
    commit(f, "Restrict resource to English", "-A");
    savePlan(f);
    accept(moved, [{ text: "Updated English labels.", evidenceIds: ["e1"] }], "send");
    accept(moved, [], "send");
    const saved = await generateMobileReleaseNotes(f);
    for (const text of ["similarity index 100%", `rename from ${original}`, `rename to ${moved}`]) {
      expect(requestInput(1).evidence[0].patch).toContain(text);
    }
    expect(saved.entries[0]?.text).toBe("- Updated English labels.");
  });

  it.each([true, false])(
    "publishes corrected highlights only after factual review (approved=%s)",
    async (approved) => {
      const f = fixture();
      const changes = approved ? [] : [claim];
      const correction = approved
        ? "e1: The changed send label is missing from the empty draft."
        : "Unsupported behavior claim.";
      select(f.file);
      api.parse
        .mockResolvedValueOnce(completed({ changes }))
        .mockImplementationOnce((request: { input: string }) => {
          const review = JSON.parse(request.input);
          expect(review.draft.changes).toEqual(changes);
          expect(review.evidence).toContainEqual(labelEvidence(f.file, { id: "e1" }));
          return completed({ approved: false, problems: [correction] });
        })
        .mockImplementationOnce((request: { input: string }) => {
          expect(JSON.parse(request.input).corrections).toEqual([correction]);
          return completed({ changes: [claim] });
        })
        .mockResolvedValueOnce(completed({ approved, problems: approved ? [] : [correction] }));

      if (approved) {
        const saved = await generateMobileReleaseNotes(f);
        expect(saved.entries[0]?.claims).toEqual([claim]);
        expect(renderMobileReleaseNotes(renderOptions(f))).toBe(`- ${claim.text}`);
      } else {
        await expect(generateMobileReleaseNotes(f)).rejects.toThrow(
          "Could not validate ios release notes",
        );
        expect(fs.existsSync(f.outputPath)).toBe(false);
      }
      expect(api.parse).toHaveBeenCalledTimes(5);
    },
  );
});
