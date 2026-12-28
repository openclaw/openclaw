import type { Command } from "commander";
import type { SecretsStoreMutationResult } from "../../packages/gateway-protocol/src/schema/secrets.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { isRedactedSecretValue } from "../config/redact-sentinel.js";
import { ENV_SECRET_REF_ID_RE } from "../config/types.secrets.js";
import { danger } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { Utf8InputError } from "../infra/utf8-input.js";
import { defaultRuntime } from "../runtime.js";
import { isSensitiveEnvName } from "../secrets/secret-env-name.js";
import type {
  SecretStoreInjection,
  SecretStoreValidationError,
} from "../secrets/store/secret-store.js";
import { formatDocsHelp } from "./help-format.js";
import { runWithLocalStateOwner } from "./local-state-owner.js";
import { runSecretsCommand } from "./secrets-cli-output.js";

type OutputOptions = { json?: boolean; plain?: boolean; scope?: string };
type SetOptions = {
  value?: string;
  valueFile?: string;
  kind?: string;
  scope?: string;
  dryRun?: boolean;
  allowHost?: string[];
  clearAllowedHosts?: boolean;
  inject?: string;
};
type RemoveOptions = { scope?: string; dryRun?: boolean; yes?: boolean };
type ImportOptions = RemoveOptions & { from?: string; kind?: string; inject?: string };
type StoreKind = "secret" | "env";

class SecretStoreCliFailure extends Error {
  constructor(
    readonly exitCode: 1 | 2 | 3,
    message: string,
  ) {
    super(message);
    this.name = "SecretStoreCliFailure";
  }
}

function teamScope(scope: string | undefined): { kind: "team" } {
  if (scope === undefined || scope === "team") {
    return { kind: "team" };
  }
  if (scope === "me") {
    throw new SecretStoreCliFailure(2, "Identity scope is not supported yet; use --scope team.");
  }
  throw new SecretStoreCliFailure(2, `Invalid scope "${scope}"; only "team" is supported.`);
}

function storeKind(kind: string | undefined, name: string): StoreKind {
  if (!kind) {
    return isSensitiveEnvName(name) ? "secret" : "env";
  }
  if (kind === "secret" || kind === "env") {
    return kind;
  }
  throw new SecretStoreCliFailure(2, `Invalid kind "${kind}"; use "secret" or "env".`);
}

function storeInjection(inject: string | undefined): SecretStoreInjection | undefined {
  if (inject === undefined || inject === "always" || inject === "on-request") {
    return inject;
  }
  throw new SecretStoreCliFailure(
    2,
    `Invalid injection "${inject}"; use "always" or "on-request".`,
  );
}

function assertStoreName(name: string): void {
  if (!ENV_SECRET_REF_ID_RE.test(name)) {
    throw new SecretStoreCliFailure(2, `Name must match ${String(ENV_SECRET_REF_ID_RE)}.`);
  }
}

function assertOutputMode(options: OutputOptions): void {
  if (options.json && options.plain) {
    throw new SecretStoreCliFailure(2, "Choose either --json or --plain, not both.");
  }
}

function mapStoreError(error: unknown): SecretStoreCliFailure {
  if (error instanceof SecretStoreCliFailure) {
    return error;
  }
  if (error instanceof Utf8InputError) {
    return new SecretStoreCliFailure(2, error.message);
  }
  const validation = error as Partial<SecretStoreValidationError>;
  if (
    validation?.name === "SecretStoreValidationError" &&
    (validation.code === "SECRET_STORE_INVALID_NAME" ||
      validation.code === "SECRET_STORE_VALUE_TOO_LARGE" ||
      validation.code === "SECRET_STORE_VALUE_IN_ARGV" ||
      validation.code === "SECRET_STORE_VALUE_EMPTY" ||
      validation.code === "SECRET_STORE_VALUE_REDACTED" ||
      validation.code === "SECRET_STORE_INVALID_ALLOWED_HOST" ||
      validation.code === "SECRET_STORE_INVALID_INJECTION")
  ) {
    return new SecretStoreCliFailure(2, validation.message ?? "Invalid secret store input.");
  }
  return new SecretStoreCliFailure(1, formatErrorMessage(error));
}

async function runStoreAction<T>(
  action: () => Promise<T>,
  json?: boolean,
  renderHumanSuccess?: (result: T) => void,
): Promise<void> {
  const result = await runSecretsCommand(
    json,
    action,
    (error) => defaultRuntime.error(danger(terminalText`${formatErrorMessage(error)}`)),
    (error) => {
      const failure = mapStoreError(error);
      return { error: failure, exitCode: failure.exitCode };
    },
  );
  if (!json) {
    renderHumanSuccess?.(result);
  }
}

async function mutateStore(
  method: string,
  input: Record<string, unknown>,
  target: string,
  runLocal: (scope: {
    env: NodeJS.ProcessEnv;
    assertCurrent: () => void;
  }) => Promise<{ kind?: StoreKind } | void>,
): Promise<SecretsStoreMutationResult> {
  return await runWithLocalStateOwner({
    method,
    params: input,
    target,
    recoveryCommand: "openclaw secrets store list",
    runLocal: async (scope) => {
      const result = await runLocal(scope);
      const { purgeExpiredSecretStoreEntries } = await import("../secrets/store/secret-store.js");
      scope.assertCurrent();
      await purgeExpiredSecretStoreEntries({ database: { env: scope.env } });
      return { ok: true, reloaded: false, ...result };
    },
  });
}

async function confirmMutation(message: string, yes: boolean | undefined): Promise<void> {
  if (yes) {
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new SecretStoreCliFailure(2, `${message} Re-run with --yes in non-interactive mode.`);
  }
  const { confirm, isCancel } = await import("@clack/prompts");
  const approved = await confirm({ message, initialValue: false });
  if (isCancel(approved) || !approved) {
    throw new SecretStoreCliFailure(2, "Operation cancelled.");
  }
}

export function registerSecretStoreCli(secrets: Command): void {
  const store = secrets
    .command("store")
    .description("Manage the team-scoped SQLite secret and environment store")
    .addHelpText("after", () => formatDocsHelp("/cli/secrets"));

  store
    .command("list")
    .description("List stored names and non-secret metadata")
    .option("--scope <team>", "Store scope", "team")
    .option("--json", "Output JSON", false)
    .option("--plain", "Output tab-separated rows", false)
    .action((options: OutputOptions) =>
      runStoreAction(
        async () => {
          assertOutputMode(options);
          const scope = teamScope(options.scope);
          const { listSecretStoreEntries } = await import("../secrets/store/secret-store.js");
          return listSecretStoreEntries({ scope });
        },
        options.json,
        (entries) => {
          if (options.plain) {
            for (const entry of entries) {
              defaultRuntime.writeStdout(
                [
                  entry.name,
                  entry.kind,
                  entry.kind === "env" ? (entry.valuePreview ?? "") : "",
                  entry.kind === "secret" ? (entry.allowedHosts ?? []).join(",") : "",
                ].join("\t"),
              );
            }
            return;
          }
          if (entries.length === 0) {
            defaultRuntime.log("No team secret store entries.");
            return;
          }
          for (const entry of entries) {
            const value = entry.kind === "env" ? ` = ${entry.valuePreview ?? ""}` : " (write-only)";
            const hosts =
              entry.kind === "secret"
                ? `; allowed hosts: ${(entry.allowedHosts ?? []).join(", ") || "none"}`
                : "";
            const injection = entry.injection === "on-request" ? "; on request" : "";
            defaultRuntime.log(
              terminalText`${entry.name} [${entry.kind}]${value}${hosts}${injection}`,
            );
          }
        },
      ),
    );

  store
    .command("set <NAME>")
    .description("Create or update one store entry")
    .option("--value <value>", "Literal value (env kind only)")
    .option("--value-file <path>", "Read value from a file; use - for stdin")
    .option("--kind <secret|env>", "Entry kind (defaults to existing kind, then NAME)")
    .option(
      "--allow-host <host>",
      "Allow substitution only for this exact host (repeatable)",
      (host: string, hosts: string[]) => [...hosts, host],
      [],
    )
    .option("--clear-allowed-hosts", "Remove all allowed hosts", false)
    .option(
      "--inject <always|on-request>",
      "Give the entry to every Gateway command, or only to commands that name it",
    )
    .option("--scope <team>", "Store scope", "team")
    .option("--dry-run", "Validate without writing", false)
    .action((name: string, options: SetOptions) =>
      runStoreAction(async () => {
        assertStoreName(name);
        const scope = teamScope(options.scope);
        const injection = storeInjection(options.inject);
        const storeModule = await import("../secrets/store/secret-store.js");
        const requestedHosts = options.allowHost ?? [];
        const existingEntry = (await storeModule.listSecretStoreEntries({ scope })).find(
          (entry) => entry.name === name,
        );
        const kind = options.kind
          ? storeKind(options.kind, name)
          : (existingEntry?.kind ?? storeKind(undefined, name));
        if (requestedHosts.length > 0 && options.clearAllowedHosts) {
          throw new SecretStoreCliFailure(
            2,
            "Use either --allow-host or --clear-allowed-hosts, not both.",
          );
        }
        if (kind === "env" && (requestedHosts.length > 0 || options.clearAllowedHosts)) {
          throw new SecretStoreCliFailure(2, "Allowed hosts apply only to secret entries.");
        }
        const allowedHosts =
          requestedHosts.length > 0
            ? storeModule.normalizeSecretAllowedHosts(requestedHosts)
            : options.clearAllowedHosts
              ? []
              : undefined;
        if (options.value !== undefined && options.valueFile !== undefined) {
          throw new SecretStoreCliFailure(2, "Use only one of --value or --value-file.");
        }
        if (kind === "secret" && options.value !== undefined) {
          throw new SecretStoreCliFailure(
            2,
            "--value is refused for secret entries. Use a stdin pipe, --value-file, or the interactive no-echo prompt.",
          );
        }
        const policyOnly =
          (allowedHosts !== undefined || injection !== undefined) &&
          options.value === undefined &&
          options.valueFile === undefined &&
          existingEntry !== undefined &&
          existingEntry.kind === kind;
        if (policyOnly) {
          if (options.dryRun) {
            if (allowedHosts !== undefined) {
              defaultRuntime.log(terminalText`Would update allowed hosts for ${name}.`);
            }
            if (injection !== undefined) {
              defaultRuntime.log(terminalText`Would update injection for ${name}.`);
            }
            return;
          }
          // Both settings go in one write, so a failed refresh cannot apply only half.
          if (injection !== undefined) {
            const edit = { name, injection, ...(allowedHosts ? { allowedHosts } : {}) };
            await mutateStore(
              "secrets.store.injection",
              edit,
              name,
              async ({ env, assertCurrent }) => {
                await storeModule.updateSecretStoreInjection({
                  scope,
                  ...edit,
                  updatedBy: "cli",
                  database: { env },
                  assertCurrent,
                });
              },
            );
          } else if (allowedHosts !== undefined) {
            await mutateStore(
              "secrets.store.allowedHosts",
              { name, allowedHosts },
              name,
              async ({ env, assertCurrent }) => {
                await storeModule.updateSecretStoreAllowedHosts({
                  scope,
                  name,
                  allowedHosts,
                  updatedBy: "cli",
                  database: { env },
                  assertCurrent,
                });
              },
            );
          }
          if (allowedHosts !== undefined) {
            defaultRuntime.log(
              allowedHosts.length > 0
                ? terminalText`Allowed ${name} for ${allowedHosts.join(", ")}.`
                : terminalText`Cleared allowed hosts for ${name}.`,
            );
          }
          if (injection !== undefined) {
            defaultRuntime.log(
              injection === "always"
                ? terminalText`Every Gateway command now gets ${name}.`
                : terminalText`Commands now get ${name} only when they name it.`,
            );
          }
          return;
        }
        const value =
          options.value !== undefined
            ? options.value
            : await (
                await import("./secrets-store-input.js")
              ).readSecretStoreInput(options.valueFile);
        if (isRedactedSecretValue(value)) {
          const current = await storeModule.readSecretStoreValue({ scope, name });
          if (current.ok && !isRedactedSecretValue(current.value)) {
            defaultRuntime.log(
              terminalText`Skipped redacted value for ${name}; existing entry unchanged.`,
            );
            return;
          }
        }
        storeModule.assertSecretStoreValue(value, kind, name);
        if (options.dryRun) {
          defaultRuntime.log(
            terminalText`Would ${kind === "secret" ? "write" : "set"} ${name} (${kind}).`,
          );
          return;
        }
        const input = {
          name,
          value,
          kind,
          ...(allowedHosts !== undefined ? { allowedHosts } : {}),
          ...(injection !== undefined ? { injection } : {}),
          inheritExistingKind: options.kind === undefined,
          ...(options.value !== undefined ? { valueSource: "argv" as const } : {}),
        };
        const result = await mutateStore(
          "secrets.store.set",
          input,
          name,
          async ({ env, assertCurrent }) => ({
            kind: await storeModule.writeSecretStoreEntry({
              ...input,
              scope,
              updatedBy: "cli",
              database: { env },
              assertCurrent,
            }),
          }),
        );
        defaultRuntime.log(terminalText`Stored ${name} (${result.kind ?? kind}).`);
        if (existingEntry === undefined && injection === undefined) {
          defaultRuntime.log(
            terminalText`Commands get ${name} when they name it. To give it to every command: openclaw secrets store set ${name} --inject always`,
          );
        }
      }),
    );

  store
    .command("get <NAME>")
    .description("Read an env-kind value; secret-kind values are write-only")
    .option("--scope <team>", "Store scope", "team")
    .option("--json", "Output JSON", false)
    .option("--plain", "Output only the env value", false)
    .action((name: string, options: OutputOptions) =>
      runStoreAction(
        async () => {
          assertOutputMode(options);
          assertStoreName(name);
          const scope = teamScope(options.scope);
          const { listSecretStoreEntries, readSecretStoreValue } =
            await import("../secrets/store/secret-store.js");
          const metadata = (await listSecretStoreEntries({ scope })).find(
            (entry) => entry.name === name,
          );
          if (!metadata) {
            throw new SecretStoreCliFailure(3, `Secret store entry "${name}" was not found.`);
          }
          if (metadata.kind === "secret") {
            throw new SecretStoreCliFailure(
              2,
              `Secret store entry "${name}" is write-only by design. Reference it from config with a store SecretRef.`,
            );
          }
          const result = await readSecretStoreValue({ scope, name });
          if (!result.ok) {
            throw new SecretStoreCliFailure(
              result.error.code === "SECRET_STORE_NOT_FOUND" ? 3 : 1,
              result.error.message,
            );
          }
          return { name, kind: metadata.kind, value: result.value };
        },
        options.json,
        (result) => {
          if (options.plain) {
            defaultRuntime.writeStdout(result.value);
          } else {
            defaultRuntime.log(terminalText`${name}=${result.value}`);
          }
        },
      ),
    );

  store
    .command("rm <NAME...>")
    .description("Soft-delete one or more entries")
    .option("--scope <team>", "Store scope", "team")
    .option("--dry-run", "Show what would be removed", false)
    .option("--yes", "Skip confirmation", false)
    .action((names: string[], options: RemoveOptions) =>
      runStoreAction(async () => {
        const scope = teamScope(options.scope);
        for (const name of names) {
          assertStoreName(name);
        }
        if (options.dryRun) {
          defaultRuntime.log(
            `Would remove ${names.length} team store entr${names.length === 1 ? "y" : "ies"}.`,
          );
          return;
        }
        await confirmMutation(
          `Remove ${names.length} team store entr${names.length === 1 ? "y" : "ies"}?`,
          options.yes,
        );
        const { deleteSecretStoreEntry } = await import("../secrets/store/secret-store.js");
        for (const name of names) {
          await mutateStore(
            "secrets.store.delete",
            { name },
            name,
            async ({ env, assertCurrent }) => {
              await deleteSecretStoreEntry({ scope, name, database: { env }, assertCurrent });
            },
          );
        }
        defaultRuntime.log(
          `Removed ${names.length} team store entr${names.length === 1 ? "y" : "ies"}.`,
        );
      }),
    );

  store
    .command("import")
    .description("Import dotenv-formatted entries from a file or stdin")
    .option("--from <file>", "Dotenv file; use - or omit for stdin")
    .option("--kind <secret|env>", "Override the detected kind for all entries")
    .option("--inject <always|on-request>", "Set how every imported entry is injected")
    .option("--scope <team>", "Store scope", "team")
    .option("--dry-run", "Validate without writing", false)
    .option("--yes", "Skip confirmation", false)
    .action((options: ImportOptions) =>
      runStoreAction(async () => {
        const scope = teamScope(options.scope);
        const injection = storeInjection(options.inject);
        if (!options.from && process.stdin.isTTY) {
          throw new SecretStoreCliFailure(2, "Import requires --from <file> or piped stdin.");
        }
        const values = await (
          await import("./secrets-store-input.js")
        ).readSecretStoreImport(options.from);
        const entries = Object.entries(values);
        if (entries.length === 0) {
          throw new SecretStoreCliFailure(2, "Import input contains no dotenv assignments.");
        }
        const storeModule = await import("../secrets/store/secret-store.js");
        const existingKinds = new Map(
          (await storeModule.listSecretStoreEntries({ scope })).map(
            (entry) => [entry.name, entry.kind] as const,
          ),
        );
        const normalized = entries.map(([name, value]) => {
          assertStoreName(name);
          return {
            name,
            value,
            kind: options.kind
              ? storeKind(options.kind, name)
              : (existingKinds.get(name) ?? storeKind(undefined, name)),
          };
        });
        const writable: typeof normalized = [];
        for (const entry of normalized) {
          if (isRedactedSecretValue(entry.value)) {
            const current = await storeModule.readSecretStoreValue({ scope, name: entry.name });
            if (current.ok && !isRedactedSecretValue(current.value)) {
              defaultRuntime.log(
                terminalText`Skipped redacted value for ${entry.name}; existing entry unchanged.`,
              );
              continue;
            }
          }
          storeModule.assertSecretStoreValue(entry.value, entry.kind, entry.name);
          writable.push(entry);
        }
        if (options.dryRun) {
          defaultRuntime.log(`Would import ${writable.length} team store entries.`);
          return;
        }
        if (writable.length === 0) {
          return;
        }
        await confirmMutation(`Import ${writable.length} team store entries?`, options.yes);
        const input = {
          entries: writable,
          inheritExistingKind: options.kind === undefined,
          ...(injection !== undefined ? { injection } : {}),
        };
        await mutateStore(
          "secrets.store.import",
          input,
          "team secret store import",
          async ({ env, assertCurrent }) => {
            await storeModule.writeSecretStoreEntries({
              entries: injection ? writable.map((entry) => ({ ...entry, injection })) : writable,
              inheritExistingKind: input.inheritExistingKind,
              scope,
              updatedBy: "cli",
              database: { env },
              assertCurrent,
            });
          },
        );
        defaultRuntime.log(`Imported ${writable.length} team store entries.`);
      }),
    );
}
