import { InvalidArgumentError, type Command } from "commander";
import { formatDocsLink } from "../../packages/terminal-core/src/links.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { createLazyRuntimeMethodBinder } from "../shared/lazy-runtime.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import type { PluginInspectOptions } from "./plugins-inspect-command.js";
import type { PluginsListOptions } from "./plugins-list-command.js";
import type { PluginsReloadOptions } from "./plugins-reload-command.js";
import type { PluginsSearchOptions } from "./plugins-search-command.js";
import type { PluginUninstallOptions } from "./plugins-uninstall-command.js";
import type { RunPluginUpdateCommandParams } from "./plugins-update-command.js";
import { parseStrictPositiveIntOption } from "./program/helpers.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";

export type PluginMarketplaceListOptions = {
  json?: boolean;
};

export type PluginMarketplaceEntriesOptions = PluginMarketplaceListOptions & {
  feedProfile?: string;
  feedUrl?: string;
  offline?: boolean;
};

export type PluginMarketplaceRefreshOptions = PluginMarketplaceListOptions & {
  expectedSha256?: string;
  feedProfile?: string;
  feedUrl?: string;
};

export type PluginRegistryOptions = PluginMarketplaceListOptions & {
  refresh?: boolean;
};

export type PluginDoctorOptions = PluginMarketplaceListOptions;

const pluginAction = createLazyRuntimeMethodBinder(() => import("./plugins-cli.runtime.js"));
const authoringAction = createLazyRuntimeMethodBinder(
  () => import("./plugins-authoring-command.js"),
);

function assertNonBlankPluginIds(ids: string[]) {
  if (ids.some((id) => !id.trim())) {
    throwExpectedCliError(
      "Plugin id must not be blank. Remove the empty argument or pass a plugin id.",
    );
  }
}

export function registerPluginsCli(program: Command) {
  const plugins = program
    .command("plugins")
    .description("Manage OpenClaw plugins and extensions")
    .addHelpText(
      "after",
      () =>
        `\n${theme.muted("Docs:")} ${formatDocsLink("/cli/plugins", "docs.openclaw.ai/cli/plugins")}\n`,
    );

  plugins
    .command("list")
    .description("List discovered plugins")
    .option("--json", "Print JSON")
    .option("--enabled", "Only show enabled plugins", false)
    .option("--verbose", "Show detailed entries", false)
    .action(async (opts: PluginsListOptions) => {
      const { runPluginsListCommand } = await import("./plugins-list-command.js");
      await runPluginsListCommand(opts);
    });

  plugins
    .command("search")
    .description("Search ClawHub plugin packages")
    .argument("[query...]", "Search query")
    .option("--limit <n>", "Max results", (value) => parseStrictPositiveIntOption(value, "--limit"))
    .option("--json", "Print JSON", false)
    .action(async (queryParts: string[], opts: PluginsSearchOptions) => {
      const { runPluginsSearchCommand } = await import("./plugins-search-command.js");
      await runPluginsSearchCommand(queryParts, opts);
    });

  plugins
    .command("inspect")
    .alias("info")
    .description("Inspect plugin details")
    .argument("[id]", "Plugin id")
    .option("--all", "Inspect all plugins")
    .option(
      "--runtime",
      "Load plugin runtime in this CLI process; include running Gateway status when available",
    )
    .option("--json", "Print JSON")
    .action(async (id: string | undefined, opts: PluginInspectOptions) => {
      const { runPluginsInspectCommand } = await import("./plugins-inspect-command.js");
      await runPluginsInspectCommand(id, opts);
    });

  plugins
    .command("enable")
    .description("Enable one or more plugins in config")
    .argument("<ids...>", "Plugin ids")
    .option("--accept-capabilities", "Accept each plugin's declared capabilities", false)
    .action(async (ids: string[], opts: { acceptCapabilities?: boolean }) => {
      assertNonBlankPluginIds(ids);
      const { runPluginsEnableCommand } = await import("./plugins-cli.runtime.js");
      for (const id of ids) {
        await runPluginsEnableCommand(id, opts);
      }
    });

  plugins
    .command("disable")
    .description("Disable one or more plugins in config")
    .argument("<ids...>", "Plugin ids")
    .action(async (ids: string[]) => {
      assertNonBlankPluginIds(ids);
      const { runPluginsDisableCommand } = await import("./plugins-cli.runtime.js");
      for (const id of ids) {
        await runPluginsDisableCommand(id);
      }
    });

  plugins
    .command("reload")
    .description("Reload one or more plugins in the running Gateway")
    .argument("<ids...>", "Plugin ids")
    .option("--accept-capabilities", "Accept changed declared capabilities", false)
    .option(
      "--wait",
      "Wait up to 10 minutes for admitted work; blocks new agent runs; Ctrl-C cancels",
      false,
    )
    .option("--json", "Print the applied runtime generation", false)
    .action(async (ids: string[], opts: PluginsReloadOptions) => {
      const { runPluginsReloadCommand } = await import("./plugins-reload-command.js");
      await runPluginsReloadCommand(ids, opts);
    });

  plugins
    .command("uninstall")
    .description("Uninstall one or more plugin packages")
    .argument("<ids...>", "Plugin ids")
    .option("--keep-files", "Keep installed files on disk", false)
    .option("--keep-config", "Deprecated alias for --keep-files", false)
    .option("--force", "Skip confirmation prompt", false)
    .option("--dry-run", "Show what would be removed without making changes", false)
    .action(async (ids: string[], opts: PluginUninstallOptions) => {
      const { runPluginUninstallCommand } = await import("./plugins-uninstall-command.js");
      await runPluginUninstallCommand(ids, { ...opts, invalidateRuntimeCache: false });
    });

  plugins
    .command("install")
    .description(
      "Install a plugin or hook pack (ClawHub by default; npm:, git:, path, archive, or marketplace)",
    )
    .argument(
      "<path-or-spec-or-plugin>",
      "ClawHub package (optional @version/tag), npm:package, path/archive, or marketplace plugin name",
    )
    .option("-l, --link", "Link a local path instead of copying", false)
    .option("--bundled", "Install the copy included with OpenClaw")
    .option(
      "--force",
      "Confirm non-ClawHub sources and overwrite an existing plugin or hook pack",
      false,
    )
    .option("--pin", "Record npm installs as exact resolved <name>@<version>", false)
    .option("--no-enable", "Preserve existing plugin enablement, allowlists, and denylists")
    .option("--accept-capabilities", "Accept the plugin's declared capabilities", false)
    .option(
      "--dangerously-force-unsafe-install",
      "Deprecated no-op; security.installPolicy may still block",
      false,
    )
    .option(
      "--acknowledge-install-policy-warning",
      "Acknowledge security.installPolicy warnings without prompting; blocks and failures remain terminal",
      false,
    )
    .option(
      "--marketplace <source>",
      "Install a Claude marketplace plugin from a local repo/path or git/GitHub source",
    )
    .action(pluginAction((runtime) => runtime.runPluginsInstallAction));

  plugins
    .command("update")
    .description("Update installed plugins and tracked hook packs")
    .argument("[ids...]", "Plugin or hook-pack ids or npm specs (omit with --all)")
    .option("--all", "Update all tracked plugins and hook packs", false)
    .option("--dry-run", "Show what would change without writing", false)
    .option("--accept-capabilities", "Accept widened plugin capabilities", false)
    .option(
      "--dangerously-force-unsafe-install",
      "Deprecated no-op; security.installPolicy may still block",
      false,
    )
    .option(
      "--acknowledge-install-policy-warning",
      "Acknowledge security.installPolicy warnings without prompting; blocks and failures remain terminal",
      false,
    )
    .action(async (ids: string[], opts: RunPluginUpdateCommandParams["opts"]) => {
      const { runPluginUpdateCommand } = await import("./plugins-update-command.js");
      await runPluginUpdateCommand({ ids, opts });
    });

  plugins
    .command("registry")
    .description("Inspect or rebuild the persisted plugin registry")
    .option("--json", "Print JSON")
    .option("--refresh", "Rebuild the persisted registry from current plugin manifests", false)
    .action(pluginAction((runtime) => runtime.runPluginsRegistryCommand));

  plugins
    .command("doctor")
    .description("Report plugin load issues")
    .option("--json", "Print JSON")
    .action(pluginAction((runtime) => runtime.runPluginsDoctorCommand));

  plugins
    .command("build")
    .description("Build plugin metadata and native Control UI assets")
    .option("--root <path>", "Plugin package root")
    .option("--entry <path>", "Plugin entry module relative to --root")
    .option("--check", "Fail if generated metadata is out of date", false)
    .action(authoringAction((runtime) => runtime.runPluginsBuildCommand));

  plugins
    .command("validate")
    .description("Validate plugin metadata and native Control UI assets")
    .option("--root <path>", "Plugin package root")
    .option("--entry <path>", "Plugin entry module relative to --root")
    .option("--json", "Print JSON")
    .action(authoringAction((runtime) => runtime.runPluginsValidateCommand));

  plugins
    .command("lint")
    .description("Inspect runtime compatibility without executing plugin code")
    .option("--root <path>", "Plugin package root")
    .option("--json", "Print JSON")
    .action(async (opts: import("./plugins-runtime-lint-command.js").PluginsRuntimeLintOptions) => {
      const { runPluginsRuntimeLintCommand } = await import("./plugins-runtime-lint-command.js");
      await runPluginsRuntimeLintCommand(opts);
    });

  plugins
    .command("pack")
    .description("Bundle a built plugin into an exact artifact for activation approval")
    .option("--root <path>", "Plugin package root")
    .option("--out <path>", "Output .tgz file (must not exist)")
    .option("--json", "Print the artifact path, SHA256, and activation request")
    .action(async (opts: import("./plugins-feature-artifact.js").PluginsPackOptions) => {
      const { runPluginsPackCommand } = await import("./plugins-feature-artifact.js");
      await runPluginsPackCommand(opts);
    });

  plugins
    .command("init")
    .description("Create a plugin project")
    .argument("<id>", "Plugin id")
    .option("--directory <path>", "Output directory", (value) => {
      if (value === "") {
        throw new InvalidArgumentError("Output directory must not be empty.");
      }
      return value;
    })
    .option("--name <name>", "Display name")
    .option("--type <type>", "Scaffold type (tool, provider, or feature)", "tool")
    .option("--force", "Overwrite an existing output directory", false)
    .action(authoringAction((runtime) => runtime.runPluginsInitCommand));

  const marketplace = plugins
    .command("marketplace")
    .description("Inspect Claude-compatible plugin marketplaces");

  marketplace
    .command("entries")
    .description("List entries from the configured OpenClaw marketplace feed")
    .option("--feed-profile <name>", "Configured marketplace feed profile to list")
    .option("--feed-url <url>", "Explicit hosted marketplace feed URL")
    .option("--offline", "Read the latest accepted snapshot without fetching the feed", false)
    .option("--json", "Print JSON")
    .action(pluginAction((runtime) => runtime.runPluginMarketplaceEntriesCommand));

  marketplace
    .command("refresh")
    .description("Refresh the configured OpenClaw marketplace feed snapshot")
    .option("--feed-profile <name>", "Configured marketplace feed profile to refresh")
    .option("--feed-url <url>", "Explicit hosted marketplace feed URL")
    .option(
      "--expected-sha256 <hash>",
      "Expected hosted feed SHA-256 payload checksum",
      (value) => {
        if (!value.trim()) {
          throw new InvalidArgumentError("--expected-sha256 must not be blank.");
        }
        return value;
      },
    )
    .option("--json", "Print JSON")
    .action(pluginAction((runtime) => runtime.runPluginMarketplaceRefreshCommand));

  marketplace
    .command("list")
    .description("List plugins published by a marketplace source")
    .argument("<source>", "Local marketplace path/repo or git/GitHub source")
    .option("--json", "Print JSON")
    .action(async (source: string, opts: PluginMarketplaceListOptions) => {
      const { runPluginMarketplaceListCommand } =
        await import("./plugins-marketplace-list-command.js");
      await runPluginMarketplaceListCommand(source, opts);
    });

  applyParentDefaultHelpAction(marketplace);
  applyParentDefaultHelpAction(plugins);
}
