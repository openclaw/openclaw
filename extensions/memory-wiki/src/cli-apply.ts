import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import type { Command } from "commander";
import { readRegularFile } from "openclaw/plugin-sdk/file-access-runtime";
import { normalizeStringEntries, uniqueStrings } from "openclaw/plugin-sdk/string-coerce-runtime";
import { sanitizeTerminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import type { OpenClawConfig } from "../api.js";
import { applyMemoryWikiMutation } from "./apply.js";
import type { ResolvedMemoryWikiConfig } from "./config.js";
import { renderWikiMutationSummary } from "./presentation.js";
import { syncMemoryWikiImportedSources } from "./source-sync.js";

type WikiApplyMetadataCommandOptions = {
  json?: boolean;
  sourceId?: string[];
  contradiction?: string[];
  question?: string[];
  confidence?: number;
  clearConfidence?: boolean;
  status?: string;
};

type WikiApplySynthesisCommandOptions = Omit<WikiApplyMetadataCommandOptions, "clearConfidence"> & {
  body?: string;
  bodyFile?: string;
};

type WikiApplyEntityCommandOptions = WikiApplySynthesisCommandOptions & {
  entityType?: string;
  canonicalId?: string;
  alias?: string[];
  bestUsedFor?: string[];
  notEnoughFor?: string[];
  privacyTier?: string;
  lastRefreshedAt?: string;
};

type WikiApplyCommandContext = {
  appConfig?: OpenClawConfig;
  config: ResolvedMemoryWikiConfig;
};

function writeOutput(output: string) {
  process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
}

function formatJsonOrText<T>(
  result: T,
  json: boolean | undefined,
  render: (result: T, text: (value: string) => string) => string,
): string {
  return json ? JSON.stringify(result, null, 2) : render(result, sanitizeTerminalText);
}

function normalizeCliStringList(values?: string[]): string[] | undefined {
  const uniqueValues = uniqueStrings(normalizeStringEntries(values ?? []));
  return uniqueValues.length > 0 ? uniqueValues : undefined;
}

function resolveCliMutationMetadata(opts: WikiApplyMetadataCommandOptions) {
  const sourceIds = normalizeCliStringList(opts.sourceId);
  const contradictions = normalizeCliStringList(opts.contradiction);
  const questions = normalizeCliStringList(opts.question);
  return {
    ...(sourceIds ? { sourceIds } : {}),
    ...(contradictions ? { contradictions } : {}),
    ...(questions ? { questions } : {}),
    ...(opts.status?.trim() ? { status: opts.status.trim() } : {}),
  };
}

function collectCliValues(value: string, acc: string[] = []) {
  acc.push(value);
  return acc;
}

function invalidCliArgument(message: string): Error & { code: string; exitCode: number } {
  return Object.assign(new Error(message), {
    name: "InvalidArgumentError",
    code: "commander.invalidArgument",
    exitCode: 1,
  });
}

function parseWikiConfidenceOption(value: string): number {
  const trimmed = value.trim();
  const confidence = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw invalidCliArgument("--confidence must be a number between 0 and 1.");
  }
  return confidence;
}

function addWikiApplyMutationOptions<T extends Command>(command: T): T {
  return command
    .option("--source-id <id>", "Source id", collectCliValues)
    .option("--contradiction <text>", "Contradiction note", collectCliValues)
    .option("--question <text>", "Open question", collectCliValues)
    .option("--confidence <n>", "Confidence score between 0 and 1", parseWikiConfidenceOption)
    .option("--status <status>", "Page status");
}

async function resolveWikiApplyBody(
  params: { body?: string; bodyFile?: string },
  operation = "synthesis",
): Promise<string> {
  if (params.body?.trim()) {
    return params.body;
  }
  if (params.bodyFile?.trim()) {
    // Keep symlinked body files working while the SDK refuses special files.
    const { buffer: bytes } = await readRegularFile({
      filePath: await fs.realpath(params.bodyFile),
    }).catch((error: unknown) => {
      // SDK admission errors are unclassified; structured I/O errors retain
      // their original identity and code for callers.
      if (!(error instanceof Error) || "code" in error) {
        throw error;
      }
      throw new Error(
        `wiki apply ${operation} --body-file could not be read: ${params.bodyFile}. ${error.message}. Supply a regular UTF-8 file (or use --body), then retry.`,
        { cause: error },
      );
    });
    // Reject before mutation: blank files would wipe managed text, and
    // replacement decoding would turn Latin-1 bytes into U+FFFD in the vault.
    if (!isUtf8(bytes)) {
      throw new Error(
        `wiki apply ${operation} --body-file must be valid UTF-8: ${params.bodyFile}. Save the file as UTF-8, then retry.`,
      );
    }
    const text = bytes.toString("utf8");
    if (!text.trim()) {
      throw new Error(
        `wiki apply ${operation} --body-file is empty: ${params.bodyFile}. Supply nonempty UTF-8 text (or use --body), then retry.`,
      );
    }
    return text;
  }
  throw new Error(`wiki apply ${operation} requires --body or --body-file.`);
}

async function resolveOptionalWikiApplyBody(params: {
  body?: string;
  bodyFile?: string;
}): Promise<string | undefined> {
  if (params.body?.trim()) {
    return params.body;
  }
  return params.bodyFile?.trim() ? await resolveWikiApplyBody(params, "entity") : undefined;
}

export function registerWikiApplyCommands(params: {
  wiki: Command;
  requireCommandContext: () => WikiApplyCommandContext;
}) {
  const apply = params.wiki.command("apply").description("Apply narrow wiki mutations");
  const command = (name: string, description: string) =>
    apply
      .command(name)
      .description(description)
      .option("--agent <id>", "Agent id (default: configured default agent)");

  addWikiApplyMutationOptions(
    command("synthesis", "Create or refresh a synthesis page with managed summary content")
      .argument("<title>", "Synthesis title")
      .option("--body <text>", "Summary body text")
      .option("--body-file <path>", "Read summary body text from a file"),
  )
    .option("--json", "Print JSON")
    .action(async (title: string, opts: WikiApplySynthesisCommandOptions) => {
      const { appConfig, config } = params.requireCommandContext();
      const metadata = resolveCliMutationMetadata(opts);
      const sourceIds = metadata.sourceIds;
      if (!sourceIds) {
        throw new Error("wiki apply synthesis requires at least one --source-id.");
      }
      const body = await resolveWikiApplyBody({ body: opts.body, bodyFile: opts.bodyFile });
      await syncMemoryWikiImportedSources({ config, appConfig });
      const result = await applyMemoryWikiMutation({
        config,
        mutation: {
          op: "create_synthesis",
          title,
          body,
          ...metadata,
          sourceIds,
          ...(typeof opts.confidence === "number" ? { confidence: opts.confidence } : {}),
        },
      });
      writeOutput(formatJsonOrText(result, opts.json, renderWikiMutationSummary));
    });

  addWikiApplyMutationOptions(
    command("entity", "Create or refresh a routable entity page")
      .argument("<title>", "Entity title")
      .requiredOption("--entity-type <type>", "Entity type")
      .requiredOption("--canonical-id <id>", "Stable canonical identity")
      .option("--body <text>", "Managed summary body text")
      .option("--body-file <path>", "Read managed summary body text from a file")
      .option("--alias <alias>", "Entity alias", collectCliValues)
      .option("--best-used-for <text>", "Routing hint", collectCliValues)
      .option("--not-enough-for <text>", "Routing limitation", collectCliValues)
      .option("--privacy-tier <tier>", "Privacy tier")
      .option("--last-refreshed-at <timestamp>", "Source refresh timestamp"),
  )
    .option("--json", "Print JSON")
    .action(async (title: string, opts: WikiApplyEntityCommandOptions) => {
      const { appConfig, config } = params.requireCommandContext();
      const entityType = opts.entityType?.trim();
      const canonicalId = opts.canonicalId?.trim();
      if (!entityType || !canonicalId) {
        throw new Error("wiki apply entity requires --entity-type and --canonical-id.");
      }
      const body = await resolveOptionalWikiApplyBody({
        body: opts.body,
        bodyFile: opts.bodyFile,
      });
      const aliases = normalizeCliStringList(opts.alias);
      const bestUsedFor = normalizeCliStringList(opts.bestUsedFor);
      const notEnoughFor = normalizeCliStringList(opts.notEnoughFor);
      await syncMemoryWikiImportedSources({ config, appConfig });
      const result = await applyMemoryWikiMutation({
        config,
        mutation: {
          op: "upsert_entity",
          title,
          entityType,
          canonicalId,
          ...resolveCliMutationMetadata(opts),
          ...(body ? { body } : {}),
          ...(aliases ? { aliases } : {}),
          ...(bestUsedFor ? { bestUsedFor } : {}),
          ...(notEnoughFor ? { notEnoughFor } : {}),
          ...(opts.privacyTier?.trim() ? { privacyTier: opts.privacyTier.trim() } : {}),
          ...(opts.lastRefreshedAt?.trim() ? { lastRefreshedAt: opts.lastRefreshedAt.trim() } : {}),
          ...(typeof opts.confidence === "number" ? { confidence: opts.confidence } : {}),
        },
      });
      writeOutput(formatJsonOrText(result, opts.json, renderWikiMutationSummary));
    });

  addWikiApplyMutationOptions(
    command("metadata", "Update metadata on an existing page").argument(
      "<lookup>",
      "Relative path or page id",
    ),
  )
    .option("--clear-confidence", "Remove any stored confidence value")
    .option("--json", "Print JSON")
    .action(async (lookup: string, opts: WikiApplyMetadataCommandOptions) => {
      const { appConfig, config } = params.requireCommandContext();
      await syncMemoryWikiImportedSources({ config, appConfig });
      const result = await applyMemoryWikiMutation({
        config,
        mutation: {
          op: "update_metadata",
          lookup,
          ...resolveCliMutationMetadata(opts),
          ...(opts.clearConfidence
            ? { confidence: null }
            : typeof opts.confidence === "number"
              ? { confidence: opts.confidence }
              : {}),
        },
      });
      writeOutput(formatJsonOrText(result, opts.json, renderWikiMutationSummary));
    });
}
