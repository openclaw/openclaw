# Update owner

Read the [update contract](../../docs/install/updating.md#update-implementation-contract) before behavior changes. `update.run` and `openclaw update` use this owner for Git and global npm, pnpm and Bun installs on Linux, macOS and Windows.

- Keep local fallback before dispatch only. A [lost Gateway acknowledgement](../../docs/install/updating.md#update-openclaw) after dispatch must not start a second update.
- Explain preflight refusals before mutation. Build separately while Gateway serves. Validate config and plugins from the target serving directory.
- Attach serving release and service once via `attach-launcher.ts`. Convert shipped services on first update. Publish, record trial and request one restart. Seeded desktop `update publish-app` never opens state.
- Keep `launcher.ts` frozen. Use Node built-ins only. It starts trials, commits on ready or rolls back. The switched Gateway records outcomes.
- Follow the [source-comment rule](../../AGENTS.md#design) in the updater. Preserve wire records used as inputs and expectations in the [frozen launcher contract tests](frozen-contract.test.ts).
- Fix release updates here. Fix shared [bridge](../cli/update-cli/AGENTS.md) behavior in both owners in one PR.
