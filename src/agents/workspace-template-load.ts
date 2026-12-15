import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { hasNodeErrorCode } from "@openclaw/fs-safe/path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { extractFrontmatterBlock } from "../../packages/markdown-core/src/frontmatter.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runWithMainThreadTask } from "../infra/main-thread-stall.js";
import { normalizeSlotValue } from "../plugins/slots.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import {
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_IDENTITY_FILENAME,
  DEFAULT_SOUL_FILENAME,
  DEFAULT_USER_FILENAME,
} from "./workspace-bootstrap-policy.js";
import { retryWorkspaceRead } from "./workspace-file-read.js";
import { resolveWorkspaceTemplateSearchDirs } from "./workspace-templates.js";

const workspaceTemplateCache = new Map<string, Promise<string>>();
class MissingWorkspaceTemplateError extends Error {}

const RETIRED_GENERATED_TEMPLATE_SHA256: Readonly<Record<string, readonly string[]>> = {
  [DEFAULT_AGENTS_FILENAME]: [
    "1e17784e422c0e47e44c5214d0b37092f7b378bb2d3746976032be3075203c88",
    "490fc2b32865dd310a3af1225a409ac5c942d89ba456167feb0fd95e2807aaff",
    "58ad1695f7b327adeb3a0f4e7b1ee3d5d3eb1aa6e3b89e5006ca94876f30da43",
  ],
  [DEFAULT_BOOTSTRAP_FILENAME]: [
    "bd4a143499ab626d4c8b664086c3fcdfe32e8d1df77d2dea757059015fd558c0",
    "204b441f369bb8ae932deefc13835f639a1eae2eb5e6a4facebfe784893b09de",
    "fefee87a497fe4af9d8b6123ed4ac62c0eceb1a51786e7ef7d4095df6ea1ddde",
    "5743df065658a002025a52190f114c57b0883b71c84a55670b9b3fbdaaed3c1b",
    "ff595d938404965476c98ac591c78a05db950aeccaec17b1d77e9185c8b2c705",
    "0d417b8945f73c65701362ee75beecdfd92c717caf09909e91691044624dbd43",
    "c6eb0f06a061f3797a56d8e3810f9c47549da5b2c1c5123774a6bb229446624b",
    "0bcb8c9187e32c87bc31dc3e2fa83c4569bfd13267c0bf9766a635dac3df33a3",
  ],
  [DEFAULT_SOUL_FILENAME]: [
    "4f9042f259b076e429d0f01ce39340030f47ea5b7f5befe306296c36baf1f60f",
    "f1ca0312afae15dee389671c566cb25c11290ccc344f4a97d306f7d9af85a438",
  ],
  [DEFAULT_IDENTITY_FILENAME]: [
    "59b223766c8dd978162044e333a684c72e22af753d1ba3dc3bff4b2d915c54e2",
    "d1b9cea71ba4214fdd266b2b2a28adcada0489b2845858aaaae23eb4aaf4c981",
  ],
  [DEFAULT_USER_FILENAME]: ["258f2d17167a3d4574d7c540e89ff598a705504fc16b3b081ece1bcc508438a5"],
};

export function hashWorkspaceBootstrapEvidence(filePath: string): Promise<string> {
  return runWithMainThreadTask("workspace:bootstrap:read-evidence", async () => {
    await using file = await fs.open(filePath, "r");
    const stat = await file.stat();
    const size = stat.isFile() ? stat.size : 0;
    const buffer = Buffer.allocUnsafeSlow(size ? Math.min(size, 256 * 1024) : 64 * 1024);
    const hash = createHash("sha256");
    const decoder = new StringDecoder("utf8");
    for (let remaining = size || Infinity; remaining > 0;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(remaining, buffer.length), null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(decoder.write(buffer.subarray(0, bytesRead)));
      remaining -= bytesRead;
    }
    return hash.update(decoder.end()).digest("hex");
  });
}

function hasFileMemoryInstructions(name: string): boolean {
  return name === DEFAULT_AGENTS_FILENAME || name === DEFAULT_USER_FILENAME;
}

export async function isGeneratedTemplateHash(fileName: string, hash: string): Promise<boolean> {
  try {
    if (hash === sha256Hex(await loadWorkspaceTemplate(fileName))) {
      return true;
    }
    if (
      hasFileMemoryInstructions(fileName) &&
      hash === sha256Hex(renderWorkspaceMemorySection(await readWorkspaceTemplate(fileName), false))
    ) {
      return true;
    }
  } catch (error) {
    if (!(error instanceof MissingWorkspaceTemplateError)) {
      throw error;
    }
  }
  return RETIRED_GENERATED_TEMPLATE_SHA256[fileName]?.includes(hash) === true;
}

export async function fileDiffersFromTemplate(
  dir: string,
  fileName: string,
  generatedHash?: string,
): Promise<boolean> {
  try {
    return await retryWorkspaceRead(async () => {
      const hash = await hashWorkspaceBootstrapEvidence(path.join(dir, fileName));
      return hash !== generatedHash && !(await isGeneratedTemplateHash(fileName, hash));
    });
  } catch (err) {
    if (hasNodeErrorCode(err, "ENOENT")) {
      return false;
    }
    throw err;
  }
}

function readWorkspaceTemplate(name: string): Promise<string> {
  return getOrCreatePromise(
    workspaceTemplateCache,
    name,
    async () => {
      const templateDirs = await resolveWorkspaceTemplateSearchDirs();
      const triedPaths: string[] = [];
      for (const templateDir of templateDirs) {
        const templatePath = path.join(templateDir, name);
        triedPaths.push(templatePath);
        try {
          const content = await fs.readFile(templatePath, "utf-8");
          return extractFrontmatterBlock(content)?.body.replace(/^\s+/, "") ?? content;
        } catch (error) {
          if (!hasNodeErrorCode(error, "ENOENT")) {
            throw error;
          }
        }
      }
      throw new MissingWorkspaceTemplateError(
        `Missing workspace template: ${name} (${triedPaths.join(", ")}). Check that workspace templates are packaged.`,
      );
    },
    { cacheRejections: false },
  );
}

function renderWorkspaceMemorySection(template: string, fileMemory: boolean): string {
  const body = template.replace(
    /<!-- workspace-file-memory -->(?:\r?\n){0,2}([\s\S]*?)<!-- \/workspace-file-memory -->(?:\r?\n){0,2}/u,
    fileMemory ? "$1" : "",
  );
  return fileMemory ? body : `<!-- Seeded for Knowledge -->\n\n${body}`;
}

export async function loadWorkspaceTemplate(
  name: string,
  config?: OpenClawConfig,
): Promise<string> {
  const template = await readWorkspaceTemplate(name);
  if (!hasFileMemoryInstructions(name)) {
    return template;
  }
  if (normalizeSlotValue(config?.plugins?.slots?.memory) !== "knowledge") {
    return renderWorkspaceMemorySection(template, true);
  }
  const { resolveEffectivePluginActivationState } = await import("../plugins/config-state.js");
  const knowledge = resolveEffectivePluginActivationState({
    id: "knowledge",
    origin: "bundled",
    rootConfig: config,
  });
  return renderWorkspaceMemorySection(template, !knowledge.enabled);
}
