export const toolingIsolatedTestFiles = [
  "test/knowledge-recall-authority.integration.test.ts",
  "test/knowledge-routed-feature.integration.test.ts",
  "test/knowledge-routed-grant.integration.test.ts",
  "test/knowledge-routed-source.integration.test.ts",
  "test/model-request-provider-policy.test.ts",
  "test/codex-account-usage.integration.test.ts",
  "test/scripts/upgrade-survivor-migration-chain.test.ts",
  "test/worker-browser-config.test.ts",
  "src/cli/update-cli/update-command-legacy-finalize.test.ts",
  "test/helpers/openclaw-test-instance.acquisition.test.ts",
  "test/ollama-linklocal.transport.integration.test.ts",
  "test/plugins/bundled-provider-auth-literal-parity.test.ts",
  "test/plugins/bundled-provider-auth-literal-parity.2.test.ts",
  "test/plugins/bundled-provider-auth-literal-parity.3.test.ts",
  "test/scripts/check-extension-package-tsc-boundary.test.ts",
  "test/scripts/check-plugin-sdk-wildcard-reexports.test.ts",
  "test/scripts/control-ui-i18n.test.ts",
  "test/scripts/managed-child-process.drain.test.ts",
  "test/scripts/managed-child-process.termination.test.ts",
  "test/scripts/openclaw-e2e-instance.test.ts",
  "test/scripts/test-projects-build-admission.test.ts",
  "test/scripts/vitest-fork-shutdown.test.ts",
  "test/scripts/vitest-runner-outcome.test.ts",
];

const toolingIsolatedTestFileSet = new Set(toolingIsolatedTestFiles);

export function isToolingIsolatedTestFile(value) {
  return toolingIsolatedTestFileSet.has(value.replaceAll("\\", "/"));
}
