import { createHash } from "node:crypto";
import { symlink, link, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import JSZip from "jszip";
import * as tar from "tar/raw";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { planTemplateAddForGateway } from "./gateway-add-plan.js";
import { withResolvedTemplateAddSource } from "./gateway-add-source.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("snapshots and retains only canonical local project content without claiming registry trust", async () => {
  const project = dirs.make("local-project-");
  const stateDir = dirs.make("local-state-");
  await writeFile(
    join(project, "package.json"),
    JSON.stringify({
      name: "@fixture/local-template",
      version: "1.0.0",
      openclaw: { template: "CLAW.md" },
    }),
  );
  const manifest =
    "---\nschemaVersion: 1\nagent: { id: local-template }\n---\nLocal instructions.\n";
  await writeFile(join(project, "CLAW.md"), manifest);
  await writeFile(join(project, "private.txt"), "not selected");
  const result = await withResolvedTemplateAddSource({
    coordinate: { kind: "local", path: project },
    mode: "apply",
    stateDir,
    run: async (source, trust, persist) => {
      expect(trust).toMatchObject({
        riskAcknowledgementRequired: false,
        trustWarning: expect.stringContaining("not published to or scanned"),
      });
      expect(trust).not.toHaveProperty("trustRecord");
      await writeFile(join(project, "CLAW.md"), manifest + "Changed after build.");
      const retained = await persist();
      expect(retained.source.integrity).toBe(source.source.integrity);
      expect(await readFile(join(retained.source.packageRoot, "CLAW.md"), "utf8")).toBe(manifest);
      await expect(
        readFile(join(retained.source.packageRoot, "private.txt")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      return retained.source.integrity;
    },
  });
  expect(result.value).toMatch(/^sha256:[a-f0-9]{64}$/);
});

it("rejects relative Gateway-host paths before source access", async () => {
  await expect(
    withResolvedTemplateAddSource({
      coordinate: { kind: "local", path: "relative" },
      mode: "preview",
      run: async () => undefined,
    }),
  ).rejects.toThrow("absolute paths");
});

async function uploadFixture() {
  const root = dirs.make("upload-project-");
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "@fixture/upload-template",
      version: "1.0.0",
      openclaw: { template: "CLAW.md" },
    }),
  );
  await writeFile(
    join(root, "CLAW.md"),
    "---\nschemaVersion: 1\nagent: { id: upload-template }\n---\nUploaded instructions.\n",
  );
  const archive = join(dirs.make("upload-archive-"), "template.tgz");
  return { root, archive };
}

it("discloses local review text from the exact archive while keeping unselected host files private", async () => {
  const { root, archive } = await uploadFixture();
  await writeFile(join(root, "private.txt"), "not selected");
  tar.createSync({ cwd: root, file: archive, gzip: true, prefix: "package" }, [
    "package.json",
    "CLAW.md",
  ]);
  const bytes = await readFile(archive);
  const plan = await planTemplateAddForGateway({
    source: { kind: "upload", archiveBase64: bytes.toString("base64") },
    config: { agents: { defaults: { workspace: dirs.make("review-workspace-") } } },
    sourceMcpServers: {},
  });
  expect(plan.reviewFiles).toEqual([
    { path: "CLAW.md#body", content: "Uploaded instructions.\n", workspacePaths: ["SOUL.md"] },
  ]);
  expect(plan.manifestDisclosure?.source.integrity).toBe(
    "sha256:" + createHash("sha256").update(bytes).digest("hex"),
  );
  expect(JSON.stringify(plan.reviewFiles)).not.toContain("not selected");
});

it("keeps exact uploaded bytes and identity through preview and retained apply", async () => {
  const { root, archive } = await uploadFixture();
  const stateDir = dirs.make("upload-state-");
  tar.createSync({ cwd: root, file: archive, gzip: false, prefix: "package" }, [
    "package.json",
    "CLAW.md",
  ]);
  await writeFile(archive, gzipSync(await readFile(archive)));
  const bytes = await readFile(archive);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const coordinate = { kind: "upload" as const, archiveBase64: bytes.toString("base64") };
  for (const mode of ["preview", "apply"] as const) {
    const onStage = vi.fn();
    await withResolvedTemplateAddSource({
      coordinate,
      onStage,
      mode,
      stateDir,
      run: async (source, trust, persist) => {
        expect(onStage.mock.calls).toEqual([
          ["upload_decode_and_staging"],
          ["upload_extraction"],
          ["upload_validation"],
        ]);
        expect(source.source.integrity).toBe(`sha256:${digest}`);
        expect(source.source.byteLength).toBe(bytes.length);
        expect(trust.trustWarning).toContain("not published to or scanned");
        if (mode === "preview") {
          await expect(persist()).rejects.toThrow("preview cannot persist");
        } else {
          const retained = await persist();
          expect(await readFile(join(retained.source.packageRoot, "CLAW.md"), "utf8")).toContain(
            "Uploaded instructions",
          );
          expect(await readFile(join(stateDir, "templates", "sources", `${digest}.tgz`))).toEqual(
            bytes,
          );
        }
      },
    });
  }
});

it.each(["!!!!", "YWJj", "", "A".repeat(1398108), Buffer.alloc(1048577).toString("base64")])(
  "rejects malformed or oversized uploads with a safe actionable error (%#)",
  async (archiveBase64) => {
    const onStage = vi.fn();
    await expect(
      withResolvedTemplateAddSource({
        onStage,
        coordinate: { kind: "upload", archiveBase64 },
        mode: "preview",
        run: async () => undefined,
      }),
    ).rejects.toMatchObject({
      name: "ClawHubSourceError",
      code: "template_upload_invalid",
      message: expect.stringContaining("valid .tgz Template project"),
    });
    expect(onStage.mock.calls.at(-1)?.[0]).toBe(
      archiveBase64 === "YWJj" ? "upload_extraction" : "upload_decode_and_staging",
    );
  },
);

it.each(["symlink", "hardlink", "traversal", "expanded-size", "invalid-project"])(
  "rejects unsafe uploaded archives: %s",
  async (kind) => {
    const { root, archive } = await uploadFixture();
    const files = ["package.json", "CLAW.md"];
    if (kind === "symlink") {
      await symlink("CLAW.md", join(root, "link"));
      files.push("link");
    }
    if (kind === "hardlink") {
      await link(join(root, "CLAW.md"), join(root, "link"));
      files.push("link");
    }
    if (kind === "expanded-size") {
      await writeFile(join(root, "huge"), Buffer.alloc(1048577));
      files.push("huge");
    }
    if (kind === "invalid-project") {
      await writeFile(join(root, "package.json"), "{}");
    }
    tar.createSync(
      {
        cwd: root,
        file: archive,
        gzip: false,
        prefix: kind === "traversal" ? "../escape" : "package",
      },
      files,
    );
    await writeFile(archive, gzipSync(await readFile(archive)));
    const onStage = vi.fn();
    await expect(
      withResolvedTemplateAddSource({
        onStage,
        coordinate: { kind: "upload", archiveBase64: (await readFile(archive)).toString("base64") },
        mode: "preview",
        run: async () => {
          throw new Error("unsafe archive reached lifecycle");
        },
      }),
    ).rejects.toMatchObject({ name: "ClawHubSourceError", code: "template_upload_invalid" });
    expect(onStage.mock.calls.at(-1)?.[0]).toBe(
      kind === "invalid-project" ? "upload_validation" : "upload_extraction",
    );
  },
);

it("reviews and retains a pinned GitHub archive through the validated Template source owner", async () => {
  const { root } = await uploadFixture();
  const zip = new JSZip();
  for (const file of ["package.json", "CLAW.md"]) {
    zip.file(`template-commit/${file}`, await readFile(join(root, file)));
  }
  const bytes = await zip.generateAsync({ type: "nodebuffer" });
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(Uint8Array.from(bytes)));
  try {
    const coordinate = {
      kind: "git" as const,
      repository: "https://github.com/fixture/template.git",
      commit: "a".repeat(40),
    };
    const stateDir = dirs.make("git-template-state-");
    for (const mode of ["preview", "apply"] as const) {
      await withResolvedTemplateAddSource({
        coordinate,
        mode,
        stateDir,
        run: async (source, trust, persist) => {
          expect(source.source.integrity).toBe(
            "sha256:" + createHash("sha256").update(bytes).digest("hex"),
          );
          expect(source.templateMarkdownBody?.toString()).toContain("Uploaded instructions.");
          expect(trust.trustWarning).toContain(
            "GitHub Template https://github.com/fixture/template.git@" + "a".repeat(40),
          );
          expect(trust.trustWarning).toContain("not published to or scanned by ClawHub");
          if (mode === "apply") {
            const retained = await persist();
            expect(await readFile(join(retained.source.packageRoot, "CLAW.md"), "utf8")).toContain(
              "Uploaded instructions.",
            );
          }
        },
      });
    }
    expect(fetch.mock.calls[0]?.[0]).toBe(
      "https://codeload.github.com/fixture/template/zip/" + "a".repeat(40),
    );
  } finally {
    fetch.mockRestore();
  }
});

it.each([
  { repository: "https://github.com/fixture/template", commit: "main" },
  { repository: "https://user:secret@github.com/fixture/template", commit: "a".repeat(40) },
  { repository: "https://127.0.0.1/fixture/template", commit: "a".repeat(40) },
  { repository: "file:///tmp/template", commit: "a".repeat(40) },
  { repository: "https://github.com/fixture/template?redirect=elsewhere", commit: "a".repeat(40) },
])("rejects unsupported Git sources before acquisition (%#)", async (source) => {
  await expect(
    withResolvedTemplateAddSource({
      coordinate: { kind: "git", ...source },
      mode: "preview",
      run: async () => undefined,
    }),
  ).rejects.toMatchObject({ code: "template_git_invalid" });
});
