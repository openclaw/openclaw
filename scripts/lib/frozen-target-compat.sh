#!/usr/bin/env bash

openclaw_frozen_target_omissions_authorized() {
  case "${OPENCLAW_ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS:-0}" in
    0 | "")
      return 1
      ;;
    1) ;;
    *)
      echo "invalid OPENCLAW_ALLOW_FROZEN_TARGET_SCENARIO_OMISSIONS: expected 0 or 1" >&2
      return 2
      ;;
  esac

  if [[ ! "${OPENCLAW_SELECTED_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "OPENCLAW_SELECTED_SHA must be a full lowercase commit SHA" >&2
    return 2
  fi
  if [[ ! "${OPENCLAW_TOOLING_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "OPENCLAW_TOOLING_SHA must be a full lowercase commit SHA" >&2
    return 2
  fi
  if [[ "$OPENCLAW_SELECTED_SHA" == "$OPENCLAW_TOOLING_SHA" ]]; then
    echo "frozen-target omissions require distinct selected and tooling SHAs" >&2
    return 2
  fi
}

openclaw_prepare_frozen_target_context() {
  local source_root="${1:?missing selected source root}" authorization_status=0

  openclaw_frozen_target_omissions_authorized || authorization_status=$?
  [ "$authorization_status" -eq 1 ] && return 1
  [ "$authorization_status" -eq 0 ] || return "$authorization_status"

  openclaw_frozen_target_source validate "$source_root" || return 2
}

openclaw_resolve_frozen_target_file() {
  local source_root="${1:?missing selected source root}" \
    relative_path="${2:?missing selected relative path}" \
    fallback_path="${3:-}" context_status=0 source_status=0 source_operation=has
  local frozen_missing_path="${4-$fallback_path}"

  openclaw_frozen_target_omissions_authorized || context_status=$?
  case "$context_status" in
    0)
      [ "$relative_path" != scripts/e2e/lib/upgrade-survivor ] || source_operation=directory
      openclaw_frozen_target_source "$source_operation" "$source_root" "$relative_path" || source_status=$?
      case "$source_status" in
        0) printf '%s\n' "$source_root/$relative_path" ;;
        1) printf '%s\n' "$frozen_missing_path" ;;
        *) return "$source_status" ;;
      esac
      return 0
      ;;
    1) ;;
    *) return "$context_status" ;;
  esac
  printf '%s\n' "$fallback_path"
}

openclaw_frozen_target_source() {
  local operation="${1:?missing source operation}" source_root="${2:?missing selected source root}" helper
  shift 2
  helper="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/frozen-target-source.mjs" || return 2
  node "$helper" "$operation" "$source_root" "${OPENCLAW_SELECTED_SHA:-}" "$@"
}

openclaw_frozen_target_source_has_path() {
  openclaw_frozen_target_source has "$@"
}

openclaw_frozen_target_source_contains() {
  openclaw_frozen_target_source contains "$@"
}

openclaw_frozen_target_source_batch() {
  local source_root="${1:?missing selected source root}" output key value
  shift
  output="$(openclaw_frozen_target_source batch "$source_root" "$@")" || return 2
  while IFS='=' read -r key value; do
    [ -n "$key" ] && printf -v "$key" '%s' "$value"
  done <<< "$output"
}

openclaw_resolve_frozen_upgrade_skill_library_contract() {
  local source_root="${1:?missing selected source root}" has_migration=0 has_doctor=0
  export OPENCLAW_FROZEN_UPGRADE_SURVIVOR_SKILL_LIBRARY_MODE=current
  [ -n "${OPENCLAW_SELECTED_SHA:-}" ] || return 0
  openclaw_frozen_target_source_batch "$source_root" \
    contains has_migration src/config/skill-library-tool-split-migration.ts 'export function materializeSkillLibraryToolSplit' \
    contains has_doctor src/commands/doctor/shared/legacy-config-migrations.runtime.tool-names.ts 'id: "tools.skill-library-split"' || return 2
  case "$has_migration:$has_doctor" in
    0:0) export OPENCLAW_FROZEN_UPGRADE_SURVIVOR_SKILL_LIBRARY_MODE=preserve ;;
    1:1) ;;
    *) echo "unsupported selected skill-library migration contract" >&2; return 2 ;;
  esac
}

openclaw_resolve_frozen_update_channel_switch_contract() {
  local source_root="${1:?missing selected source root}" legacy=0 current=0 normalized=0 in_place=0 detached=0 first_switch_preflight=0 release_route=0 owner_guard=0
  export OPENCLAW_FROZEN_TARGET_UPDATE_MAIN_TAG=MAIN
  export OPENCLAW_FROZEN_TARGET_PACKAGE_TO_GIT_MODE=detached-preflight
  export OPENCLAW_FROZEN_TARGET_GIT_TO_PACKAGE_MODE=release
  [ -n "${OPENCLAW_SELECTED_SHA:-}" ] || return 0
  local git_route=src/cli/update-cli/update-command-git.ts
  openclaw_frozen_target_source_batch "$source_root" \
    contains legacy src/cli/update-cli/update-command-target.ts 'updateInstallKind === "package" && explicitTag === "main"' \
    contains current src/cli/update-cli/update-command-target.ts 'updateInstallKind === "package" && isMainPackageTarget(explicitTag)' \
    contains normalized src/infra/update-global.ts $'export function isMainPackageTarget(value: string | null): boolean {\n  return normalizeLowercaseStringOrEmpty(value) === "main";\n}' \
    contains in_place "$git_route" 'updateGitCheckout({' \
    contains detached "$git_route" 'await updateGitRelease({' \
    contains first_switch_preflight src/update/run.ts 'checkoutToCheck: firstSwitch && target.kind === "git" ? target.checkout : undefined,' \
    contains owner_guard src/cli/update-cli/update-command-admission-report.ts 'The resident launcher owns this installation.' \
    contains release_route src/cli/update-cli/update-command-admission-report.ts '(prepared.installKind === "git" && prepared.requestedChannel !== "extended-stable")' || return 2
  case "$legacy:$current:$normalized" in
    1:0:0) export OPENCLAW_FROZEN_TARGET_UPDATE_MAIN_TAG=main ;;
    0:1:1) ;;
    *) echo "unsupported selected update main-target contract" >&2; return 2 ;;
  esac
  case "$in_place:$detached" in
    1:0) export OPENCLAW_FROZEN_TARGET_PACKAGE_TO_GIT_MODE=in-place ;;
    0:1) [ "$first_switch_preflight" = 1 ] || export OPENCLAW_FROZEN_TARGET_PACKAGE_TO_GIT_MODE=detached ;;
    *) echo "unsupported selected package-to-Git updater contract" >&2; return 2 ;;
  esac
  if [ "$release_route" = 1 ]; then
    export OPENCLAW_FROZEN_TARGET_GIT_TO_PACKAGE_MODE=release
  elif [ "$owner_guard" = 1 ]; then
    export OPENCLAW_FROZEN_TARGET_GIT_TO_PACKAGE_MODE=refuse
  else
    export OPENCLAW_FROZEN_TARGET_GIT_TO_PACKAGE_MODE=switch
  fi
}

openclaw_resolve_frozen_upgrade_survivor_capabilities() {
  local source_root="${1:?missing selected source root}" authorization_status=0 has_tool_search_recipe=0 has_membership_warning=0 has_absent_membership=0

  export OPENCLAW_FROZEN_UPGRADE_SURVIVOR_TOOL_SEARCH_RECIPE="current" \
    OPENCLAW_FROZEN_UPGRADE_SURVIVOR_MEMBERSHIP_MODE="absent"
  openclaw_frozen_target_omissions_authorized || authorization_status=$?
  [ "$authorization_status" -eq 1 ] && return 0
  [ "$authorization_status" -eq 0 ] || return "$authorization_status"

  openclaw_frozen_target_source_batch "$source_root" \
    has has_tool_search_recipe scripts/e2e/lib/upgrade-survivor/config-recipe/tools-tool-search.json \
    contains has_membership_warning src/cli/update-cli/update-command-terminal-publication.ts 'Service membership unverifiable on this host; using managed stop/update/start.' \
    contains has_absent_membership src/cli/update-cli/update-command-terminal-publication.ts 'serviceMembershipSourceAbsent' || return 2
  [ "$has_tool_search_recipe" = 0 ] && export OPENCLAW_FROZEN_UPGRADE_SURVIVOR_TOOL_SEARCH_RECIPE="absent"
  case "$has_membership_warning:$has_absent_membership" in
    1:1) ;;
    0:0) export OPENCLAW_FROZEN_UPGRADE_SURVIVOR_MEMBERSHIP_MODE="native" ;;
    *) echo "unrecognized selected managed-service membership warning contract" >&2; return 2 ;;
  esac
}

openclaw_resolve_frozen_plugin_harness_capabilities() {
  local source_root="${1:?missing selected source root}" authorization_status=0
  local excludes_update=0 has_marker_policy=0 expects_disabled=0 has_old=0 has_new=0

  export OPENCLAW_FROZEN_TARGET_PLUGIN_UNINSTALL_MODE="current"
  export OPENCLAW_FROZEN_TARGET_PLUGIN_REINSTALL_MODE="direct"

  openclaw_frozen_target_omissions_authorized || authorization_status=$?
  [ "$authorization_status" -eq 1 ] && return 0
  [ "$authorization_status" -eq 0 ] || return "$authorization_status"

  openclaw_frozen_target_source_batch "$source_root" \
    contains excludes_update src/plugins/management-mutations.ts 'replaceUninstallMarker: !params.templateManaged && params.request.mode !== "update"' \
    contains has_marker_policy src/plugins/management-mutations.ts 'replaceUninstallMarker:' \
    contains expects_disabled scripts/e2e/lib/plugins/assertions.mjs 'reinstalled npm plugin must remain disabled until explicitly enabled' \
    contains has_old scripts/e2e/lib/plugins/assertions.mjs 'function assertPluginTgzRemoved()' \
    contains has_new scripts/e2e/lib/plugins/assertions.mjs 'function assertPluginUninstallConfigState(' || return 2
  if [ "$excludes_update" = 1 ] || [ "$has_marker_policy:$expects_disabled" = 0:1 ]; then
    export OPENCLAW_FROZEN_TARGET_PLUGIN_REINSTALL_MODE="explicit"
  fi
  if [ "$has_old:$has_new" = 1:0 ]; then
    export OPENCLAW_FROZEN_TARGET_PLUGIN_UNINSTALL_MODE="legacy"
  fi
}

openclaw_append_frozen_plugin_harness_docker_env() {
  if [[ "${OPENCLAW_FROZEN_TARGET_PLUGIN_REINSTALL_MODE:-direct}" == "explicit" ]]; then
    DOCKER_ENV_ARGS+=( -e "OPENCLAW_FROZEN_TARGET_PLUGIN_REINSTALL_MODE=explicit" )
  fi
  if [[ "${OPENCLAW_FROZEN_TARGET_PLUGIN_UNINSTALL_MODE:-current}" == "legacy" ]]; then
    DOCKER_ENV_ARGS+=( -e "OPENCLAW_FROZEN_TARGET_PLUGIN_UNINSTALL_MODE=legacy" )
  fi
}

openclaw_resolve_frozen_agent_bundle_mcp_contract() {
  local source_root="${1:?missing selected source root}" authorization_status=0 resolved trusted_helper

  export OPENCLAW_FROZEN_TARGET_AGENT_BUNDLE_MCP_MODE="" \
    OPENCLAW_FROZEN_TARGET_AGENT_BUNDLE_MCP_CLIENT_PATH=""
  openclaw_frozen_target_omissions_authorized || authorization_status=$?
  if [ "$authorization_status" -eq 1 ]; then
    export OPENCLAW_FROZEN_TARGET_AGENT_BUNDLE_MCP_MODE="current" \
      OPENCLAW_FROZEN_TARGET_AGENT_BUNDLE_MCP_CLIENT_PATH="test/e2e/qa-lab/runtime/agent-bundle-mcp-tools-docker-client.ts"
    return 0
  fi
  [ "$authorization_status" -eq 0 ] || return "$authorization_status"
  trusted_helper="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/frozen-target-compat.sh" || return 2

  resolved="$(node --input-type=module -e '
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [root, sha, trustedHelper] = process.argv.slice(1);
const fail = (message) => { throw new Error(message); };
try {
  const { createFrozenTargetSource } = await import(new URL("./frozen-target-source.mjs", pathToFileURL(trustedHelper)));
  const { readText: read } = createFrozenTargetSource(root, sha);
  const required = (relativePath) => {
    const source = read(relativePath);
    if (source === null) fail(`missing required bundle source: ${relativePath}`);
    return source;
  };
  let loaded;
  try {
    const { createTrustedNativeTypeScriptParser } = await import(new URL("./trusted-native-typescript.mjs", pathToFileURL(trustedHelper)));
    loaded = await createTrustedNativeTypeScriptParser(resolve(dirname(trustedHelper), "../.."));
  } catch (error) {
    fail(`unable to load trusted TypeScript parser for bundle contract: ${error.message}`);
  }
  using parser = loaded.parser;
  const ts = loaded.ast;
  const parse = (relativePath, source) => {
    const file = parser.parseSourceFile(relativePath, source);
    if (parser.getSyntacticDiagnostics(relativePath).length) fail(`invalid selected bundle syntax contract: ${relativePath}`);
    return file;
  };
  const hasExport = (file, name) => file.statements.some((node) =>
    ts.isFunctionDeclaration(node) && node.name?.text === name && node.body &&
    node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
    node.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) &&
    !node.modifiers.some((modifier) =>
      [ts.SyntaxKind.DefaultKeyword, ts.SyntaxKind.DeclareKeyword].includes(modifier.kind)));
  const imports = (file) => file.statements.filter((node) =>
    ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier));
  const hasImport = (file, module, names) => imports(file).some((node) => {
    const clause = node.importClause;
    return node.moduleSpecifier.text === module && clause && clause.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
      clause.namedBindings && ts.isNamedImports(clause.namedBindings) &&
      names.every((name) => clause.namedBindings.elements.some((element) =>
        !element.isTypeOnly && element.name.text === name &&
        (element.propertyName?.text ?? element.name.text) === name));
  });
  const importsOwner = (file, owner) => imports(file).some((node) =>
    node.moduleSpecifier.text.endsWith(`/agent-bundle-mcp-${owner}.js`));
  const layouts = [
    {
      path: "scripts/e2e/agent-bundle-mcp-tools-docker-client.ts",
      dist: "../../dist",
      helper: "./lib/temp-state-dir.ts",
    },
    {
      path: "test/e2e/qa-lab/runtime/agent-bundle-mcp-tools-docker-client.ts",
      dist: "../../../../dist",
      helper: "../../../../scripts/e2e/lib/temp-state-dir.ts",
    },
  ];
  const clients = layouts.map((layout) => ({ ...layout, source: read(layout.path) }))
    .filter((layout) => layout.source !== null);
  if (clients.length !== 1) fail("expected exactly one committed bundle client layout");
  const client = clients[0];
  const clientModule = parse(client.path, client.source);
  let manifest;
  try { manifest = JSON.parse(required("package.json")); } catch {
    fail("unable to read selected bundle package.json");
  }
  if (manifest?.type !== "module") fail("selected bundle package.json must retain ESM scope");
  const helper = parse("scripts/e2e/lib/temp-state-dir.ts", required("scripts/e2e/lib/temp-state-dir.ts"));
  if (!hasExport(helper, "createE2eStateDir") ||
      !hasImport(clientModule, client.helper, ["createE2eStateDir"])) {
    fail("unrecognized selected bundle helper contract");
  }
  const manager = read("src/agents/agent-bundle-mcp-manager-api.ts");
  const ownerName = manager === null ? "runtime" : "manager-api";
  const owner = parse(`src/agents/agent-bundle-mcp-${ownerName}.ts`,
    manager ?? required("src/agents/agent-bundle-mcp-runtime.ts"));
  const contracts = manager === null
    ? [{ acquire: "getOrCreateSessionMcpRuntime", mode: "legacy" }]
    : [
        { acquire: "getOrCreateSessionMcpRuntime", mode: "legacy" },
        { acquire: "acquireSessionMcpRuntime", mode: "current" },
      ];
  const matches = contracts.filter(({ acquire }) =>
    hasExport(owner, acquire) &&
    hasImport(clientModule, `${client.dist}/agents/agent-bundle-mcp-${ownerName}.js`,
      [acquire, "disposeAllSessionMcpRuntimes"]));
  if (matches.length !== 1 || !hasExport(owner, "disposeAllSessionMcpRuntimes") ||
      (manager !== null && client.path !== layouts[1].path) ||
      importsOwner(clientModule, manager === null ? "manager-api" : "runtime")) {
    fail("unrecognized selected bundle client/API contract");
  }
  process.stdout.write(`${matches[0].mode}:${client.path}`);
} catch (error) {
  console.error(`frozen bundle contract: unable to read selected bundle source: ${error.message}`);
  process.exitCode = 2;
}
' "$source_root" "$OPENCLAW_SELECTED_SHA" "$trusted_helper")" || return 2

  export OPENCLAW_FROZEN_TARGET_AGENT_BUNDLE_MCP_MODE="${resolved%%:*}" \
    OPENCLAW_FROZEN_TARGET_AGENT_BUNDLE_MCP_CLIENT_PATH="${resolved#*:}"
}

openclaw_resolve_frozen_typed_onboarding_contract() {
  local source_root="${1:?missing selected source root}" harness_root="${2:?missing trusted harness root}" authorization_status=0
  local has_scenario=0 has_assertions=0 has_assertion_files=0 has_mock_config=0
  local p_scenario=scripts/e2e/lib/release-typed-onboarding/scenario.sh
  local p_assertions=scripts/e2e/lib/release-scenarios/assertions.mjs
  local p_assertion_files=scripts/e2e/lib/release-assertion-files.mjs
  local p_mock_config=scripts/e2e/lib/fixtures/mock-openai-config.mjs

  export OPENCLAW_FROZEN_TARGET_TYPED_ONBOARDING_SCENARIO_PATH="$harness_root/$p_scenario" \
    OPENCLAW_FROZEN_TARGET_TYPED_ONBOARDING_ASSERTIONS_PATH="$harness_root/$p_assertions" \
    OPENCLAW_FROZEN_TARGET_TYPED_ONBOARDING_ASSERTION_FILES_PATH="$harness_root/$p_assertion_files" \
    OPENCLAW_FROZEN_TARGET_TYPED_ONBOARDING_MOCK_CONFIG_PATH="$harness_root/$p_mock_config"

  openclaw_frozen_target_omissions_authorized || authorization_status=$?
  [ "$authorization_status" -eq 1 ] && return 0
  [ "$authorization_status" -eq 0 ] || return "$authorization_status"

  openclaw_frozen_target_source_batch "$source_root" \
    has has_scenario "$p_scenario" \
    has has_assertions "$p_assertions" \
    has has_assertion_files "$p_assertion_files" \
    has has_mock_config "$p_mock_config" || return 2
  [ "$has_scenario" = 1 ] && export OPENCLAW_FROZEN_TARGET_TYPED_ONBOARDING_SCENARIO_PATH="$source_root/$p_scenario"
  [ "$has_assertions" = 1 ] && export OPENCLAW_FROZEN_TARGET_TYPED_ONBOARDING_ASSERTIONS_PATH="$source_root/$p_assertions"
  [ "$has_assertion_files" = 1 ] && export OPENCLAW_FROZEN_TARGET_TYPED_ONBOARDING_ASSERTION_FILES_PATH="$source_root/$p_assertion_files"
  [ "$has_mock_config" = 1 ] && export OPENCLAW_FROZEN_TARGET_TYPED_ONBOARDING_MOCK_CONFIG_PATH="$source_root/$p_mock_config"
  return 0
}

openclaw_resolve_frozen_session_cold_storage_contract() {
  local source_root="${1:?missing selected source root}" authorization_status=0 has_current=0 has_cold=0 has_legacy=0 has_legacy_duration=0 has_navigation=0 has_legacy_archival=0

  export OPENCLAW_FROZEN_TARGET_SESSION_COLD_STORAGE_MODE="required"
  openclaw_frozen_target_omissions_authorized || authorization_status=$?
  [ "$authorization_status" -eq 1 ] && return 0
  [ "$authorization_status" -eq 0 ] || return "$authorization_status"

  openclaw_frozen_target_source_batch "$source_root" \
    has has_current src/config/zod-schema.session-config.ts \
    contains has_cold src/config/zod-schema.session.ts 'coldStorage:' \
    contains has_legacy src/config/zod-schema.session.ts 'export const SessionSchema = z' \
    contains has_legacy_duration src/config/zod-schema.session.ts 'pruneAfter: PositiveDurationSchema.optional()' \
    contains has_navigation src/config/sessions/session-cold-storage-worker.ts 'retainSessionColdNavigationInTransaction(' \
    contains has_legacy_archival src/config/sessions/session-cold-storage-worker.ts 'db.deleteFrom("transcript_events").where("session_id", "=", sessionId)' || return 2
  if [ "$has_current:$has_cold" = 0:0 ]; then
    if [ "$has_legacy:$has_legacy_duration" = 1:1 ]; then
      export OPENCLAW_FROZEN_TARGET_SESSION_COLD_STORAGE_MODE="unsupported"
      return 0
    fi
    echo "unable to resolve frozen session cold-storage contract from selected source" >&2
    return 2
  fi
  case "$has_navigation:$has_legacy_archival" in
    1:0) ;;
    0:1) export OPENCLAW_FROZEN_TARGET_SESSION_COLD_STORAGE_MODE="legacy" ;;
    *) echo "unable to resolve frozen cold transcript archival contract from selected source" >&2; return 2 ;;
  esac
}

openclaw_resolve_frozen_runtime_context_contract() {
  local source_root="${1:?missing selected source root}" authorization_status=0 has_migrations=0 has_repair=0 has_extract=0 has_model_prompt=0 has_fragments=0 has_filter=0
  local runtime_context_path="src/agents/embedded-agent-runner/run/runtime-context-prompt.ts"

  export OPENCLAW_FROZEN_TARGET_RUNTIME_CONTEXT_INPUT_MODE="producer-fragments" \
    OPENCLAW_FROZEN_TARGET_SESSION_REPAIR_MODE="sqlite"
  openclaw_frozen_target_omissions_authorized || authorization_status=$?
  [ "$authorization_status" -eq 1 ] && return 0
  [ "$authorization_status" -eq 0 ] || return "$authorization_status"

  openclaw_frozen_target_source_batch "$source_root" \
    has has_migrations src/state/openclaw-agent-db-session-migrations.ts \
    contains has_repair src/commands/doctor-session-transcripts.ts '.pre-doctor-branch-repair-' \
    contains has_extract "$runtime_context_path" 'extractInternalRuntimeContext' \
    contains has_model_prompt "$runtime_context_path" 'modelPrompt?: string;' \
    contains has_fragments "$runtime_context_path" 'fragments?: RuntimeContextFragment[];' \
    contains has_filter "$runtime_context_path" 'const fragments = params.fragments?.filter' || return 2
  [ "$has_migrations:$has_repair" = 0:1 ] && export OPENCLAW_FROZEN_TARGET_SESSION_REPAIR_MODE="jsonl"
  case "$((has_fragments & has_filter)):$((has_extract & has_model_prompt))" in
    1:0) ;;
    0:1) export OPENCLAW_FROZEN_TARGET_RUNTIME_CONTEXT_INPUT_MODE="legacy-marked-prompt" ;;
    *) echo "unable to resolve frozen runtime-context input contract from selected source" >&2; return 2 ;;
  esac
}
