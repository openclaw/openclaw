<!-- openclaw-docs-mirror-v1 {"version":"2026.12.1","sources":["docs/releases/2026.12.1.md"],"sourceDigest":"sha256:ca99cc2c094a04cd511bfb38a94cfa5e1948ddafc80e1c07f8e81385f0a8f8c1"} -->

## 2026.12.1


### OpenClaw v2026.12.1

For formatted release notes, [read this release on the docs site](https://docs.openclaw.ai/releases/2026.12.1).

**Release scale:** 3,184 pull requests, 280 direct commits, and 180 contributors.

#### Highlights

##### Faster multi-step tasks

OpenClaw now gets complex requests done faster and uses fewer tokens. Instead of stopping to think after every single step, your agent combines several actions and runs them together while keeping all of your approvals and permissions in place. For technical details, see the [Code Mode docs](https://docs.openclaw.ai/tools/code-mode).
- Steer an active chat while a long-running command is in progress without stopping or restarting it.
- Fallback models can finish a turn after a completed read-only step.
- Long silent commands now reach their own timeout, and interactive questions stay active while waiting.

[#203096](https://github.com/openclaw/openclaw/pull/203096), [#200998](https://github.com/openclaw/openclaw/pull/200998), [`618b0b274e`](https://github.com/openclaw/openclaw/commit/618b0b274ee0cc75f65aa7febb1655d03de9c105), [#200670](https://github.com/openclaw/openclaw/pull/200670), [#197108](https://github.com/openclaw/openclaw/pull/197108).

Thanks [@vincentkoc](https://github.com/vincentkoc), [@fuller-stack-dev](https://github.com/fuller-stack-dev), [@Patrick-Erichsen](https://github.com/Patrick-Erichsen), [@VACInc](https://github.com/VACInc), [@daniel-lxs](https://github.com/daniel-lxs), [@RomneyDa](https://github.com/RomneyDa), [@steipete](https://github.com/steipete), and [@harjothkhara](https://github.com/harjothkhara).

##### Faster chats as you connect more apps

Chats stay fast and responsive even when you connect lots of plugins and integrations. Instead of loading instructions for every connected app on every message, your agent looks up only what it needs for the task at hand. For technical details, see the [Tool Search docs](https://docs.openclaw.ai/tools/tool-search).
- Local Ollama models still keep `web_search`, `web_fetch`, `memory_search`, and `memory_get` directly visible by default.
- Long web pages and paged results now use your model's full result budget instead of cutting off at 20,000 characters.
- Hydrated tools like `web_search` now work cleanly through OpenAI-compatible proxies such as LiteLLM, and polling tools like `agents_wait` and `subagents` keep their repeat-guard exemption.

[#203096](https://github.com/openclaw/openclaw/pull/203096), [#201487](https://github.com/openclaw/openclaw/pull/201487), [#201488](https://github.com/openclaw/openclaw/pull/201488), [#202436](https://github.com/openclaw/openclaw/pull/202436), [#206801](https://github.com/openclaw/openclaw/pull/206801).

Thanks [@vincentkoc](https://github.com/vincentkoc), [@fuller-stack-dev](https://github.com/fuller-stack-dev), [@Patrick-Erichsen](https://github.com/Patrick-Erichsen), and [@obviyus](https://github.com/obviyus).

##### Ready-made agents with Templates

Start a new agent from a ready-made setup or package one of your own to share. Each Template bundles an agent's instructions, skills, plugins, and schedules into a clean starting point without copying your chats, memory, or credentials. Find them under **Customize > Templates**, or see the [Agents and Templates docs](https://docs.openclaw.ai/concepts/agents-and-templates).
- Redesigned catalog with compact rows, a single-column detail page, and inline expandable automations.
- Install unpublished local template folders live with `openclaw templates add ./my-template` or **+ Import** without restarting the Gateway.
- Click **Share** in any agent's menu to start turning it into a shareable Template, or draft one from a plain description with `create-template`.

[#203096](https://github.com/openclaw/openclaw/pull/203096), [#199823](https://github.com/openclaw/openclaw/pull/199823), [#202532](https://github.com/openclaw/openclaw/pull/202532), [#196203](https://github.com/openclaw/openclaw/pull/196203), [#201644](https://github.com/openclaw/openclaw/pull/201644), [#202773](https://github.com/openclaw/openclaw/pull/202773).

Thanks [@vincentkoc](https://github.com/vincentkoc), [@fuller-stack-dev](https://github.com/fuller-stack-dev), [@Patrick-Erichsen](https://github.com/Patrick-Erichsen), [@vyctorbrzezowski](https://github.com/vyctorbrzezowski), and [@jjjhenriksen](https://github.com/jjjhenriksen).

#### Installation and Onboarding

Smoother first-run setup, platform installers, container permissions, and device pairing across macOS, Linux, Windows, and Docker.



##### CLI and platform installers


- Fixes newly installed native Gateways leaving `openclaw` unavailable in the terminal or bound to the wrong profile, while preserving existing defaults and operator-managed launchers on later installs.
  [#200425](https://github.com/openclaw/openclaw/pull/200425).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes clipped OpenClaw and Applications captions and unwanted vertical scroll bars in the macOS DMG installer window.
  [#200836](https://github.com/openclaw/openclaw/pull/200836).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps shell PATH setup instructions visible in the final summary of `install.sh` when the launching terminal still needs a PATH update after Doctor and verification finish.
  [#201383](https://github.com/openclaw/openclaw/pull/201383).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes piped `install-cli.sh --onboard` failing with exit code 1 after a successful install because onboarding inherited the curl pipe instead of the user's terminal.
  [#201430](https://github.com/openclaw/openclaw/pull/201430).

  Thanks [@LiuwqGit](https://github.com/LiuwqGit).
- Runs TypeScript declaration emission single-threaded on hosts with under 13 GiB of usable memory so source builds and Git updates finish on 8 GiB machines without running out of memory.
  [#201901](https://github.com/openclaw/openclaw/pull/201901).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw channels add` prompting for a local plugin copy in non-interactive scripts when a download fails, reporting the download error once and exiting with status 1 instead.
  Interactive terminal runs can still choose a local copy.

  [#202091](https://github.com/openclaw/openclaw/pull/202091).

  Thanks [@etzelm](https://github.com/etzelm), [@VACInc](https://github.com/VACInc), and [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates `install-cli.sh` to tell you when `~/.openclaw/bin` is not on your PATH, printing a shell-specific command to add it and a full-path next step such as `openclaw onboard`.
  [#202312](https://github.com/openclaw/openclaw/pull/202312).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto).
- Fixes `install-cli.sh --json` mixing npm, pnpm, package-manager, and onboarding text into stdout, keeping stdout strictly limited to NDJSON events and routing human progress to stderr.
  [#202385](https://github.com/openclaw/openclaw/pull/202385).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto).
- Fixes Windows PowerShell 5.1 Git installs failing when the checkout folder sits directly under a drive root such as `C:\ocg`.
  [#203226](https://github.com/openclaw/openclaw/pull/203226).

  Thanks [@steipete](https://github.com/steipete).
- Fixes the Linux installer hanging at the NodeSource setup step on Ubuntu 26.04 and other systems using `sudo-rs` with `Defaults use_pty`.
  [#203538](https://github.com/openclaw/openclaw/pull/203538).

  Thanks [@steipete](https://github.com/steipete).
- Fixes re-running the Windows `install.ps1` installer over an existing installation failing when replacing `openclaw.cmd`.
  [#203588](https://github.com/openclaw/openclaw/pull/203588).

  Thanks [@steipete](https://github.com/steipete).
- Makes the `openclaw` command available in new terminals when installing the Gateway service from `npx` or `pnpm dlx` on hosts without an existing terminal command.
  [#203943](https://github.com/openclaw/openclaw/pull/203943).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto).
- Stops Bash and PowerShell Git installs early on low-memory machines before downloading dependencies, showing the heap shortfall and pointing to the prebuilt npm install.
  [#205735](https://github.com/openclaw/openclaw/pull/205735).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes installing a second CLI copy with `install-cli.sh --prefix` and `--no-onboard` unexpectedly restarting and replacing the running default Gateway from the new directory.
  [#208110](https://github.com/openclaw/openclaw/pull/208110).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes rerunning `install-cli.sh` skipping a private npm Gateway after `openclaw update` converts it to a resident release.
  A separate installation that only supplies Node still cannot refresh another installation's Gateway.

  [#208981](https://github.com/openclaw/openclaw/pull/208981).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes rerunning `install-cli.sh --git` skipping the running Gateway after its first resident Git update from the same checkout.
  Installers from a different checkout or separate Node prefix still do not take over another Gateway.

  [#209134](https://github.com/openclaw/openclaw/pull/209134).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `install-cli.sh --node-only` deleting the installed OpenClaw CLI when repairing a broken private npm shim and protects the live runtime if extraction is interrupted.
  Rerunning the same command now recovers cleanly from an interrupted repair or partial npm install.

  [#209217](https://github.com/openclaw/openclaw/pull/209217).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Device pairing and Dashboard access


- Fixes managed workspace nodes failing to start or restart inside sandboxes that restrict Node IPC descriptor passing.
  [#198760](https://github.com/openclaw/openclaw/pull/198760).

  Thanks [@Kimiyu-186](https://github.com/Kimiyu-186).
- Updates the device pairing required hint for unpaired remote clients to tell you to approve the request from the Gateway host or in Settings > Devices.
  [#200905](https://github.com/openclaw/openclaw/pull/200905).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes `openclaw dashboard` claiming a one-time pairing link was delivered before clipboard copy or browser launch succeeds, and updates failure guidance to point to `openclaw dashboard --json` instead of a shared-token URL.
  [#201381](https://github.com/openclaw/openclaw/pull/201381).

  Thanks [@etzelm](https://github.com/etzelm).
- Shows **Set up secure access** instructions in **Connect a device** when a loopback-only Gateway cannot create a phone setup code, covering Tailscale Serve, a trusted home network, or public HTTPS.
  [#202071](https://github.com/openclaw/openclaw/pull/202071).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@Solvely-Colin](https://github.com/Solvely-Colin).
- Fixes `openclaw dashboard` refusing to start or install a stopped or missing Gateway instead of running its start and install recovery flow.
  [#202085](https://github.com/openclaw/openclaw/pull/202085).

  Thanks [@LiuwqGit](https://github.com/LiuwqGit) and [@sallyom](https://github.com/sallyom).
- Updates device-pairing prompts in the TUI and Gateway CLI to explain that you must review the preview on the Gateway host, run the printed approval command for the exact request ID, and then retry, or approve the device in the Control UI.
  [#202087](https://github.com/openclaw/openclaw/pull/202087).

  Thanks [@etzelm](https://github.com/etzelm).



##### First-run onboarding and model setup


- Fixes guided channel setup staying locked as busy on every device after the starting connection disconnects.
  [#200262](https://github.com/openclaw/openclaw/pull/200262).

  Thanks [@PollyBot13](https://github.com/PollyBot13).
- Fixes guided Quick start onboarding printing its completion message twice before and after the next-step instructions.
  [#200858](https://github.com/openclaw/openclaw/pull/200858).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes database diagnostics printing directly inside the setup progress line during Quick start onboarding.
  [#200859](https://github.com/openclaw/openclaw/pull/200859).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Skips models with effective context windows below 16,384 tokens during automatic setup and warns on manual picks that the first real turn may overflow.
  [#200923](https://github.com/openclaw/openclaw/pull/200923).

  Thanks [@etzelm](https://github.com/etzelm).
- Shows the agent's active tool profile, where it is configured, what it allows in plain language, and how to add a tool at the end of setup.
  [#201043](https://github.com/openclaw/openclaw/pull/201043).

  Thanks [@etzelm](https://github.com/etzelm).
- Simplifies ChatGPT sign-in during macOS and terminal setup by opening browser sign-in immediately and offering plain-language address-bar fallback instructions instead of technical OAuth jargon.
  [#201295](https://github.com/openclaw/openclaw/pull/201295).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes automatic AI setup prompting for ChatGPT sign-in without explaining why a detected local model failed to connect.
  Setup now shows the recorded connection or credential error for failed attempts while keeping ChatGPT sign-in available as an alternative.

  [#201370](https://github.com/openclaw/openclaw/pull/201370).

  Thanks [@etzelm](https://github.com/etzelm).
- Lets `openclaw setup` discover account-available models automatically when the local catalog is cold instead of rejecting them until you refresh the catalog manually.
  [#202019](https://github.com/openclaw/openclaw/pull/202019).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes failed model setup or onboarding runs failing to restore a small previous configuration when the config write guard flags the rollback as a size drop.
  [#202462](https://github.com/openclaw/openclaw/pull/202462).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto).
- Fixes first-run setup and the initial chat opening with docked side panels carried over from an earlier visit, keeping setup and the first conversation clear until you open a panel yourself.
  [#202599](https://github.com/openclaw/openclaw/pull/202599).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes conversation-history discovery and memory-import prompts from initial AI setup in the Control UI and macOS app so you can connect a model directly.
  Session sources and memory import remain available anytime in Settings under Appearance and Memory.

  [#202601](https://github.com/openclaw/openclaw/pull/202601).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Lets you choose provider sign-in or enter an API key immediately in Control UI and macOS onboarding while local AI client discovery finishes in the background.
  [#202622](https://github.com/openclaw/openclaw/pull/202622).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the Community invite card hidden during setup and throughout your first Control UI visit, including across navigation, reloads, and reconnects.
  [#202679](https://github.com/openclaw/openclaw/pull/202679).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes onboarding next-step commands printed when running via `npx`, `pnpm dlx`, or `bunx` using a bare `openclaw` command that fails in a new terminal, now printing runnable `npx openclaw@<version>` commands.
  [#202824](https://github.com/openclaw/openclaw/pull/202824).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto).
- Allows offline `openclaw templates add` to finish installing a template before a model provider is connected by skipping the optional opening greeting.
  When a usable model is already configured, the opening greeting runs as before.

  [#204234](https://github.com/openclaw/openclaw/pull/204234).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Preserves existing profiles and skips writing config or workspace files when non-interactive Linux onboarding with `--install-daemon` cannot reach a user-systemd session.
  The error now advises rerunning with `--skip-daemon` or retrying from a working user-systemd session.

  [#204378](https://github.com/openclaw/openclaw/pull/204378).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen).
- Stops `openclaw setup --baseline` from writing starter persona files and initializing Git inside a scripted project workspace, leaving bootstrap seeding to the first interactive conversation.
  [#206517](https://github.com/openclaw/openclaw/pull/206517).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw setup`, conversational onboarding, and approved Gateway setup operations reporting a missing provider API key when credentials are stored as a SecretRef.
  [#208348](https://github.com/openclaw/openclaw/pull/208348).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes classic Ollama onboarding selecting a remote cloud model as default on a signed-out host after stating it will continue with local models only.
  Sign in on the Ollama daemon and rerun setup when you want cloud models included again.

  [#208971](https://github.com/openclaw/openclaw/pull/208971).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes non-interactive Ollama onboarding succeeding and saving an Ollama Cloud model as primary when the daemon is signed out, instead exiting nonzero and prompting you to run `ollama signin` on that host.
  Existing configuration stays untouched, and self-hosted Ollama aliases are unaffected.

  [#209232](https://github.com/openclaw/openclaw/pull/209232).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes an unreadable optional Codex memory file blocking the entire Codex migration preview, reporting a per-file error instead so skills and other usable items can still be imported.
  Failed items are skipped automatically when applying the migration.

  [`7cef523ff8`](https://github.com/openclaw/openclaw/commit/7cef523ff8b3a036a02d59928f844b93113ca227).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes onboarding app detection matching partial catalog names, such as recommending the unrelated LINE plugin when Linear is installed.
  Renamed apps without an exact whole-word match remain eligible.

  [`82c088a48c`](https://github.com/openclaw/openclaw/commit/82c088a48c8f2256138a1fb48d45da1e6f34344f).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Allows classic onboarding setup to skip choosing a default model when none is configured yet while still offering manual model entry.
  [`b6b9814e87`](https://github.com/openclaw/openclaw/commit/b6b9814e87f47afc58e0c05b8d23c919f4eb8ea7).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Linux services and Docker setup


- Updates the Ansible installation guide with working user-service commands, onboarding steps, and accurate systemd details.
  [#196875](https://github.com/openclaw/openclaw/pull/196875).

  Thanks [@holgergruenhagen](https://github.com/holgergruenhagen).
- Fixes `openclaw gateway install` failing on Linux when systemd drop-in files already exist for the service unit before first install.
  [#197378](https://github.com/openclaw/openclaw/pull/197378).

  Thanks [@holgergruenhagen](https://github.com/holgergruenhagen).
- Stops `openclaw gateway install` on Linux from writing `TMPDIR=/tmp` into the systemd unit when you did not set `TMPDIR`, preventing updates from running out of space on small RAM-backed `/tmp` mounts.
  Existing Linux units keep their current setting until refreshed or reinstalled.

  [#199689](https://github.com/openclaw/openclaw/pull/199689).

  Thanks [@kitiyeung](https://github.com/kitiyeung).
- Improves state-directory permission errors during `openclaw onboard` and `openclaw gateway install` to name the failing directory, its owner UID, and the requirement for a local filesystem.
  [#199844](https://github.com/openclaw/openclaw/pull/199844).

  Thanks [@anmol0b](https://github.com/anmol0b) and [@sallyom](https://github.com/sallyom).
- Fixes `openclaw uninstall` failing on Linux hosts without a service manager when no Gateway service is installed, so it warns and continues removing selected data.
  [#200769](https://github.com/openclaw/openclaw/pull/200769).

  Thanks [@DonnieFi](https://github.com/DonnieFi) and [@VACInc](https://github.com/VACInc).
- Fixes the official Docker image failing with `EACCES` on first start when run as a custom user with a mounted state directory.
  [#202353](https://github.com/openclaw/openclaw/pull/202353).

  Thanks [@qodelicious](https://github.com/qodelicious).
- Starts the Gateway directly on Docker container recreation instead of running a pre-boot repairing Doctor that could delay readiness past health-check limits; stop the old replica first, keep the same mounts, back up state before upgrading since no pre-repair capture is taken, and rebind any automation with an old copied-state authorization ID using `openclaw automations edit <jobId> --model <provider/model>@<profileId>`.
  Explicit Doctor repair still takes its normal recovery capture, and Gateway boot retains in-place state migrations and post-ready plugin convergence.

  [#207200](https://github.com/openclaw/openclaw/pull/207200).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Docker marking live Gateways unhealthy when native TLS is enabled because the packaged healthcheck probed HTTPS listeners over plain HTTP.
  [#208414](https://github.com/openclaw/openclaw/pull/208414).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw gateway run` refusing to start in containers or shared environments with a group-writable `$HOME` without a sticky bit, now starting normally while logging that the default log file is unavailable.
  [#208499](https://github.com/openclaw/openclaw/pull/208499).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Docker Compose config and channel commands failing while the Gateway container is already running.
  The CLI container now shares the Gateway container's PID namespace so state writes can verify the active lock holder.

  [`682b874cec`](https://github.com/openclaw/openclaw/commit/682b874cec193d8aa2e4a1ef848eac9d35a66cbf).

  Thanks [@deepujain](https://github.com/deepujain), [@sallyom](https://github.com/sallyom), and [@RomneyDa](https://github.com/RomneyDa).




#### Web UI

A reorganized Control UI with dedicated section sidebars, a cleaner chat experience, an inline provider catalog, and faster browsing across sessions and catalogs.



##### Automations, Swarms, and subagents


- Animates the activity ring for newly spawned child sessions while their workspace is preparing instead of showing a frozen Queued indicator.
  Real turn, global-lane, and capacity waits still show the paused Queued ring.

  [#188147](https://github.com/openclaw/openclaw/pull/188147).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Lists your automations in the Automations sidebar with a header filter, remembers the last open automation in the tab, and shows a New automation empty state on first visit.
  [#199827](https://github.com/openclaw/openclaw/pull/199827).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the Automations sidebar filter popover to open as a positioned sidebar menu matching the People filter.
  [#199828](https://github.com/openclaw/openclaw/pull/199828).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Makes Automations sidebar rows easier to scan with next run time, human-readable cadence, failure indicators, collapsible Active and Paused groups, and an agent filter.
  [#199829](https://github.com/openclaw/openclaw/pull/199829).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Replaces the old Automations table with the Automations sidebar and Run history view, fixes clicking an automation in the sidebar to open and highlight it, shows readable cadence in the detail header, and loads more than 200 automations.
  [#200010](https://github.com/openclaw/openclaw/pull/200010).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Improves typography and spacing in the Automations sidebar so each automation's title and schedule stand apart clearly in light mode, dark mode, and the mobile drawer.
  [#201211](https://github.com/openclaw/openclaw/pull/201211).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes returning to a background browser tab showing a Cron inventory error in the Automations sidebar by keeping the existing list visible and refreshing it on return.
  [#201316](https://github.com/openclaw/openclaw/pull/201316).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds a live Swarm progress grid directly inside the chat turn that launched the Swarm so you can see queued, running, and finished workers without leaving the conversation.
  Selecting a worker opens it in Subagents, the grid stays attached to its launching turn across handoffs, and the latest completed group stays visible on reload.

  [#201382](https://github.com/openclaw/openclaw/pull/201382).

  Thanks [@steipete](https://github.com/steipete).
- Shows each subagent's matching sidebar avatar and color beside its name in chat launch and stop summaries, removing the extra leading bot icon gutter.
  [#201407](https://github.com/openclaw/openclaw/pull/201407).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes completion notices for follow-up runs sent to a child session showing a generic An agent finished label instead of the child session's name.
  [#201426](https://github.com/openclaw/openclaw/pull/201426).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes the hover tooltip on desktop Subagents rows while preserving keyboard and screen-reader activity details.
  [#202225](https://github.com/openclaw/openclaw/pull/202225).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes misaligned tree connectors and dividers for nested subagent rows in the desktop Subagents panel so nested runs are easier to scan.
  [#202491](https://github.com/openclaw/openclaw/pull/202491).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes rejected subagent launches in web chat showing a generic error when the active subagent limit is reached, now displaying the active count and when to retry.
  [#202555](https://github.com/openclaw/openclaw/pull/202555).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps keyboard focus on the selected automation in the sidebar when background refreshes update active or paused job details.
  [#203195](https://github.com/openclaw/openclaw/pull/203195).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows the full schedule, model, and delivery destination on saved automations by wrapping long summaries between the clock icon and Edit.
  [#203647](https://github.com/openclaw/openclaw/pull/203647).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Restores the full tap target on Automation section help buttons on phones and aligns the help icon with its description on tablets.
  [#203650](https://github.com/openclaw/openclaw/pull/203650).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the Automation run-history search hint readable on phones and wraps long delivery destination IDs inside failed run cards.
  [#203653](https://github.com/openclaw/openclaw/pull/203653).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows readable automation cards with names and schedules in archive and delete confirmation dialogs instead of raw monospace IDs.
  [#203707](https://github.com/openclaw/openclaw/pull/203707).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps long process names on one horizontally scrollable line above Recent output on phones so the executable stays visible without pushing output down.
  [#203767](https://github.com/openclaw/openclaw/pull/203767).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops parent agents from sending a duplicate follow-up bubble in Control UI chat after already answering a completed subagent wake through the message tool.
  [#204098](https://github.com/openclaw/openclaw/pull/204098).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes subagent launches showing an unknown outcome while a Claude CLI turn is still running, displaying Launched with a link and readable live tool output instead.
  [#204446](https://github.com/openclaw/openclaw/pull/204446).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Groups late subagent completion notices into the parent agent's follow-up turn with proper avatar alignment and prevents duplicate completion rows.
  [#205580](https://github.com/openclaw/openclaw/pull/205580).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds a **Resume** control alongside **Pause** in desktop and mobile chat when an active `/goal` stops advancing with no active run or queued work.
  [#206476](https://github.com/openclaw/openclaw/pull/206476).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes subagents paused on `sessions_yield` appearing under Done as completed in Control UI and making their parent chat look idle.
  [#206548](https://github.com/openclaw/openclaw/pull/206548).

  Thanks [@obviyus](https://github.com/obviyus).



##### Chat composer, dictation, and delivery


- Adds support for custom agent welcome prompts and descriptions on an agent's new-chat page via `recommendedPrompts`.
  When an agent has no recent chats, its configured starter prompts appear in place of the generic defaults. Existing defaults remain when no prompts are configured.

  [#197402](https://github.com/openclaw/openclaw/pull/197402).

  Thanks [@miguelbranco80](https://github.com/miguelbranco80), [@Patrick-Erichsen](https://github.com/Patrick-Erichsen), and [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Splits speech-to-text status in Settings under Talk into separate Talk and Voice notes rows so you can see each provider, how it was selected, and its readiness.
  [#198113](https://github.com/openclaw/openclaw/pull/198113).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes iPhone Safari showing AutoFill Contact suggestions over the keyboard when tapping the chat composer near words like name, email, or address.
  [#199090](https://github.com/openclaw/openclaw/pull/199090).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Incognito New Session drafts reverting their chosen execution permission back to Default after navigating away and returning.
  [#199485](https://github.com/openclaw/openclaw/pull/199485).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes messages sent in an idle Control UI chat before initial history finishes loading from inheriting Steer or Interrupt delivery modes.
  [#199542](https://github.com/openclaw/openclaw/pull/199542).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Replaces the pulsing seven-bar voice meter in the Control UI composer with a scrolling speech timeline that shows recent voice levels and pauses.
  [#200234](https://github.com/openclaw/openclaw/pull/200234).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Shows a Transcribing indicator and error state for composer dictation, preserves pending transcripts in recording order if you keep typing or record again, and claims the Gateway session before opening the microphone.
  [#200235](https://github.com/openclaw/openclaw/pull/200235).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes pressing Escape not stopping a running reply when focus is outside the chat composer, while still letting open menus, dialogs, and reply quotes handle Escape first.
  [#200315](https://github.com/openclaw/openclaw/pull/200315).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the Send button staying enabled after switching agents on a global chat before the newly selected agent's history has finished loading.
  [#200358](https://github.com/openclaw/openclaw/pull/200358).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Fixes the permissions popover stretching almost to the full window height in empty sessions with no configured models, keeping the five options compact.
  [#200644](https://github.com/openclaw/openclaw/pull/200644).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Removes the circling border animation around the Control UI composer while dictating, leaving the voice indicator and Stop and Send buttons as the active signal.
  [#200665](https://github.com/openclaw/openclaw/pull/200665).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Moves the Control UI dictation status beside Stop and Send on desktop and tablet screens so starting or stopping dictation no longer shifts the composer height.
  [#200716](https://github.com/openclaw/openclaw/pull/200716).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes internal helper completion receipts appearing above the composer as blank queued messages.
  [#200729](https://github.com/openclaw/openclaw/pull/200729).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes the mobile chat composer's action row overlapping the draft text on short phone viewports during an active run.
  [#200737](https://github.com/openclaw/openclaw/pull/200737).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes unsent drafts jumping when a chat finishes loading on short landscape phone screens.
  [#200799](https://github.com/openclaw/openclaw/pull/200799).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Dismisses older docked agent questions automatically when you send a new prompt in that conversation.
  [#200883](https://github.com/openclaw/openclaw/pull/200883).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Restores compact pasted-text cards for long pastes in the Control UI composer while sending the pasted text directly as ordinary message content instead of an uploaded text attachment.
  [#201137](https://github.com/openclaw/openclaw/pull/201137).

  Thanks [@obviyus](https://github.com/obviyus) and [@Oldrich333](https://github.com/Oldrich333).
- Fixes WebChat checking the original spawning agent instead of the current authenticated user after an agent hands back a dashboard chat, restoring channel reads, reactions, and repository-backed workers.
  [#201160](https://github.com/openclaw/openclaw/pull/201160).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes the mobile web chat keyboard dismissing immediately on the first tap when opening the keyboard shifts the composer under your finger.
  [#201163](https://github.com/openclaw/openclaw/pull/201163).

  Thanks [@VACInc](https://github.com/VACInc).
- Keeps the New Session composer and Send button visible above the mobile on-screen keyboard when writing a long first message.
  [#201291](https://github.com/openclaw/openclaw/pull/201291).
- Fixes the desktop chat composer briefly rendering too wide and then squeezing inward on reload while the cached Details panel opens.
  [#201346](https://github.com/openclaw/openclaw/pull/201346).
- Tightens spacing between composer attachment previews on desktop and mobile while keeping the Remove button hit area intact.
  [#201447](https://github.com/openclaw/openclaw/pull/201447).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps blocked and limited goal cards on the same neutral surface and border as other composer cards, leaving warning color on the status icon and label.
  [#201471](https://github.com/openclaw/openclaw/pull/201471).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Hides plugin toolbar actions in the resting single-line phone composer until you focus or start typing.
  [#201939](https://github.com/openclaw/openclaw/pull/201939).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes mobile attachment and camera pickers opening offset below the plus button on the New Session page.
  [#202463](https://github.com/openclaw/openclaw/pull/202463).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Groups plugin composer shortcuts by plugin inside the mobile + menu so installed actions no longer crowd out the model picker.
  [#203184](https://github.com/openclaw/openclaw/pull/203184).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes archived chats briefly flashing an empty zero-height composer on reload before painting the Unarchive banner.
  [#203246](https://github.com/openclaw/openclaw/pull/203246).

  Thanks [@obviyus](https://github.com/obviyus).
- Replaces the blocked chat composer with a Restore workspace prompt when a conversation's workspace has been removed, restoring your draft once the workspace is back.
  [#203297](https://github.com/openclaw/openclaw/pull/203297).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps composer status text aligned when guest welcome setup or a session move switches from a spinner to a warning icon.
  [#203309](https://github.com/openclaw/openclaw/pull/203309).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Allows Side chat to finish longer answers up to five minutes, lets you stop an active side answer without clearing the thread or draft, and offers in-place Retry after timeouts or temporary model failures.
  [#203321](https://github.com/openclaw/openclaw/pull/203321).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes the 1,200-character cutoff in Side chat so long answers and link lists arrive and restore intact, clearly marking exchanges only if they exceed the 48 KiB budget.
  [#203322](https://github.com/openclaw/openclaw/pull/203322).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Preloads common Chat controls after the transcript settles and opens attachment actions in the composer plus menu without waiting for skills and integrations to finish loading.
  [#203669](https://github.com/openclaw/openclaw/pull/203669).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes opening an existing chat showing a spurious unsaved-draft warning before you type anything when browser storage is unavailable.
  [#203741](https://github.com/openclaw/openclaw/pull/203741).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Rounds the corners of sent chat message bubbles and image captions in standard chat view without changing padding or text wrapping.
  [#203827](https://github.com/openclaw/openclaw/pull/203827).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes browser split Talk staying silent after a reply when the silent audio unlock clip stalls, allowing the reply to play and the microphone to resume.
  [#204393](https://github.com/openclaw/openclaw/pull/204393).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Fixes pressing Stop on a queued follow-up reply failing to save the partial answer to conversation history.
  [#204448](https://github.com/openclaw/openclaw/pull/204448).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows a clear refusal message with next steps when a slash command is denied in Control UI, WebChat, or CLI instead of ending with an empty reply.
  Unauthorized text commands from external channel senders remain silent in shared chats.

  [#204673](https://github.com/openclaw/openclaw/pull/204673).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes pressing Ctrl+Shift+Z with Caps Lock enabled after an `@` mention undoing text instead of redoing it in the chat and New Session composers.
  [#205066](https://github.com/openclaw/openclaw/pull/205066).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes cleared chat drafts reappearing in new or reloaded browser tabs when you clear the composer while a saved draft is still loading.
  [#205272](https://github.com/openclaw/openclaw/pull/205272).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Replaces the full name cleanly when pressing Tab to complete a chat mention containing supplementary Unicode characters instead of leaving part of the name behind.
  [#205326](https://github.com/openclaw/openclaw/pull/205326).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes typing after undoing and redoing a mention in chat splitting the restored mention chip and dropping that recipient.
  [#205342](https://github.com/openclaw/openclaw/pull/205342).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes dictating over selected text in a full Side chat composer deleting trailing characters or splitting an emoji near the 400-character limit.
  [#205710](https://github.com/openclaw/openclaw/pull/205710).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes confusing error copy when removing a queued message or discarding a pending message fails to confirm, naming the Remove or Discard control instead of suggesting you reconnect and send it.
  Removing a local copy does not cancel a message the Gateway has already received.

  [#206413](https://github.com/openclaw/openclaw/pull/206413).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Dismisses Ask OpenClaw questions immediately when you click Skip for now and moves focus to the composer, restoring the choices without clearing your draft if the Gateway rejects the skip.
  [#207115](https://github.com/openclaw/openclaw/pull/207115).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Preserves unsent text-only Compose drafts when you close and reopen the Cmd+K command palette.
  Search queries still start fresh and reopening never sends a message.

  [#207307](https://github.com/openclaw/openclaw/pull/207307).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the chat header actions menu requiring more than one tap to open on mobile WebKit.
  [#207433](https://github.com/openclaw/openclaw/pull/207433).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes pressing ArrowDown in Control UI chat failing to restore an unsent draft after recalling a previous prompt that contained Windows-style line endings.
  [#208226](https://github.com/openclaw/openclaw/pull/208226).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes queued messages in an incognito chat looping in retries instead of being answered after the preceding turn finishes.
  [#208330](https://github.com/openclaw/openclaw/pull/208330).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Stop, `/stop`, and abort commands failing to cancel an in-progress manual compaction, reporting stopped compactions cleanly as skipped and rejecting `/compact` while another reply is active.
  [#208646](https://github.com/openclaw/openclaw/pull/208646).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes ArrowDown losing your unsent draft in the Control UI composer when another chat client sends a message while you are scrolling through earlier prompts with ArrowUp.
  Pressing ArrowDown now restores your unsent draft with the cursor at the end, and the newly arrived message appears on the next ArrowUp.

  [#208672](https://github.com/openclaw/openclaw/pull/208672).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes canceling a reply quote while scrolling earlier prompts in Control UI chat causing ArrowDown or a page reload to lose your unsent draft.
  Canceling a reply now removes only the quote while keeping your unsent text intact.

  [#209012](https://github.com/openclaw/openclaw/pull/209012).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Adds an Open OpenClaw return link to the standalone question page so installed PWA users can return directly to the conversation after answering an agent question notification.
  When the originating session is no longer available, the link opens the standard session-not-found screen with navigation options.

  [#209160](https://github.com/openclaw/openclaw/pull/209160).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps voice dictation recording in chat when you switch browser tabs, change applications, or minimize the browser, so you can read reference material without splitting your draft. The microphone stays active in the background, and closing or reloading the page, switching chats, or browser and OS power limits on mobile or locked devices can still stop capture.
  Use Stop and keep text to save the transcript into your draft, or press Escape to discard it.

  [`14dad87054`](https://github.com/openclaw/openclaw/commit/14dad87054f8636442dd640528844f7e18703fb3).

  Thanks [@jacobtomlinson](https://github.com/jacobtomlinson) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes edited queued chat messages failing to send after reconnecting and loading chat history.
  [`36bbf3d9d3`](https://github.com/openclaw/openclaw/commit/36bbf3d9d3257126569ca8fa74f586d4c5872f4c).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps saved chat attachments intact when you edit a caption and reload the page quickly.
  [`4d03517721`](https://github.com/openclaw/openclaw/commit/4d03517721471bae8f3d8789db3df9b71b4dde8d).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps Web UI chat able to send messages even when the streaming text formatter is unavailable.
  [`4d36fdedf4`](https://github.com/openclaw/openclaw/commit/4d36fdedf463419566b89133e51b0049d3bc9ba3).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes saved assistant replies failing to appear in the chat pane when a session update finishes an active chat run.
  [`cb61952f02`](https://github.com/openclaw/openclaw/commit/cb61952f02e99d200ff4ea9b6dc1e91bedae7827).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes WebChat approval responses interrupting turns that are still waiting for confirmation.
  [`edf7f7695d`](https://github.com/openclaw/openclaw/commit/edf7f7695dc13675748f38191f9a8d2709b6de33).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Chat transcripts, activity, and media


- Keeps long assistant explanations written before a tool call visible in the Control UI after a turn finishes instead of folding them behind the Worked for summary.
  [#140835](https://github.com/openclaw/openclaw/pull/140835).

  Thanks [@leapdragon](https://github.com/leapdragon).
- Stops the Control UI Files panel from listing uploaded chat attachments under Session files as missing entries that fail to open.
  [#151100](https://github.com/openclaw/openclaw/pull/151100).

  Thanks [@li-y-w](https://github.com/li-y-w).
- Fixes `claude-cli` replies that send images repeating their narration text in the Control UI when response usage footers are enabled.
  [#195959](https://github.com/openclaw/openclaw/pull/195959).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Fixes the collapsed Worked fold in Control UI chat hiding assistant answers from Claude and other models that do not label commentary when a reply is followed by tool calls.
  [#197429](https://github.com/openclaw/openclaw/pull/197429).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored) and [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes selected chat text staying highlighted when you click the blank space beside the transcript.
  [#199123](https://github.com/openclaw/openclaw/pull/199123).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps your entered text in Ask OpenClaw wizard steps after validation rejects an answer so you can edit it instead of having the default restored.
  [#199495](https://github.com/openclaw/openclaw/pull/199495).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows the prompt cache hit rate for the latest run and session total inside the composer's context popover and excludes providers that do not report cache splits from hit-rate calculations.
  [#200223](https://github.com/openclaw/openclaw/pull/200223).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes long collapsed tool activity summaries overflowing past the reply column in Safari and Firefox, clipping them cleanly with an ellipsis at the text edge.
  [#200337](https://github.com/openclaw/openclaw/pull/200337).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes Dashboard and Layout menu items such as Expand Dashboard and Restore split occasionally ignoring clicks right after the menu opens.
  [#200378](https://github.com/openclaw/openclaw/pull/200378).
- Fixes scrollbars in long session menu lists such as Assign to and Move to group poking outside the menu's rounded corners.
  [#200393](https://github.com/openclaw/openclaw/pull/200393).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Adjusts scrollbar insets in long session menu lists so the scroll thumb starts and ends closer to the rounded corners while staying inside the border.
  [#200407](https://github.com/openclaw/openclaw/pull/200407).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes cached chat history refreshes shifting your reading position while earlier messages finish measuring and committing to the page.
  [#200482](https://github.com/openclaw/openclaw/pull/200482).

  Thanks [@steipete](https://github.com/steipete) and [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes pressing Escape failing to close a message action menu when a previously hovered tooltip finishes loading.
  [#200541](https://github.com/openclaw/openclaw/pull/200541).
- Speeds up the first reply in newly created web chats by initializing an empty context baseline at session creation instead of running an unnecessary transcript estimate.
  [#200561](https://github.com/openclaw/openclaw/pull/200561).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Groups child-chat openings and already-answered questions into normal chat activity disclosures instead of splitting tool activity with separate rows.
  [#200683](https://github.com/openclaw/openclaw/pull/200683).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps loaded custom chat background photos visible when switching sessions without re-downloading them.
  [#200827](https://github.com/openclaw/openclaw/pull/200827).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Summarizes collapsed chat activity by the work performed instead of long lists of internal tool names, while keeping full operation details inside the expanded disclosure.
  [#200872](https://github.com/openclaw/openclaw/pull/200872).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows distinct shared icons for Knowledge, Deep research, and Processes in chat panel pickers and tabs, and ensures bundled plugins include their declared panel SVGs.
  [#200887](https://github.com/openclaw/openclaw/pull/200887).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes scrolling on the Activity Sessions page not working when the pointer is over the side margins outside the centered list.
  [#200951](https://github.com/openclaw/openclaw/pull/200951).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops internal background completion attempts from bumping old conversations to the top of Activity recency.
  [#200957](https://github.com/openclaw/openclaw/pull/200957).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Refreshes visible read-only shared Gateway transcripts every five seconds so ongoing source conversations stay current without manual reloads.
  [#201076](https://github.com/openclaw/openclaw/pull/201076).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Aligns the context popover's Latest run and Session total rows into one clean table with shared columns and moves token counts into row tooltips so values no longer wrap onto two lines.
  [#201122](https://github.com/openclaw/openclaw/pull/201122).

  Thanks [@obviyus](https://github.com/obviyus).
- Separates chat activity groups more clearly, indents expanded operations inside a subtle rail, and lets long activity lists scroll naturally with the conversation.
  [#201258](https://github.com/openclaw/openclaw/pull/201258).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Displays successful `view_image` inspections as compact thumbnails in chat while keeping full-size viewing and tool details one click away.
  [#201259](https://github.com/openclaw/openclaw/pull/201259).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Combines file edits and writes into a single changed-files summary in collapsed chat activity titles while keeping individual steps visible when expanded.
  [#201261](https://github.com/openclaw/openclaw/pull/201261).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shortens image inspection rows in chat transcripts to show only the action label without appending the filename.
  The full file path remains available inside the expanded row details.

  [#201375](https://github.com/openclaw/openclaw/pull/201375).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Groups consecutive image inspections in chat into a single Viewed N images disclosure with compact previews together.
  Each image still opens normally, original call details remain accessible, and single-image calls keep the Viewed image label.

  [#201435](https://github.com/openclaw/openclaw/pull/201435).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the Activity feed jumping away from the session you are reading when live updates arrive for older rows.
  Row titles, statuses, and recaps still update in place, and the feed resumes newest-first ordering automatically when you scroll back to the top.

  [#201448](https://github.com/openclaw/openclaw/pull/201448).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes Session files omitting earlier attachments in long conversations until you scroll back through chat history, and shows new uploads while the Files panel stays open.
  [#201458](https://github.com/openclaw/openclaw/pull/201458).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes new empty chats and Template setup conversations flashing message-loading placeholder bubbles when no saved messages exist.
  [#201495](https://github.com/openclaw/openclaw/pull/201495).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Claude CLI pre-tool notes appearing as ordinary replies in Control UI chat instead of progress updates.
  [#202119](https://github.com/openclaw/openclaw/pull/202119).

  Thanks [@alfredjbclaw](https://github.com/alfredjbclaw).
- Removes the duplicate inline Swarm progress block in web chat while keeping worker status in the Subagents panel and turn activity.
  [#202217](https://github.com/openclaw/openclaw/pull/202217).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops unavailable Canvas widgets in older chats from repeatedly refiring failed reads and scanning transcripts on every new chat event.
  [#202220](https://github.com/openclaw/openclaw/pull/202220).

  Thanks [@steipete](https://github.com/steipete).
- Matches chat reaction tabs to their message bubble color at rest instead of rendering them darker.
  [#202259](https://github.com/openclaw/openclaw/pull/202259).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Unifies the styling of composer status notices such as read-only permissions, blocked goals, microphone errors, and fallback or unavailable model banners.
  [#202262](https://github.com/openclaw/openclaw/pull/202262).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps visible chat rows aligned when expanding or loading earlier content measures a row above the viewport before your first scroll.
  [#202348](https://github.com/openclaw/openclaw/pull/202348).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops linking file paths in settled chat replies when the Gateway confirms the file is missing on the host, displaying them as plain text instead of broken links that fail in the Files panel.
  Confirmed local files remain clickable, and remote or cloud paths stay clickable when availability cannot be verified locally.

  [#202534](https://github.com/openclaw/openclaw/pull/202534).

  Thanks [@jalehman](https://github.com/jalehman).
- Hides internal GitHub publication system records from Activity > Sessions, search results, people counts, and the activity chart while keeping PR links on the original conversation.
  [#203199](https://github.com/openclaw/openclaw/pull/203199).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Simplifies mixed tool activity summaries in chat and adds clearer visual separation between subagent launch or completion milestones and neighboring tool groups.
  [#203243](https://github.com/openclaw/openclaw/pull/203243).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns Activity search, charts, tabs, and people filter labels with the page margins on phones.
  [#203260](https://github.com/openclaw/openclaw/pull/203260).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps each named subagent's avatar and color on its completion line in chat instead of switching to a generic robot icon.
  [#203272](https://github.com/openclaw/openclaw/pull/203272).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes earlier answered questions and observer notices from the chat view immediately after `/reset` instead of keeping them above the reset divider until reload.
  [#203274](https://github.com/openclaw/openclaw/pull/203274).

  Thanks [@jipeng6036-del](https://github.com/jipeng6036-del).
- Keeps launched agent names and remaining counts readable when a chat pane narrows or is viewed on a phone.
  [#203275](https://github.com/openclaw/openclaw/pull/203275).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates the active subagent wait indicator to read Waiting for subagents instead of Wait for subagents.
  [#203300](https://github.com/openclaw/openclaw/pull/203300).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Cleans up the OpenClaw tool icon silhouette in chat tool rows by removing overlapping interior lines.
  [#203376](https://github.com/openclaw/openclaw/pull/203376).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen).
- Stops brand-new chats from polling session processes before the session exists, eliminating spurious forbidden errors in Gateway logs.
  [#203462](https://github.com/openclaw/openclaw/pull/203462).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes still HEIC and HEIF photo uploads showing as Unavailable in Control UI chat previews on macOS Gateways using built-in `sips`.
  [#203585](https://github.com/openclaw/openclaw/pull/203585).

  Thanks [@brianmcguire](https://github.com/brianmcguire).
- Removes the transient Preparing a tool call status label so chat stays on its normal working indicator until a tool actually starts.
  [#203610](https://github.com/openclaw/openclaw/pull/203610).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes stray horizontal dividers above the first visible block in the desktop chat Details panel.
  [#203612](https://github.com/openclaw/openclaw/pull/203612).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops double-clicking the empty space between chat messages from selecting an invisible newline strip in WebKit.
  [#203613](https://github.com/openclaw/openclaw/pull/203613).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski) and [@jalehman](https://github.com/jalehman).
- Labels tied busiest days only once in the 30-day Activity chart so neighboring peak counts no longer run together on phones.
  [#203633](https://github.com/openclaw/openclaw/pull/203633).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops the desktop Details panel from scrolling sideways when rows overflow, keeping vertical scrolling and row actions intact on web and macOS.
  [#203652](https://github.com/openclaw/openclaw/pull/203652).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Starts inline playback of compatible QuickTime MOV attachments faster in chat by remuxing compatible streams directly instead of re-encoding the entire clip.
  [#203688](https://github.com/openclaw/openclaw/pull/203688).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps successful GitHub pull request publication receipts under Details rather than inserting duplicate assistant messages into chat, while keeping failure and confirmation notices in the transcript.
  [#203689](https://github.com/openclaw/openclaw/pull/203689).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Matches inline attachment Download button styling to the neutral Open button instead of inheriting chat link accent colors.
  [#203692](https://github.com/openclaw/openclaw/pull/203692).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Recovers the Details and Processes panels automatically after a queued session access change restores permission instead of staying stuck on an access warning.
  [#203695](https://github.com/openclaw/openclaw/pull/203695).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stacks token savings cleanly below Context compacted in narrow chat panes instead of wrapping them into cramped side-by-side columns.
  [#203698](https://github.com/openclaw/openclaw/pull/203698).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes legacy pull request and saved task progress cards from above the Home sidebar composer to leave more room for the conversation.
  Pull requests and saved task progress remain available in Details on the full Home page.

  [#203699](https://github.com/openclaw/openclaw/pull/203699).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps session Details visible alongside the Home sidebar on desktop when both fit and shows a clear empty state when a session has no details to display.
  [#203701](https://github.com/openclaw/openclaw/pull/203701).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Improves chat attachment card layouts by capping desktop width at 400 px and using wrapped filenames with icon actions on phones so buttons no longer crowd out filenames.
  [#203711](https://github.com/openclaw/openclaw/pull/203711).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the selected filename and Remove button on one line in mobile file-question cards so Submit and Skip remain visible on screen.
  [#203811](https://github.com/openclaw/openclaw/pull/203811).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the opening user request at the top of a new chat when a resumed run updates, instead of briefly showing tool activity above your message.
  [#203929](https://github.com/openclaw/openclaw/pull/203929).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Explains clearly why an oversized video cannot be sent and lets you choose to compress a copy or remove it, rather than leaving the composer stuck on Reading attachment.
  Compressing leaves the original file unchanged and waits for you to send the message.

  [#203930](https://github.com/openclaw/openclaw/pull/203930).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows a single Context compacted divider with token savings after compaction instead of rendering a second bare divider below it.
  [#204029](https://github.com/openclaw/openclaw/pull/204029).

  Thanks [@obviyus](https://github.com/obviyus).
- Attaches files dropped anywhere in chat, including over inline widgets, HTML previews, and PDF previews.
  [#204088](https://github.com/openclaw/openclaw/pull/204088).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes scrolling upward through loaded chat history snapping back when an earlier message row remeasures.
  [#204153](https://github.com/openclaw/openclaw/pull/204153).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes older chat messages failing to load at the top of a long conversation on narrow WebKit viewports when measured message rows shift.
  [#204216](https://github.com/openclaw/openclaw/pull/204216).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes scrolling to the top of a chat in Safari jumping back down and delaying older history loading.
  [#204220](https://github.com/openclaw/openclaw/pull/204220).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes pressing Home in a long chat on WebKit stopping partway up the transcript before older history loads.
  [#204416](https://github.com/openclaw/openclaw/pull/204416).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes older chat history failing to load after pressing Home on WebKit by routing all scroll-edge history checks through a single owner.
  [#204600](https://github.com/openclaw/openclaw/pull/204600).

  Thanks [@obviyus](https://github.com/obviyus).
- Broadcasts preflight compaction notices live during ordinary chat turns rather than only on slash-command turns.
  [#204617](https://github.com/openclaw/openclaw/pull/204617).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes stray backticks from method names in Conversation Versions and session previews when adjacent inline code spans follow a link.
  [#204950](https://github.com/openclaw/openclaw/pull/204950).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes clicks on HTML file preview controls in chat failing to open the preview under HiDPI display scaling by giving the side-panel resize handle its own gutter.
  [#205259](https://github.com/openclaw/openclaw/pull/205259).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes downloading a chat or copying Markdown replacing messages larger than 128 KiB with a placeholder instead of exporting their full text.
  [#205261](https://github.com/openclaw/openclaw/pull/205261).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes completed tool results disappearing when you reopen a long chat and page back through earlier messages.
  [#205278](https://github.com/openclaw/openclaw/pull/205278).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps inline Canvas cards in open chats rendering and interactive after their sandbox iframe reloads without requiring a page refresh.
  [#205428](https://github.com/openclaw/openclaw/pull/205428).

  Thanks [@TheAngryPit](https://github.com/TheAngryPit) and [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes your reading position in chat shifting upward when you hide and show tool calls above the message you are reading.
  [#205477](https://github.com/openclaw/openclaw/pull/205477).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Restores the Latest button after you jump far back to a reply's original message so you can return to the bottom of the chat once the highlight fades.
  [#205493](https://github.com/openclaw/openclaw/pull/205493).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Allows explicit chat forks on the built-in OpenClaw API runner to succeed even when the parent transcript exceeds the child model's single-request input limit, keeping the full searchable history.
  This does not raise model context caps or change automatic, subagent, or native-runtime fork admission.

  [#205671](https://github.com/openclaw/openclaw/pull/205671).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Fixes Control UI showing a red Not sent error card in chat history for local documents that the channel had already delivered and confirmed with a message ID.
  [#205932](https://github.com/openclaw/openclaw/pull/205932).

  Thanks [@RaphLorr](https://github.com/RaphLorr).
- Fixes the Environment Changes row in the chat Details sidebar flickering out of view after every agent turn while uncommitted file totals refresh.
  [#206720](https://github.com/openclaw/openclaw/pull/206720).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes a visible handoff in an open chat jumping below newer user turns and replies when those saved messages arrive from another client.
  [#206857](https://github.com/openclaw/openclaw/pull/206857).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes premature synchronous layout reads when opening chats by waiting for the virtualizer scroll viewport to attach before measuring transcript rows.
  [#207043](https://github.com/openclaw/openclaw/pull/207043).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Clears the selected progress card immediately from Details and the chat indicator when you choose Clear saved progress for everyone, restoring it with an error if the request fails.
  [#207126](https://github.com/openclaw/openclaw/pull/207126).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Preserves newer user scroll movements after older chat messages finish loading instead of undoing your scroll one frame later.
  [#207160](https://github.com/openclaw/openclaw/pull/207160).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Hides Claude Code's internal compaction continuation summary from the Control UI chat transcript while still passing the continuation context to Claude.
  [#207234](https://github.com/openclaw/openclaw/pull/207234).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps your reading position in place when hiding or showing tool calls in chat history, including on mobile screens.
  [#207454](https://github.com/openclaw/openclaw/pull/207454).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the sharing control and avatars shifting during reconnects and keeps the session Details panel accessible while chat history is still loading.
  [#208444](https://github.com/openclaw/openclaw/pull/208444).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes clicking Show in chat for an attachment in Files leaving the original message hidden when a transcript search is active, clearing the filter to reveal the source message.
  [#208498](https://github.com/openclaw/openclaw/pull/208498).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes automatic Side chat requests and observer digests routing to the agent's primary provider instead of the provider pinned to the current chat session.
  [#208568](https://github.com/openclaw/openclaw/pull/208568).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Dashboards, People, Meetings, and Lobsterdex


- Fixes scrolling issues in iPad dashboard side panels and stops expanded Auto widgets from overlapping during drag or resize previews.
  [#196797](https://github.com/openclaw/openclaw/pull/196797).

  Thanks [@PollyBot13](https://github.com/PollyBot13).
- Adds the Clawnadian as a new rare visitor in the Control UI Lobsterdex.
  Saved discoveries stay intact. Completed collections lose their golden trim until the new visitor is found.

  [#199443](https://github.com/openclaw/openclaw/pull/199443).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Adds the Clawlombian as a new rare visitor in the Control UI Lobsterdex.
  [#199458](https://github.com/openclaw/openclaw/pull/199458).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Adds Santa Claws as a new rare visitor in the Control UI Lobsterdex.
  [#199470](https://github.com/openclaw/openclaw/pull/199470).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps portal close errors attached to the portal that failed instead of showing them on another portal preview you switch to.
  [#199496](https://github.com/openclaw/openclaw/pull/199496).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Opens Workboard boards from dashboard widgets inside the running Control UI instead of triggering a full page reload that discards sidebar state.
  Modified clicks and middle-click still open in a new tab.

  [#199922](https://github.com/openclaw/openclaw/pull/199922).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes restart continuations refusing to update pinned widgets when no browser is connected, and lets Gateway startup retry transient owner-exit observations safely.
  [#200334](https://github.com/openclaw/openclaw/pull/200334).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes People cards flashing an empty-sessions message while recent sessions are still loading, showing a single loading skeleton instead.
  [#202222](https://github.com/openclaw/openclaw/pull/202222).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes clicking Sessions while People Activity is still loading leaving you stranded on the Activity view.
  [#202425](https://github.com/openclaw/openclaw/pull/202425).
- Aligns Lobsterdex card descriptions and first-visit dates across neighboring cards in a row.
  [#203267](https://github.com/openclaw/openclaw/pull/203267).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns Dashboard search with the saved gallery cards on phones and stops the field from shifting when its clear button appears.
  [#203279](https://github.com/openclaw/openclaw/pull/203279).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Gives the standalone Portals list and app preview the full page width on phones.
  [#203290](https://github.com/openclaw/openclaw/pull/203290).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Hides internal GitHub publication helper sessions from People sidebar cards so cards show real conversations.
  [#203318](https://github.com/openclaw/openclaw/pull/203318).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fits the keyboard focus outline tightly around the meeting title instead of stretching across the empty column.
  [#203332](https://github.com/openclaw/openclaw/pull/203332).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows the full keyboard focus ring around the Display button in the dashboard gallery on phones.
  [#203336](https://github.com/openclaw/openclaw/pull/203336).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes the Copy link icon from Lobsterdex cards while keeping existing shared card URLs working.
  [#203355](https://github.com/openclaw/openclaw/pull/203355).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Scales dashboard preview error text with your chosen reading size and keeps the error cause readable inside gallery cards.
  [#203617](https://github.com/openclaw/openclaw/pull/203617).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows localized reload guidance that fits inside dashboard gallery cards when the preview renderer fails to load instead of showing a technical file URL.
  [#203618](https://github.com/openclaw/openclaw/pull/203618).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Wraps long configuration paths inside Custodian Recent changes cards so the Send button stays reachable on phones.
  [#203660](https://github.com/openclaw/openclaw/pull/203660).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Places Close dashboard on its own row above focused dashboard widgets so tapping the first widget options menu no longer closes the dashboard.
  [#203663](https://github.com/openclaw/openclaw/pull/203663).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the Lobsterdex visit count beside its description on phones when visits reach double digits so the first row of cards does not shift down.
  [#203672](https://github.com/openclaw/openclaw/pull/203672).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps unavailable GitHub Checks notices compact in Link Reader on WebKit instead of stretching the fallback icon across the panel.
  [#203679](https://github.com/openclaw/openclaw/pull/203679).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Opens internal dashboard and settings links clicked inside chat replies without reloading the Control UI or dropping the active Gateway connection.
  Browser Back returns to the conversation, and external or modified clicks keep normal browser behavior.

  [#203949](https://github.com/openclaw/openclaw/pull/203949).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes pasting a Meetings search containing emoji or reopening a saved filter URL clipping the end of the query and returning mismatched meetings.
  [#205686](https://github.com/openclaw/openclaw/pull/205686).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes overlapping meeting speech appearing out of order in saved notes, the Meetings transcript view, and Markdown downloads when a shorter reply finishes transcribing first.
  [#206242](https://github.com/openclaw/openclaw/pull/206242).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps dragged or resized dashboard widgets in their new position while saving instead of snapping them back until the Gateway responds, restoring the saved layout with an error if the save fails.
  [#207112](https://github.com/openclaw/openclaw/pull/207112).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Applies keyboard widget moves with Alt+Arrow and menu size changes on session dashboards immediately while saving, keeping focus on the moved card and reverting if the Gateway refuses the change.
  [#207137](https://github.com/openclaw/openclaw/pull/207137).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Lets you save automations immediately after pairing a new browser via `openclaw dashboard` without reloading the page first.
  [#207750](https://github.com/openclaw/openclaw/pull/207750).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Models catalog and picker


- Fixes Chat showing an unconfigured default model and sending doomed requests when no model is connected, guiding you to model setup while preserving your unsent draft.
  [#200329](https://github.com/openclaw/openclaw/pull/200329).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Replaces the empty model picker with a direct Set up a model button in the composer when the model list finishes loading with no available models.
  [#200640](https://github.com/openclaw/openclaw/pull/200640).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the Favorites category in the model picker showing an outlined star instead of a filled star.
  [#200730](https://github.com/openclaw/openclaw/pull/200730).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes hovering a favorite star in the model picker drawing a second rounded background on top of the highlighted model row.
  [#200844](https://github.com/openclaw/openclaw/pull/200844).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes the Models page showing a green Ready badge after an API-key access check fails so failed or partial checks appear in the collapsed provider summary.
  [#200857](https://github.com/openclaw/openclaw/pull/200857).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@sallyom](https://github.com/sallyom).
- Adds drag-and-drop and keyboard (`Alt+Up`/`Alt+Down`) reordering for starred models in the Control UI Favorites list, with the order preserved across reloads.
  [#201141](https://github.com/openclaw/openclaw/pull/201141).

  Thanks [@jacobtomlinson](https://github.com/jacobtomlinson).
- Preloads saved accounts as soon as you open the model picker instead of waiting until you open the Account menu, with automatic pagination and a Retry option if loading fails.
  [#201169](https://github.com/openclaw/openclaw/pull/201169).

  Thanks [@jesse-merhi](https://github.com/jesse-merhi).
- Fixes Remove provider in Settings -> Models so it removes the selected Gateway provider configuration even when the provider is offline or has no stored credentials, such as local Ollama.
  [#201317](https://github.com/openclaw/openclaw/pull/201317).

  Thanks [@jesse-merhi](https://github.com/jesse-merhi).
- Restores provider brand colors for model icons in the model picker Favorites and Search views.
  [#201892](https://github.com/openclaw/openclaw/pull/201892).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the chat model picker reopening on the active model's provider tab instead of Favorites when Favorites was the tab you last used.
  [#202770](https://github.com/openclaw/openclaw/pull/202770).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps provider choices aligned inside the model setup dialog and aligns the first-run setup heading with its form.
  [#203298](https://github.com/openclaw/openclaw/pull/203298).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Redesigns Settings Models around an inline Connect a provider catalog so new users can pick and sign in to popular providers immediately instead of facing empty setup cards and a long modal.
  [#203485](https://github.com/openclaw/openclaw/pull/203485).

  Thanks [@obviyus](https://github.com/obviyus).
- Displays the friendly model name immediately when switching chats instead of briefly flashing a raw provider-qualified ID while the model list loads.
  [#203971](https://github.com/openclaw/openclaw/pull/203971).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps OpenAI account names, quota rows, and Credits aligned while account limits load independently in Settings.
  Replaces repeated per-account loading announcements with a single quiet loading status and keeps existing readings visible during refresh.

  [#204264](https://github.com/openclaw/openclaw/pull/204264).

  Thanks [@jesse-merhi](https://github.com/jesse-merhi).
- Replaces the separate Daybreak Blue and Red choices with a single on/off toggle that follows the chat's OpenAI model and adapts automatically when you switch models.
  Cyber models lock the toggle on for Daybreak Red, and turning the toggle on repairs chats that stored an incompatible Daybreak setting.

  [#204302](https://github.com/openclaw/openclaw/pull/204302).

  Thanks [@steipete](https://github.com/steipete).
- Shows the Daybreak toggle in Chat and New Session only for models and runtimes that support it, clearing or adapting stale saved choices when you switch models.
  [#204545](https://github.com/openclaw/openclaw/pull/204545).

  Thanks [@steipete](https://github.com/steipete).
- Fixes clicks on the remove button for agent fallback models being missed on narrow screens when long model names expand on press.
  [#205191](https://github.com/openclaw/openclaw/pull/205191).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes open Control UI model pickers issuing duplicate `models.list` requests or applying stale choices while provider discovery settles.
  [#205391](https://github.com/openclaw/openclaw/pull/205391).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes an idle Control UI tab relisting models in a tight loop when multiple agents share an OAuth sign-in whose token refreshed or came from another agent.
  [#206122](https://github.com/openclaw/openclaw/pull/206122).

  Thanks [@DonnieFi](https://github.com/DonnieFi) and [@obviyus](https://github.com/obviyus).
- Fixes Control UI chat model pickers triggering forbidden-scope errors by skipping model-account listing for users who lack `operator.read`.
  [#206342](https://github.com/openclaw/openclaw/pull/206342).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps the current chat or new-session agent selected when you click Set up a model so provider sign-ins target the right agent instead of switching to another one.
  [#208090](https://github.com/openclaw/openclaw/pull/208090).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes dragging a provider icon in the Control UI model picker ending early before you can drop it into a new order.
  Reordering providers in Chat and New session keeps your selected model unchanged and saves the order in your browser.

  [#208742](https://github.com/openclaw/openclaw/pull/208742).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes provider drag-and-drop reordering canceling immediately in WebKitGTK browsers inside the Control UI model picker.
  Dragging a provider to another slot now saves its new order without changing the selected model.

  [#208768](https://github.com/openclaw/openclaw/pull/208768).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops the automations editor and agent overview from showing a red error banner when one background provider refresh fails while models are still available.
  The Models page continues to name any failing provider, and real catalog outages with no remaining models still surface an error.

  [#208961](https://github.com/openclaw/openclaw/pull/208961).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps the provider you selected in the chat model picker when opening provider setup to connect credentials.
  [`655d766086`](https://github.com/openclaw/openclaw/commit/655d766086d9dffe7430ecdb362b283c7a04dad1).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).



##### Navigation, sidebars, and sessions


- Shows each registered project's own icon in the New Session project picker instead of a generic placeholder.
  [#197607](https://github.com/openclaw/openclaw/pull/197607).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows each checkout path or project ID in the New Session workspace picker when multiple checkouts of the same repository share a name, and shows the checkout path on hover for workspaces without a repository label.
  [#197676](https://github.com/openclaw/openclaw/pull/197676).

  Thanks [@TheAngryPit](https://github.com/TheAngryPit) and [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the New Session worktree branch picker ignoring typed search text and showing only the first eight branches.
  [#199432](https://github.com/openclaw/openclaw/pull/199432).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds icons for every Control UI navigation section and fills the active section's icon across core and bundled plugin pages.
  [#199822](https://github.com/openclaw/openclaw/pull/199822).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Renames the Plugins hub to Customize, brings Plugins, Skills, Skill workshop, and Templates together under it, and removes Apps from the Pages catalog.
  [#199823](https://github.com/openclaw/openclaw/pull/199823).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Reworks the Control UI side rail around the agent avatar as the Sessions entry, moves New session into the Sessions header, places Search above Home, and defaults rail pins to Automations, Customize, and Usage.
  [#199824](https://github.com/openclaw/openclaw/pull/199824).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Gives Dashboards, People, Automations, and Customize their own dedicated sidebars alongside a rail menu for additional pages.
  [#199825](https://github.com/openclaw/openclaw/pull/199825).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Lets you hover any rail section while the sidebar is closed to peek at its list without opening the full sidebar.
  [#199826](https://github.com/openclaw/openclaw/pull/199826).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Renames the Users section to People, places Remote access (OpenClaw ID) under Activity, and separates the people list under a clear heading.
  [#199830](https://github.com/openclaw/openclaw/pull/199830).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Hides the sidebar automatically on pages without their own list such as Usage and Knowledge, keeps the pages menu active only while open, and removes the brief list flash when opening Automations and Dashboards.
  [#199831](https://github.com/openclaw/openclaw/pull/199831).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows Plugins, Skills, Skill workshop, and Templates in the Customize sidebar and lets Skills open a specific installed skill from a `?skill=` link.
  [#199832](https://github.com/openclaw/openclaw/pull/199832).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Gives Systems its own sidebar header instead of showing the Sessions header and lets clicking the agent avatar return to your last session.
  [#199833](https://github.com/openclaw/openclaw/pull/199833).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Polishes rail and sidebar navigation by highlighting active pages in the pages menu, aligning mobile People headers with desktop, preserving focus on Plugins and Skills, and clearing stale Dashboards sidebars when opening a chat.
  [#200011](https://github.com/openclaw/openclaw/pull/200011).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Gives plugin pages with child items such as Workboard their own sidebar listing each board with pin toggles, keeping the main pages menu concise.
  [#200012](https://github.com/openclaw/openclaw/pull/200012).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Seats the open sidebar on the rail as a rounded panel that follows the active theme's corner scale.
  [#200013](https://github.com/openclaw/openclaw/pull/200013).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Loads additional sessions automatically when you scroll to the end of the flat Other session list under Group by None while keeping the Show more button for keyboard users.
  [#200218](https://github.com/openclaw/openclaw/pull/200218).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops read-only users from seeing misleading write-access warnings when hovering or focusing sidebar group names.
  [#200286](https://github.com/openclaw/openclaw/pull/200286).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Ranks matching settings and commands above sessions in Cmd+K, orders matching sessions newest first, and includes archived sessions in search results.
  [#200301](https://github.com/openclaw/openclaw/pull/200301).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes internal `github_publish` bookkeeping records appearing as child conversations and inflating child counts in the sidebar.
  Turning on Show system sessions still reveals these records with a friendly name.

  [#200416](https://github.com/openclaw/openclaw/pull/200416).

  Thanks [@joshavant](https://github.com/joshavant).
- Fixes failed project repository setup showing only a generic error in chat and reopened history, surfacing the actionable checkout or GitHub HTTP 403 access-denied explanation instead.
  [#200493](https://github.com/openclaw/openclaw/pull/200493).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps the rename dialog open with your draft when pressing Enter to confirm an IME composition in Chinese, Japanese, or Korean instead of submitting half-typed text.
  A deliberate Enter after composition ends or clicking Save still applies the rename.

  [#200515](https://github.com/openclaw/openclaw/pull/200515).

  Thanks [@Yuaneen](https://github.com/Yuaneen).
- Fixes dragging an image onto the New Session composer highlighting the context tray underneath instead of the message box.
  [#200758](https://github.com/openclaw/openclaw/pull/200758).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes the Set up a model button leaving an awkward blank gap beside Dictate on mobile screens.
  [#200814](https://github.com/openclaw/openclaw/pull/200814).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes expanded child sessions overlapping the next session row in the sidebar, especially with enlarged text.
  [#200853](https://github.com/openclaw/openclaw/pull/200853).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen).
- Fixes saving a label or model on a newly configured agent's first session failing with a session-authorization error when that save creates the agent's session database.
  [#201022](https://github.com/openclaw/openclaw/pull/201022).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes the Control UI sidebar staying stuck on People after using Browser Back or navigating rapidly back to Sessions.
  [#201038](https://github.com/openclaw/openclaw/pull/201038).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops the New Session composer from jumping vertically and flashing generic machine, folder, and model labels while initial workspace data loads on desktop and mobile.
  [#201165](https://github.com/openclaw/openclaw/pull/201165).

  Thanks [@jesse-merhi](https://github.com/jesse-merhi).
- Keeps your submitted first message visible during the handoff from New Session into chat and smooths the desktop Details panel entrance so it no longer flashes empty or jumps in size.
  [#201177](https://github.com/openclaw/openclaw/pull/201177).

  Thanks [@jesse-merhi](https://github.com/jesse-merhi).
- Stops the New Session checkout selector from flashing Current checkout before project eligibility finishes loading and reserves the row on mobile to prevent layout shifts.
  [#201179](https://github.com/openclaw/openclaw/pull/201179).

  Thanks [@jesse-merhi](https://github.com/jesse-merhi).
- Removes the generic placeholder hint beneath the agent name on New Session when the agent has no custom description.
  [#201187](https://github.com/openclaw/openclaw/pull/201187).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps My sessions, owner filters, and sidebar pins scoped to the selected agent instead of showing conversations from other agents.
  [#201207](https://github.com/openclaw/openclaw/pull/201207).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds a dedicated Sessions icon to the Control UI side rail and makes the agent avatar always open the agent picker in one click from any page.
  [#201208](https://github.com/openclaw/openclaw/pull/201208).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows installed plugins and enabled bundled feature plugins directly in an Installed section of the Customize sidebar, and opens their settings in Settings.
  [#201220](https://github.com/openclaw/openclaw/pull/201220).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes `Cmd+K` search showing a misleading archived-sessions notice instead of the standard empty state when a search finds no matches.
  [#201319](https://github.com/openclaw/openclaw/pull/201319).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Improves the new-worktree branch picker with a wider layout, recent-first commit ordering, and compact mobile positioning that accounts for the on-screen keyboard.
  The default and current branch stay at the top, prefix matches rank first when typing, and hovering a truncated row reveals the full branch name.

  [#201378](https://github.com/openclaw/openclaw/pull/201378).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the New session Recent project picker to at most five entries and excludes temporary worktrees created for agent-spawned helper sessions.
  [#201403](https://github.com/openclaw/openclaw/pull/201403).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes the mismatched hover box behind sidebar group header actions so all group buttons brighten consistently on hover.
  [#201612](https://github.com/openclaw/openclaw/pull/201612).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Moves chevrons beside their device, workspace, and checkout labels on narrow mobile screens in New Session while keeping full-width tap targets.
  [#201823](https://github.com/openclaw/openclaw/pull/201823).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Lets you open command palette session, message, and page results in a new browser tab with middle-click, Cmd+click on macOS, or Ctrl+click on Windows and Linux.
  [#201882](https://github.com/openclaw/openclaw/pull/201882).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps unrelated pinned conversations visible and in place when you switch a shared chat to Draft.
  [#201895](https://github.com/openclaw/openclaw/pull/201895).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds **Archive all** to shared sidebar group menus so you can archive every conversation in a group at once, including nested and unloaded sessions, with confirmation and Undo.
  [#201925](https://github.com/openclaw/openclaw/pull/201925).

  Thanks [@jacobtomlinson](https://github.com/jacobtomlinson).
- Reduces unnecessary sidebar invalidation work during streaming session updates.
  [#202135](https://github.com/openclaw/openclaw/pull/202135).

  Thanks [@steipete](https://github.com/steipete).
- Keeps the workspace top and bottom corners rounded next to the icon rail when the desktop sidebar is collapsed.
  [#202247](https://github.com/openclaw/openclaw/pull/202247).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes tapping Automations, Customize, Workboard, or Systems in the mobile web sidebar closing the drawer before you can browse the section.
  [#202256](https://github.com/openclaw/openclaw/pull/202256).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Matches the Dashboard icon color in the mobile chat header to the other neutral header controls.
  [#202295](https://github.com/openclaw/openclaw/pull/202295).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Lets you move an existing conversation from the default workspace into a registered project by asking in chat or choosing Move to project in the conversation menu, keeping your message history and copying matching local file changes.
  The original checkout stays in place, and the Gateway prevents moving the same conversation a second time.

  [#202306](https://github.com/openclaw/openclaw/pull/202306).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the top of the `/` command picker being cut off in the New Session composer on web and macOS, keeping the first command visible and scrolling longer lists inside the picker.
  [#202325](https://github.com/openclaw/openclaw/pull/202325).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes picking another agent from the sidebar while the Gateway is reconnecting opening Settings instead of the selected agent's chat.
  [#202680](https://github.com/openclaw/openclaw/pull/202680).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes the resting border and shadow around the settings gear icon on Plugins, Skills, and Skill Workshop pages.
  [#202736](https://github.com/openclaw/openclaw/pull/202736).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski) and [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes UI preference and other presentation-only config saves causing connected conversations to refetch unrelated model, member, and session data.
  [#202764](https://github.com/openclaw/openclaw/pull/202764).

  Thanks [@steipete](https://github.com/steipete).
- Stops hovering or focusing the sidebar profile avatar from covering the chat composer with account and build details while connected.
  [#202768](https://github.com/openclaw/openclaw/pull/202768).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Reduces Gateway main-thread work during streaming bursts by reusing unchanged child-activity entries for unrelated session sidebar rows.
  [#202883](https://github.com/openclaw/openclaw/pull/202883).

  Thanks [@steipete](https://github.com/steipete).
- Fixes brand-new main chats showing a false session process access error and logging forbidden read errors before the first message creates the session row.
  [#203126](https://github.com/openclaw/openclaw/pull/203126).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps nested child chats looking and behaving like normal indented session rows without flashing a green check badge, blank loading rows, or title resets.
  [#203183](https://github.com/openclaw/openclaw/pull/203183).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes neighboring chats briefly overlapping or leaving a blank gap when expanding or collapsing a sidebar group at larger text sizes.
  [#203188](https://github.com/openclaw/openclaw/pull/203188).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes pinned agent cards in the session sidebar staying stuck on "No agent reply yet" after the latest reply arrives.
  [#203192](https://github.com/openclaw/openclaw/pull/203192).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Retires personal sidebar sections by removing Add to section and New section while keeping conversations in their original groups alongside pins and rail shortcuts.
  [#203207](https://github.com/openclaw/openclaw/pull/203207).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes installed plugin icons in the Customize sidebar briefly flashing back to a loading tile whenever another plugin updates.
  [#203214](https://github.com/openclaw/openclaw/pull/203214).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops the People sidebar list from jumping down and back during background profile refreshes by removing the temporary loading banner above Activity.
  [#203216](https://github.com/openclaw/openclaw/pull/203216).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps background sidebar activity from stealing focus and prematurely saving an unfinished session name while you rename a chat.
  [#203223](https://github.com/openclaw/openclaw/pull/203223).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes project search shifting left on phones and aligns the Absolute path on device label with its input field in New Session.
  [#203259](https://github.com/openclaw/openclaw/pull/203259).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns selected-session counts and expanded session details with session names on phones.
  [#203265](https://github.com/openclaw/openclaw/pull/203265).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps selected paired-device folders compact in New Session by showing only the folder name in the workspace picker until you reopen it to edit.
  [#203269](https://github.com/openclaw/openclaw/pull/203269).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Opens the sidebar Pages menu immediately on first click without flashing a loading placeholder.
  [#203281](https://github.com/openclaw/openclaw/pull/203281).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Makes the sidebar divider below the Pages button easier to see in light themes.
  [#203287](https://github.com/openclaw/openclaw/pull/203287).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds a New session button directly above Home in the mobile web rail so you can start a chat from any drawer section.
  [#203301](https://github.com/openclaw/openclaw/pull/203301).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns assignee names beside their avatars in the phone Assign to menu without shifting the current owner's row.
  [#203307](https://github.com/openclaw/openclaw/pull/203307).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns session menu buttons with the New session button in the mobile Sessions drawer.
  [#203312](https://github.com/openclaw/openclaw/pull/203312).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns the Select all checkbox with the session row checkboxes below it on tablets and desktops.
  [#203338](https://github.com/openclaw/openclaw/pull/203338).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Hides Move to cloud from session menus when no cloud profile is available to you.
  [#203363](https://github.com/openclaw/openclaw/pull/203363).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops archiving an offscreen session group from shifting visible rows down in the sidebar.
  [#203368](https://github.com/openclaw/openclaw/pull/203368).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps collapsed session branches closed in the sidebar when background child-session updates arrive.
  [#203407](https://github.com/openclaw/openclaw/pull/203407).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops sidebar session rows from jittering and flashing a child toggle while internal helper tasks refresh.
  [#203430](https://github.com/openclaw/openclaw/pull/203430).

  Thanks [@jalehman](https://github.com/jalehman).
- Removes the misplaced desktop search icon from the mobile sidebar rail on chat pages.
  [#203440](https://github.com/openclaw/openclaw/pull/203440).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Makes active session avatar spinners in the sidebar easier to spot by widening the highlighted arc while preserving reduced-motion behavior.
  [#203643](https://github.com/openclaw/openclaw/pull/203643).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes misleading numeric shortcut hints from saved Gateways in the account menu where pressing those shortcuts did not switch the current window.
  [#203646](https://github.com/openclaw/openclaw/pull/203646).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops browsers from auto-correcting or rewriting text typed in the Command Palette across Search and Quick Compose.
  [#203666](https://github.com/openclaw/openclaw/pull/203666).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Opens new chats from New Session as standalone conversations without an implicit Home parent breadcrumb or automatic reporting back to Home.
  [#203694](https://github.com/openclaw/openclaw/pull/203694).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Scrolls Custodian to the newly offered agent role choices when you select New agent instead of leaving older messages in view.
  If you scroll up to read earlier messages and type a draft, your scroll position stays put.

  [#203731](https://github.com/openclaw/openclaw/pull/203731).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the Send button enabled after switching models in the Cmd+K composer so you can send an existing draft without retyping.
  [#203838](https://github.com/openclaw/openclaw/pull/203838).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes extra empty space inside short branch name chips in New Session so the hover pill fits the branch name.
  [#203852](https://github.com/openclaw/openclaw/pull/203852).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Opens Knowledge and other same-origin plugin links from chat inside the current dashboard instead of reloading the page and forcing a Gateway reconnect.
  [#203918](https://github.com/openclaw/openclaw/pull/203918).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows saved assistant replies immediately when returning to a chat that finished in the background, and removes an extra wait when opening an active chat already tracked by the sidebar.
  [#203938](https://github.com/openclaw/openclaw/pull/203938).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Simplifies the My sessions owner picker in the desktop sidebar to use a single down chevron.
  [#203941](https://github.com/openclaw/openclaw/pull/203941).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes the non-functional expand chevron and child count from pinned Main rows in the sidebar.
  [#203953](https://github.com/openclaw/openclaw/pull/203953).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops hidden subagent coordination turns and failed hidden child runs from marking parent chats as unread.
  [#204143](https://github.com/openclaw/openclaw/pull/204143).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes rich hover cards such as the sidebar build card closing while the pointer is resting on the card edge.
  [#204176](https://github.com/openclaw/openclaw/pull/204176).

  Thanks [@obviyus](https://github.com/obviyus).
- Advances a chat's unread indicator only when a run adds a new visible reply, leaving silent replies and heartbeat acknowledgements unread-free.
  [#204281](https://github.com/openclaw/openclaw/pull/204281).

  Thanks [@obviyus](https://github.com/obviyus).
- Shares a single Gateway read when concurrent UI views request the same session list, avoiding duplicate fetches without serving stale results to mutations.
  [#204668](https://github.com/openclaw/openclaw/pull/204668).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Enables the sidebar New session button as soon as the live Gateway grants creation access, without waiting for cached session rows to finish refreshing.
  Existing-row actions such as pin and archive keep their cached-row guard.

  [#204929](https://github.com/openclaw/openclaw/pull/204929).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes session transcript search previews hiding the matched word in long messages or cutting through the middle of an emoji.
  [#205367](https://github.com/openclaw/openclaw/pull/205367).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes pasting a long query with surrounding spaces into Search chats on the Sessions page silently clipping the final character instead of validating the trimmed query.
  [#205704](https://github.com/openclaw/openclaw/pull/205704).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Updates `uirouter` to 0.1.3 to fix overlapping navigation loads, cache revalidation, and stale component state after router restarts.
  [#205883](https://github.com/openclaw/openclaw/pull/205883).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes the New Session page getting stuck on Retry after an initial render error when the Gateway connects during automatic recovery.
  [#206319](https://github.com/openclaw/openclaw/pull/206319).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes New Session and the command palette staying stuck on a restoring message when your last saved project fails to load, instead prompting you to choose a workspace or retry.
  [#206409](https://github.com/openclaw/openclaw/pull/206409).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps submenu Back and Escape keyboard navigation in order so Back returns focus to the trigger and Escape closes the parent menu, including in right-to-left layouts.
  [#207286](https://github.com/openclaw/openclaw/pull/207286).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes clicking Replying to in an archived chat doing nothing when the original message is older than the currently loaded history, letting you jump to it without unarchiving the conversation.
  [#207991](https://github.com/openclaw/openclaw/pull/207991).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Widens the swipe-right target for opening the Sessions sidebar on Android so you can swipe from ordinary chat text without triggering Android's edge Back gesture.
  [#208037](https://github.com/openclaw/openclaw/pull/208037).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes reselecting the same folder in a session group's defaults silently resetting New worktree back to Current checkout.
  [#208076](https://github.com/openclaw/openclaw/pull/208076).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes off-page pinned chats disappearing from the sidebar for the rest of a session after a single temporary lookup failure, now retrying once to restore them in place.
  [#208266](https://github.com/openclaw/openclaw/pull/208266).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps sidebar branches you opened manually expanded on reload while collapsing branches that were auto-opened for another nested chat.
  Opening a nested chat still reveals its own ancestor path in the sidebar.

  [`3ed39b160c`](https://github.com/openclaw/openclaw/commit/3ed39b160cd72f29aef382dcd3874dadcd8cda69).

  Thanks [@vincentkoc](https://github.com/vincentkoc) and [@RomneyDa](https://github.com/RomneyDa).



##### Plugins, Skills, and Templates catalogs


- Removes stale app-resource results when their supplying MCP server disappears so attachments cannot be labeled with a different server.
  [#199487](https://github.com/openclaw/openclaw/pull/199487).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Improves chat plugin cards to show live installation and MCP browser-connection progress, clearer Installed versus Connected states, and inline cancel or retry controls.
  [#200343](https://github.com/openclaw/openclaw/pull/200343).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Removes the duplicate Loading plugins status line from the Plugins page header so the search bar and category chips do not jump while catalog skeletons load.
  [#201396](https://github.com/openclaw/openclaw/pull/201396).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops Settings > Talk from shifting the Trigger words editor width when Loading, Saving, or Saved status labels appear.
  [#201432](https://github.com/openclaw/openclaw/pull/201432).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows matching loading skeletons across all three Settings > Devices cards while the device list loads instead of flashing misleading empty-state messages.
  [#201439](https://github.com/openclaw/openclaw/pull/201439).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes plugin pages rendering blank when opened via a direct URL or browser reload while the plugin replaces the workspace.
  [#201542](https://github.com/openclaw/openclaw/pull/201542).

  Thanks [@deepujain](https://github.com/deepujain).
- Removes per-file-type icons from the file preview sidebar list so file rows show only filenames while folders keep their folder glyph.
  [#201618](https://github.com/openclaw/openclaw/pull/201618).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Updates Template skill rows across detail pages, inline previews, and pre-publish reviews to use the Skills icon instead of a book icon.
  [#201619](https://github.com/openclaw/openclaw/pull/201619).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes the Security audit info icon on Template and plugin pages so hovering, focusing, or clicking it explains what ClawHub checks instead of triggering a link preview.
  [#201620](https://github.com/openclaw/openclaw/pull/201620).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Adds a Share button beside Settings in the agent menu so you can start turning an agent into a shareable Template in one click.
  Visible when Templates is enabled and your connection can create template drafts; both row actions now brighten on hover without a background box.

  [#201644](https://github.com/openclaw/openclaw/pull/201644).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Updates the Templates page subtitle to describe Templates as ready-made Claws that get the job done.
  [#201650](https://github.com/openclaw/openclaw/pull/201650).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Updates Template workspace file icons so SOUL.md, AGENTS.md, and BOOTSTRAP.md use distinct icons that reflect their roles.
  [#201651](https://github.com/openclaw/openclaw/pull/201651).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Shows plugin display names and icons in Template contents without noisy source or version labels, and keeps the Installed status inline on narrow screens.
  [#201652](https://github.com/openclaw/openclaw/pull/201652).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Refreshes Template overview cards with standalone artwork and a horizontal two-column desktop grid that keeps the Add button aligned on the right.
  [#201656](https://github.com/openclaw/openclaw/pull/201656).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Updates Template category chips with distinct icons tailored to each category.
  [#201659](https://github.com/openclaw/openclaw/pull/201659).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes saving an agent's name, emoji, or avatar showing a red failure error while an earlier plugin reload is waiting, instead showing Saved; waiting to apply.
  [#201680](https://github.com/openclaw/openclaw/pull/201680).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Reorganizes Templates page categories to replace Personal with Household and Entertainment and remove empty Governance, Finance, and People chips.
  [#201718](https://github.com/openclaw/openclaw/pull/201718).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Lets plugin detail pages render immediately while sidebar plugin inventory is still loading, keeping Install disabled until inventory arrives.
  [#201792](https://github.com/openclaw/openclaw/pull/201792).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Shows each template automation schedule in plain words with its time zone and enabled state, and opens the full instructions in a dialog when you click the row.
  [#202011](https://github.com/openclaw/openclaw/pull/202011).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Adds a **Learn more** link to the Agents and Templates guide from the Templates page header.
  [#202051](https://github.com/openclaw/openclaw/pull/202051).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes hovered Workspace files rows in the Publish Template card becoming hard to read in custom dark themes.
  [#202056](https://github.com/openclaw/openclaw/pull/202056).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Makes plugin and skill recommendation cards more compact in chat and places the verified badge closer to the author name.
  [#202057](https://github.com/openclaw/openclaw/pull/202057).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Keeps prepared Template drafts in a compact chat card with a **Preview** file inspector, live submission status polling, **Copy link** on publication, and **Check status** for uncertain submissions.
  [#202060](https://github.com/openclaw/openclaw/pull/202060).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Gives selected filter chips in Templates and Plugins a solid high-contrast fill so they stand out clearly from hovered filters.
  [#202073](https://github.com/openclaw/openclaw/pull/202073).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Shows step-by-step progress as an agent selects skills, plugins, and routines for a new Template and preserves the agent portrait on the private Publish card.
  [#202077](https://github.com/openclaw/openclaw/pull/202077).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Matches category icons for Productivity and Research across the Plugins and Templates catalogs in the Control UI.
  [#202113](https://github.com/openclaw/openclaw/pull/202113).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes adding a template briefly showing the previous agent, a generic composer recipient, and a duplicate greeting, and displays live preparation status while the model prepares a tool call.
  [#202115](https://github.com/openclaw/openclaw/pull/202115).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Expands the full Templates category immediately when you click View all after a recent overview load instead of flashing placeholders for a second fetch.
  [#202120](https://github.com/openclaw/openclaw/pull/202120).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Redesigns the Plugins catalog into compact scannable rows and updates plugin detail pages to a single reading column with a persistent facts rail on the right.
  [#202515](https://github.com/openclaw/openclaw/pull/202515).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates Plugins discovery shelves and category views to show only plugins you have not installed yet, while keeping installed plugins searchable and listed in the sidebar.
  [#202527](https://github.com/openclaw/openclaw/pull/202527).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Redesigns the Skills catalog into compact rows with a dedicated Installed summary line at the top and updates skill details to match the single-column layout and facts rail.
  [#202531](https://github.com/openclaw/openclaw/pull/202531).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Redesigns the Templates catalog into compact rows and updates Template pages to a single-column layout with a facts rail.
  [#202532](https://github.com/openclaw/openclaw/pull/202532).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates Template pages so automation rows expand in place instead of opening a modal and Show more loads the full formatted `SOUL.md` file.
  [#202535](https://github.com/openclaw/openclaw/pull/202535).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates Skill Workshop from a split pane to a start page with dedicated skill and draft detail views.
  [#202537](https://github.com/openclaw/openclaw/pull/202537).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates Skill Workshop to store the open skill or draft in the URL so browser Back, Forward, and page reload keep your place.
  [#202545](https://github.com/openclaw/openclaw/pull/202545).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Loads the skill card as soon as an installed skill opens and replaces the Installed label with the live Enabled switch right after adding a ClawHub skill.
  [#202548](https://github.com/openclaw/openclaw/pull/202548).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds Drafts, History, and Learned skills views to the Skill Workshop start page and opens automatically on whichever view needs attention.
  [#202572](https://github.com/openclaw/openclaw/pull/202572).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Opens skills as dedicated pages with their own shareable URLs instead of modal dialogs over the Skills list.
  [#202581](https://github.com/openclaw/openclaw/pull/202581).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows the publisher's logo on chat install cards when a ClawHub plugin has no package icon of its own.
  [#202631](https://github.com/openclaw/openclaw/pull/202631).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Tightens plugin and skill recommendation cards in chat to a compact layout that stays readable on narrow screens.
  [#202712](https://github.com/openclaw/openclaw/pull/202712).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes stale scroll-edge controls on Skills and Plugins category strips when contents change and displays the installed skills count on the collapsed Installed shelf.
  [#202715](https://github.com/openclaw/openclaw/pull/202715).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Makes plugin publisher artwork larger with softer corners in Plugins catalog rows so entries are easier to recognize while scanning.
  [#202719](https://github.com/openclaw/openclaw/pull/202719).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows a consistent unavailable state in the Plugins catalog when the Gateway disconnects, keeping your search text and filters in place until reconnection.
  [#202723](https://github.com/openclaw/openclaw/pull/202723).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps already-known plugin artwork, title, summary, and publisher visible immediately while opening a plugin detail page instead of replacing them with a full-page loading skeleton.
  [#202725](https://github.com/openclaw/openclaw/pull/202725).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates plugin skill previews on Customize plugin detail pages to open a focused read-only `SKILL.md` dialog instead of a full bundle file browser.
  [#202726](https://github.com/openclaw/openclaw/pull/202726).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski) and [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Stops Template detail pages from flashing raw package IDs before friendly plugin names finish loading.
  [#202737](https://github.com/openclaw/openclaw/pull/202737).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski) and [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Gives Templates without custom artwork distinct muted fallback avatar colors that stay consistent between search results and detail pages.
  [#202738](https://github.com/openclaw/openclaw/pull/202738).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski) and [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fills short Plugins category previews with additional installable plugins from ClawHub when already-installed plugins are hidden.
  [#202743](https://github.com/openclaw/openclaw/pull/202743).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Keeps already-installed plugins visible in the curated Plugins Featured list in their original order, showing Installed instead of hiding them.
  [#202758](https://github.com/openclaw/openclaw/pull/202758).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes the compact Skill Workshop layout hiding its page heading from screen readers and assistive technology.
  [#202784](https://github.com/openclaw/openclaw/pull/202784).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Waits to show the Template draft review card in chat until preparation finishes instead of displaying an unusable card with a disabled Preparing button.
  [#202786](https://github.com/openclaw/openclaw/pull/202786).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Updates the View submission link on pending Template cards to open ClawHub's submission review view instead of the public listing URL.
  [#202791](https://github.com/openclaw/openclaw/pull/202791).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Moves Code Mode and Tool Search out of Labs into Settings > Agents > Agent defaults > Tools, and makes Templates available directly under Customize > Templates without requiring a Labs opt-in.
  [#203096](https://github.com/openclaw/openclaw/pull/203096).

  Thanks [@vincentkoc](https://github.com/vincentkoc), [@fuller-stack-dev](https://github.com/fuller-stack-dev), and [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Keeps long featured template names and publisher labels readable beside the Add button.
  [#203623](https://github.com/openclaw/openclaw/pull/203623).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps Plugins and ClawHub action buttons right below their description in the Apps catalog instead of stretching the card when Chrome setup details expand.
  [#203644](https://github.com/openclaw/openclaw/pull/203644).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows every installed plugin returned by the Gateway in the Customize sidebar instead of capping the list at eight shortcuts, and keeps scroll overflow indicators accurate.
  External plugins remain listed first, followed by bundled plugins, while catalog-only items stay excluded.

  [#205401](https://github.com/openclaw/openclaw/pull/205401).

  Thanks [@TheAngryPit](https://github.com/TheAngryPit).
- Opens the new agent's chat automatically after importing a Template in the Control UI, and offers Retry opening chat if navigation fails so you do not have to reinstall.
  [`337b700f9f`](https://github.com/openclaw/openclaw/commit/337b700f9f09c75c29b0d13a8069e9c0d5867f01).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen) and [@RomneyDa](https://github.com/RomneyDa).



##### Session sharing, sign-in, and Gateway connections


- Fixes the Control UI taking tens of seconds to detect a dead Gateway connection after switching back from another app.
  [#199887](https://github.com/openclaw/openclaw/pull/199887).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Shows the rounded claw QR code by default in the desktop and mobile session sharing panel without requiring a manual toggle.
  [#201257](https://github.com/openclaw/openclaw/pull/201257).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes the expired proxy sign-in dialog behind Cloudflare Access or similar proxies failing to load its own explanation and showing a broken Retry panel instead.
  [#201584](https://github.com/openclaw/openclaw/pull/201584).

  Thanks [@jalehman](https://github.com/jalehman).
- Shows the sign-in dialog when a sign-in proxy or access policy refuses an open Control UI tab reconnect, keeping your conversation and unsent draft in place.
  Sign in from a new tab and select Check again to reconnect and send your draft.

  [#201729](https://github.com/openclaw/openclaw/pull/201729).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Shows "signed out of OpenClaw ID" instead of "removed from this claw" in the Control UI and Gateway logs when a browser signs out of OpenClaw ID.
  Removed members still see "removed from this claw", and signing out keeps membership intact.

  [#201734](https://github.com/openclaw/openclaw/pull/201734).

  Thanks [@jalehman](https://github.com/jalehman).
- Sends remote OpenClaw ID tabs to the signed-out page instead of leaving a blank screen when the claw does not answer a sign-out request in time.
  [#201759](https://github.com/openclaw/openclaw/pull/201759).

  Thanks [@jalehman](https://github.com/jalehman).
- Adds `openclaw id unlink` and **Unlink from OpenClaw ID** in the account menu so you can permanently remove a claw from OpenClaw ID from its own computer while keeping local conversations intact.
  Shows live counts of affected people and devices before unlinking, retires the address permanently, and queues the unlink if Discovery is unreachable.

  [#201779](https://github.com/openclaw/openclaw/pull/201779).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes loading `/chat/<agentId>` directly behind an authenticating proxy showing "Conversation unavailable" before the agent's first message is stored.
  [#201879](https://github.com/openclaw/openclaw/pull/201879).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Fixes incomplete or invalid shared-conversation links opening an unrelated saved chat, showing a localized Page not found panel with a Go to chat button instead.
  [#202399](https://github.com/openclaw/openclaw/pull/202399).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Adds an Open original action to the shared-session menu so you can jump from a shared session directly to that conversation in its source Control UI when the receiver configures the node's Control UI origin.
  [#203044](https://github.com/openclaw/openclaw/pull/203044).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Runs the sidebar Owned by and Involving me filters on the shared-session source before pagination so matching conversations on later pages appear and stay consistent while paging or opening.
  [#203063](https://github.com/openclaw/openclaw/pull/203063).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Aligns wrapped browser approval and code-pairing retry messages cleanly beside the spinner on phones.
  [#203294](https://github.com/openclaw/openclaw/pull/203294).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the full keyboard focus ring visible on Skip for now and Not now in the mobile OpenClaw ID member welcome step.
  [#203315](https://github.com/openclaw/openclaw/pull/203315).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns the Gateway uptime badge beside the machine name in Connection settings and gives host details the full row underneath, including at enlarged text sizes.
  [#203659](https://github.com/openclaw/openclaw/pull/203659).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Preserves chat drafts in the composer if you press Send before the browser finishes its initial Gateway handshake.
  [#204922](https://github.com/openclaw/openclaw/pull/204922).

  Thanks [@jalehman](https://github.com/jalehman) and [@RomneyDa](https://github.com/RomneyDa).
- Updates the Control UI startup and stalled-download recovery screens to use the current navigation rail layout and a consistent Claw theme palette without changing your saved theme.
  [#207967](https://github.com/openclaw/openclaw/pull/207967).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the Control UI session sharing panel freezing after you change someone's access level.
  [`3130417139`](https://github.com/openclaw/openclaw/commit/3130417139fa1c2015f89f378b397b83812c4591).
- Shows accepted suggestions in shared chats as the approver's own message through ordinary chat entry.
  [`f77e890255`](https://github.com/openclaw/openclaw/commit/f77e8902559aa0e591e5df9d26a5802ad5ec9db0).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Settings, appearance, and notifications


- Adds a thinking-default picker directly on each agent's Overview page under Model selection so operators can change or inherit `thinkingDefault` without editing config files.
  [#198399](https://github.com/openclaw/openclaw/pull/198399).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Truncates long sidebar branch names on one line with a full-name tooltip, restores fullscreen and dashboard button styling, subdues inherited Channels settings until edited, and removes redundant override-count and Automations transcript controls.
  [#199111](https://github.com/openclaw/openclaw/pull/199111).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Replaces manual comma-separated agent ID entry in Notification preferences with a searchable agent picker while keeping saved unrecognized IDs intact.
  [#199223](https://github.com/openclaw/openclaw/pull/199223).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds a searchable picker for configured secret-provider aliases in Plugin and Search settings instead of requiring manual typing.
  [#199381](https://github.com/openclaw/openclaw/pull/199381).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Centers the Activity page header and content in the standard 1120px column to match Automations and Sessions.
  [#199834](https://github.com/openclaw/openclaw/pull/199834).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Centers the standalone Portals page in the standard 1120px column to match other wide Control UI pages.
  [#199835](https://github.com/openclaw/openclaw/pull/199835).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Centers the Apps page header, hero, and cards in the standard 1120px column.
  [#200014](https://github.com/openclaw/openclaw/pull/200014).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes saved themes reverting to defaults during native startup or reconnect when switching Gateways.
  [#200220](https://github.com/openclaw/openclaw/pull/200220).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen).
- Updates the Control UI Inbox and Updates settings to show Finishing update when the Gateway is restarting to finish pending plugin updates instead of a misleading Update available notice with no version.
  [#201236](https://github.com/openclaw/openclaw/pull/201236).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Moves the OpenClaw was updated reload banner directly above the composer on desktop and mobile and stops the chat header from falsely saying Reconnecting while a reload is pending.
  [#201303](https://github.com/openclaw/openclaw/pull/201303).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Speeds up cold mentions Inbox loads after reconnecting by halving session-worker requests during target preparation.
  [#201365](https://github.com/openclaw/openclaw/pull/201365).

  Thanks [@steipete](https://github.com/steipete).
- Keeps plugin consent-dialog assets from loading when opening the Skills page.
  [#201504](https://github.com/openclaw/openclaw/pull/201504).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps the security-audit tooltip renderer loaded lazily on the Plugins page so first-visit asset requests stay within budget.
  [#201677](https://github.com/openclaw/openclaw/pull/201677).

  Thanks [@steipete](https://github.com/steipete).
- Fixes open Control UI tabs failing to show the OpenClaw was updated reload banner after a Gateway update replaces the old build's lazy-loaded chunks.
  [#201683](https://github.com/openclaw/openclaw/pull/201683).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Fixes newly created agents greeting you in English after you switch the Control UI language, so the opening greeting and role choices match your selected language immediately.
  Existing conversations are not translated or rewritten.

  [#202112](https://github.com/openclaw/openclaw/pull/202112).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Tightens the Settings sidebar header by combining the title and agent picker onto one row and adds a Preferences heading for Profile, Appearance, and Notifications.
  [#202521](https://github.com/openclaw/openclaw/pull/202521).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes expanded update notices in the Control UI Inbox repeating status inside a clipped nested card, now showing a single wrapping summary with a View update details action.
  [#202617](https://github.com/openclaw/openclaw/pull/202617).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes Settings sidebar links jumping to the wrong route if you click them while Gateway permissions are still loading.
  [#202634](https://github.com/openclaw/openclaw/pull/202634).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes the Control UI Inbox dropping an unacknowledged failed update notice when the Gateway reconnects on a different build.
  [#202678](https://github.com/openclaw/openclaw/pull/202678).

  Thanks [@AyhamJo7](https://github.com/AyhamJo7).
- Clarifies failed update reports when the Gateway has since recovered to the target build by labeling historical checks as Verification at the time of the update.
  [#202692](https://github.com/openclaw/openclaw/pull/202692).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Aligns the Apps directory headings and cards with the page introduction on phones to recover horizontal space.
  [#203262](https://github.com/openclaw/openclaw/pull/203262).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns the first tab label in page tab strips such as Appearance, Worktrees, and Meetings with the heading and introduction above it.
  [#203282](https://github.com/openclaw/openclaw/pull/203282).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns stacked settings headings such as Provider access with their sections on phones.
  [#203291](https://github.com/openclaw/openclaw/pull/203291).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the Infrastructure settings page from shifting sideways when scrolling or keyboard-navigating its tabs on phones.
  [#203295](https://github.com/openclaw/openclaw/pull/203295).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Makes theme background artwork opt-in by defaulting new profiles to None while keeping Theme artwork available under Appearance, Background, Artwork.
  [#203308](https://github.com/openclaw/openclaw/pull/203308).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns text-only choices such as Agent default with icon-bearing choices in flat settings pickers across Channels, Search, and Talk.
  [#203314](https://github.com/openclaw/openclaw/pull/203314).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns the desktop Inbox close button with the notification dismiss buttons below it.
  [#203330](https://github.com/openclaw/openclaw/pull/203330).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns the Archive files storage total with the other session storage totals on phones.
  [#203334](https://github.com/openclaw/openclaw/pull/203334).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows WebUI and desktop app update progress, reconnection, and outcomes in a persistent top-right toast instead of inserting assistant messages into the conversation.
  [#203357](https://github.com/openclaw/openclaw/pull/203357).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fits the keyboard focus outline tightly around the standalone approval status heading instead of stretching across the empty column.
  [#203616](https://github.com/openclaw/openclaw/pull/203616).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Displays clipboard copy failures inside the copy button on the About page without resizing or shifting the build rows.
  [#203631](https://github.com/openclaw/openclaw/pull/203631).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Wraps long workspace and file paths in Agents Files so the editor stays within its card on phones without horizontal scrolling.
  [#203638](https://github.com/openclaw/openclaw/pull/203638).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps old and new values visible inside pending-changes cards in Raw settings when a setting path is long, including on phones.
  [#203639](https://github.com/openclaw/openclaw/pull/203639).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows full theme names in the Appearance picker by wrapping long titles beneath each preview tile so similar themes stay distinguishable.
  [#203640](https://github.com/openclaw/openclaw/pull/203640).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps approval history in place on phones while revoking a standing grant instead of shifting rows when the button label changes.
  [#203642](https://github.com/openclaw/openclaw/pull/203642).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps Language, Interface font, and Chat font pickers aligned at a consistent width on tablets and desktops when switching selections.
  [#203658](https://github.com/openclaw/openclaw/pull/203658).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the full keyboard focus outline visible when Learn more links wrap on mobile Permissions and This device pages.
  [#203667](https://github.com/openclaw/openclaw/pull/203667).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Wraps long device names inside Rename and Remove dialogs so titles no longer crowd the Close button or clip off phone screens.
  [#203668](https://github.com/openclaw/openclaw/pull/203668).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the full keyboard focus outline visible inside scrollable Settings section tabs instead of clipping it at the strip edge.
  [#203670](https://github.com/openclaw/openclaw/pull/203670).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the Labs prediction model picker at a stable width when switching choices so surrounding descriptions and settings do not jump.
  [#203671](https://github.com/openclaw/openclaw/pull/203671).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps Settings Updates usable after a Gateway reconnect instead of staying stuck on Checking for updates or blaming missing admin access.
  [#203981](https://github.com/openclaw/openclaw/pull/203981).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the agent selector in the Settings header shifting sideways while the agent list finishes loading.
  [#205636](https://github.com/openclaw/openclaw/pull/205636).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Preserves full search test queries of up to 500 Unicode code points in Settings Search instead of silently truncating text with supplementary Unicode characters, and explains how to shorten pastes that exceed the limit.
  [#205662](https://github.com/openclaw/openclaw/pull/205662).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Closes the channel settings dialog as soon as your save is confirmed or your draft is discarded instead of waiting for a separate channel health check or config reread.
  [#207125](https://github.com/openclaw/openclaw/pull/207125).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Accurately displays globally allowed and globally blocked tools in Agents tool settings and preserves inherited grants when you enable an extra tool for an agent.
  [#207884](https://github.com/openclaw/openclaw/pull/207884).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Allows revoking additional standing automation grants in Settings Approvals while another revocation request is still pending instead of disabling every Revoke button in the list.
  [#207984](https://github.com/openclaw/openclaw/pull/207984).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes empty Approval history flickering back to loading placeholder rows during background refreshes once the Gateway has confirmed there are no entries.
  [#208052](https://github.com/openclaw/openclaw/pull/208052).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes links to an unavailable agent opening another agent's settings page, instead naming the unavailable agent and offering an Open Agents settings button.
  [#208059](https://github.com/openclaw/openclaw/pull/208059).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes open WebChat sessions disconnecting on Windows Gateways with external plugins when a warm configuration reload blocks the main thread.
  [#208109](https://github.com/openclaw/openclaw/pull/208109).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Shows the configured WhatsApp account's display name in the Settings logout confirmation heading alongside its exact account identifier.
  [#208442](https://github.com/openclaw/openclaw/pull/208442).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Opens the specific member and highlights the requested browser when you follow Member devices in Access after an uncertain approval instead of opening the full member list.
  [#208555](https://github.com/openclaw/openclaw/pull/208555).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the Control UI briefly flashing the default OpenClaw theme before restoring your saved theme when opening through OpenClaw ID.
  If the profile identity read fails, the app falls back to the shared appearance instead of waiting indefinitely.

  [#208913](https://github.com/openclaw/openclaw/pull/208913).

  Thanks [@jalehman](https://github.com/jalehman).
- Lets you open the requesting chat directly by selecting an approval's session title in the Inbox while leaving the approval pending.
  [`728b35b92c`](https://github.com/openclaw/openclaw/commit/728b35b92c8285815fff5f5d3bd8eb0aa26ba275).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes the Control UI freezing in Safari and the Mac app when hovering across the sidebar rail.
  [`b625b4a8b6`](https://github.com/openclaw/openclaw/commit/b625b4a8b6d851016a375106fec611404fb53a28).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev) and [@RomneyDa](https://github.com/RomneyDa).



##### Usage, Logs, and diagnostics


- Fixes Logbook keeping an obsolete error visible after retrying an Ask or Daily standup action succeeds, while preserving independent timeline-read errors.
  [#199461](https://github.com/openclaw/openclaw/pull/199461).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows the pending placeholder instead of `0` tokens or `$0.00` for Usage session rows whose summaries have not arrived yet.
  [#199497](https://github.com/openclaw/openclaw/pull/199497).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Stops logging an error when a browser tab closes or reloads while a WebSocket request is still in flight, logging it at debug instead.
  Failures on connections that stay open are still logged as errors.

  [#201727](https://github.com/openclaw/openclaw/pull/201727).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Keeps detailed session-usage reads indexed across session and month ranges and reuses unchanged usage reports instead of recomputing them every 30 seconds.
  [#201785](https://github.com/openclaw/openclaw/pull/201785).

  Thanks [@steipete](https://github.com/steipete).
- Fixes Auto-follow staying off in the Logs view when a delayed wheel scroll returns to the newest entry.
  [#202349](https://github.com/openclaw/openclaw/pull/202349).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Speeds up cold 30-day Usage report backfills and removes the 400 ms delay when switching date presets.
  [#203346](https://github.com/openclaw/openclaw/pull/203346).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns the Status, Health, and Last heartbeat snapshot panels to a consistent reading column on the Debug page.
  [#203625](https://github.com/openclaw/openclaw/pull/203625).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Improves contrast for unassigned daily usage bars so they remain readable against the chart background in light and dark themes.
  [#203626](https://github.com/openclaw/openclaw/pull/203626).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows the full keyboard focus outline around the log stream on tablets and desktops so keyboard users can tell when Home and End navigation is active.
  [#203674](https://github.com/openclaw/openclaw/pull/203674).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes Logs Auto-follow staying turned off in Safari after scrolling back to the newest line with a mouse wheel while the browser is busy.
  [#204247](https://github.com/openclaw/openclaw/pull/204247).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Usage reports assigning activity to the wrong day or double-counting tokens across daylight saving transitions where midnight repeats.
  [#205217](https://github.com/openclaw/openclaw/pull/205217).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves literal quotation marks in Usage page model filters so selecting a model name containing quotes keeps the filter checked and returns matching sessions.
  [#205300](https://github.com/openclaw/openclaw/pull/205300).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes selecting a calendar day in the Usage timeline shifting boundary-turn tokens and cost onto the following day.
  [#205384](https://github.com/openclaw/openclaw/pull/205384).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Usage JSON exports silently downloading a replacement session's data if the displayed session changed while the page was open, prompting you to refresh instead.
  [#205416](https://github.com/openclaw/openclaw/pull/205416).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Includes the first day of rolling 7-day and 30-day Activity charts after clocks spring forward so sessions in the list are no longer missing from the daily bar chart.
  [#205523](https://github.com/openclaw/openclaw/pull/205523).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Allows pausing or resuming Logbook capture immediately while an Analyze now request is still pending instead of disabling the Pause capture control.
  [#208454](https://github.com/openclaw/openclaw/pull/208454).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).



##### Worktrees, Terminal, and Cloud environments


- Adds searchable pickers for known repositories and discovered branches when creating a worktree in the Control UI while still allowing custom paths, tags, or commits.
  [#199323](https://github.com/openclaw/openclaw/pull/199323).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Offers selectable provider-advertised device classes when editing an applied cloud worker profile while still allowing custom class names.
  [#199444](https://github.com/openclaw/openclaw/pull/199444).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Restores the working Retry action when recovering saved terminal sessions fails so you can retry in place without opening a replacement shell.
  [#199462](https://github.com/openclaw/openclaw/pull/199462).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds an in-place Retry action when refreshing the Worktrees inventory fails after restoring a worktree.
  [#199494](https://github.com/openclaw/openclaw/pull/199494).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows clear guidance to restore a removed session worktree under **Settings > Worktrees** or start a new session when opening Review for a cleaned-up worktree.
  [#202043](https://github.com/openclaw/openclaw/pull/202043).

  Thanks [@steipete](https://github.com/steipete).
- Fixes the open Review panel clearing to an empty placeholder when you send a new message in the Control UI.
  [#202255](https://github.com/openclaw/openclaw/pull/202255).

  Thanks [@HerbertHuerto](https://github.com/HerbertHuerto).
- Stops creating or deleting a browser profile from forcing every open Control UI chat to refetch models, members, processes, and session details.
  [#202334](https://github.com/openclaw/openclaw/pull/202334).

  Thanks [@steipete](https://github.com/steipete).
- Shows a warning above the chat composer and disables sending when a conversation's managed workspace has been removed, offering an explicit button to restore from a saved snapshot or a fresh checkout.
  [#202800](https://github.com/openclaw/openclaw/pull/202800).

  Thanks [@steipete](https://github.com/steipete).
- Keeps empty device search results visible during background inventory refreshes in Systems instead of blinking away and back.
  [#203228](https://github.com/openclaw/openclaw/pull/203228).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps keyboard focus on the selected device when the Systems inventory refreshes or reorders under Online first sorting.
  [#203231](https://github.com/openclaw/openclaw/pull/203231).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns the Device class picker and custom input width with the other Cloud environment fields on phones.
  [#203277](https://github.com/openclaw/openclaw/pull/203277).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows the full Actual size label on the Systems phone toolbar instead of truncating it.
  [#203296](https://github.com/openclaw/openclaw/pull/203296).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds Back and Escape navigation to the Terminal session picker on phones and returns keyboard focus to the Sessions button when dismissed.
  [#203306](https://github.com/openclaw/openclaw/pull/203306).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Prevents translated and enlarged size labels from clipping in the Systems viewer toolbar.
  [#203622](https://github.com/openclaw/openclaw/pull/203622).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows full terminal session names and folder paths in the terminal picker so similarly named sessions remain distinguishable.
  [#203624](https://github.com/openclaw/openclaw/pull/203624).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Wraps long account and destination IDs inside channel connection warnings so the full identifier and suggested action stay readable without sideways scrolling.
  [#203654](https://github.com/openclaw/openclaw/pull/203654).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Wraps long channel IDs in agent channel-status refresh warnings on phones while keeping the last known channel rows visible below.
  [#203655](https://github.com/openclaw/openclaw/pull/203655).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps cloud snapshot action menus within reach and wraps long profile and checkpoint IDs inside Cloud environments and Advanced settings.
  [#203656](https://github.com/openclaw/openclaw/pull/203656).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows the distinguishing worktree name ending and shortest unique repository path in the Worktrees list so matching checkouts are easier to tell apart before deletion.
  Open the repository line for full metadata; the Delete confirmation still shows the complete checkout path.

  [#203716](https://github.com/openclaw/openclaw/pull/203716).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes cloud environment settings editors staying disabled after config-write access drops and returns during a save, preserving typed drafts across reconnects.
  [#204715](https://github.com/openclaw/openclaw/pull/204715).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Refreshes the Worktrees Base branch picker automatically after initializing a nested Git repository without requiring a Gateway restart.
  [#204917](https://github.com/openclaw/openclaw/pull/204917).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps simultaneous tabs opened from the same Gateway-token link connected in a fresh browser profile by serializing browser identity creation with Web Locks.
  On browsers without Web Locks such as non-loopback plain HTTP, connect one tab first.

  [#205081](https://github.com/openclaw/openclaw/pull/205081).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Preserves input focus and typed edits in cloud profile fields when a translation catalog updates in the background.
  [#205083](https://github.com/openclaw/openclaw/pull/205083).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes expanding unchanged lines before and between edits in the session changes panel when viewing a checkout configured with `diff.context=0`.
  [#205218](https://github.com/openclaw/openclaw/pull/205218).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Prefers `origin` over other remotes when the new-worktree branch picker deduplicates a shared remote branch name that has no local branch, while still allowing you to enter another remote's full ref manually.
  [#207422](https://github.com/openclaw/openclaw/pull/207422).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Lets you paste screenshots and images directly into the terminal composer input to stage and attach them just like the paperclip button.
  [#207598](https://github.com/openclaw/openclaw/pull/207598).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows the terminal shell right away when an agent opens the Terminal panel for you instead of covering it with the session list.
  [#207654](https://github.com/openclaw/openclaw/pull/207654).

  Thanks [@obviyus](https://github.com/obviyus).
- Scrolls directly to the selected custom worker profile in Advanced settings when you click Edit in Settings Cloud environments instead of opening the top of the index.
  [#208089](https://github.com/openclaw/openclaw/pull/208089).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes pressing Escape while the TUI session picker is still loading cancelling an active streaming reply and allowing the picker to open once the list arrives.
  [#208184](https://github.com/openclaw/openclaw/pull/208184).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops Settings Cloud environments from silently switching to another repository when a refresh removes the one you were viewing, instead showing that the selected repository is unavailable.
  [#208521](https://github.com/openclaw/openclaw/pull/208521).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes pressing Escape while the TUI agent picker is loading cancelling a streaming reply and letting the picker pop open when the agent list arrives.
  [#208580](https://github.com/openclaw/openclaw/pull/208580).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Displays a notice after pressing Escape in the TUI when earlier turns still have background subagents running so active work is visible.
  [#208599](https://github.com/openclaw/openclaw/pull/208599).

  Thanks [@obviyus](https://github.com/obviyus).
- Updates `/stop` and typed stop messages in the TUI to stop the entire session including earlier background subagents and `/btw` side answers, while keeping Escape and `/abort` scoped to the current turn.
  [#208614](https://github.com/openclaw/openclaw/pull/208614).

  Thanks [@obviyus](https://github.com/obviyus).




#### Updates and Maintenance

Safer side-by-side updates with automatic rollback, a leaner memory profile for smaller machines, and reliability improvements for Doctor, databases, and Gateway lifecycle.



##### Doctor and configuration repair


- Updates `openclaw doctor --fix` to remove stale Codex `appServer.command` overrides pointing to deleted plugin generations so managed binary selection resumes.
  Run `openclaw doctor --fix` and restart the Gateway to clear an affected override. Other app-server settings and arguments remain unchanged.

  [#187427](https://github.com/openclaw/openclaw/pull/187427).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto) and [@sallyom](https://github.com/sallyom).
- Adds `openclaw doctor` checks for OpenClaw ID member roles, missing preset definitions, and sandbox-required roles without a sandbox backend, and stops falsely warning when `gateway.roles.default` is omitted.
  [#197785](https://github.com/openclaw/openclaw/pull/197785).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes `openclaw doctor` on macOS reporting success when the state database is marked immutable (`chflags uchg`) with no pending migration, now naming the path and `chflags nouchg` remedy.
  [#199509](https://github.com/openclaw/openclaw/pull/199509).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw doctor` recommending a database backup restore when a disposable inspection snapshot fails because disk space or quota is full, advising you to free space and retry instead.
  [#200609](https://github.com/openclaw/openclaw/pull/200609).

  Thanks [@machine3at](https://github.com/machine3at), [@RomneyDa](https://github.com/RomneyDa), and [@vincentkoc](https://github.com/vincentkoc).
- Fixes Doctor blocking an update when unchanged pending plugin migrations appear in a different order from the migration ledger.
  [#200658](https://github.com/openclaw/openclaw/pull/200658).

  Thanks [@steipete](https://github.com/steipete).
- Fixes updates rolling back during rehearsal when valid file-backed cold transcript archives are present in the agent database.
  [#200659](https://github.com/openclaw/openclaw/pull/200659).

  Thanks [@steipete](https://github.com/steipete).
- Updates the refusal message for configs with `$include` files containing retired heartbeat settings so it warns against deleting a disabled heartbeat and explains how to combine, update, and re-split the files.
  [#200721](https://github.com/openclaw/openclaw/pull/200721).

  Thanks [@steipete](https://github.com/steipete).
- Fixes a single missing archived transcript file blocking all future updates during state rehearsal.
  [#200733](https://github.com/openclaw/openclaw/pull/200733).

  Thanks [@steipete](https://github.com/steipete).
- Fixes updates and `openclaw doctor --fix` failing with a database-locked error at the end of a migration when another OpenClaw process briefly holds the state database.
  [#200742](https://github.com/openclaw/openclaw/pull/200742).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw doctor --fix` and managed plugin reinstalls failing with `EALLOWSCRIPTS` after a global npm update.
  [#200786](https://github.com/openclaw/openclaw/pull/200786).

  Thanks [@steipete](https://github.com/steipete).
- Lets agents present exact configuration repairs for approval even when the separate setup helper model is unavailable.
  [#200809](https://github.com/openclaw/openclaw/pull/200809).

  Thanks [@beru-ant-king](https://github.com/beru-ant-king) and [@VACInc](https://github.com/VACInc).
- Removes updater-only prompt restrictions so agents can follow an operator's explicit Git-based source maintenance request without refusing or switching methods.
  [#200978](https://github.com/openclaw/openclaw/pull/200978).

  Thanks [@beru-ant-king](https://github.com/beru-ant-king) and [@VACInc](https://github.com/VACInc).
- Fixes `openclaw doctor --fix` getting permanently stuck with an archive collision error when retrying `HEARTBEAT.md` migration after an earlier full-disk failure.
  [#201345](https://github.com/openclaw/openclaw/pull/201345).

  Thanks [@anmol0b](https://github.com/anmol0b).
- Fixes `openclaw doctor --fix` exiting without restoring missing configuration after an external edit truncates `openclaw.json` and the anomaly has already been reported.
  [#201501](https://github.com/openclaw/openclaw/pull/201501).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Updates `openclaw doctor --fix` to name scheduled jobs with stale account bindings that it cannot automatically restore and print commands to inspect and select an account.
  [#201550](https://github.com/openclaw/openclaw/pull/201550).

  Thanks [@VACInc](https://github.com/VACInc).
- Points `openclaw doctor` recovery hints to `openclaw config file` when a config fails validation instead of suggesting `config unset`, which requires a valid config.
  [#202070](https://github.com/openclaw/openclaw/pull/202070).

  Thanks [@jipeng6036-del](https://github.com/jipeng6036-del).
- Keeps local config, credentials, and session history intact when a running Gateway or another maintenance command blocks `openclaw reset --scope config+creds+sessions`, and asks you to stop the running owner first.
  [#202088](https://github.com/openclaw/openclaw/pull/202088).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes `openclaw uninstall` and `openclaw reset` printing `Removed` for paths that never existed, reporting `Not found` instead.
  [#202190](https://github.com/openclaw/openclaw/pull/202190).

  Thanks [@pxpy](https://github.com/pxpy).
- Stops non-interactive `openclaw doctor --fix --non-interactive` from exiting with an error on advisory plugin warnings, preventing healthy containers from restart-looping while still failing on actual plugin load errors.
  [#202310](https://github.com/openclaw/openclaw/pull/202310).

  Thanks [@Anurag-5ingh](https://github.com/Anurag-5ingh).
- Fixes `openclaw doctor --fix` discarding its pre-repair recovery backup on macOS when an agent folder name differs from its agent ID only in letter case.
  [#202322](https://github.com/openclaw/openclaw/pull/202322).

  Thanks [@sukhdeepjohar](https://github.com/sukhdeepjohar).
- Fixes `openclaw doctor --fix` getting stuck in a failure loop on upgraded Matrix room sessions that have both a legacy lowercased room key and a pending heartbeat result.
  [#202651](https://github.com/openclaw/openclaw/pull/202651).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes `openclaw config` commands exiting with an error when the running Gateway finishes applying the saved configuration revision moments after the initial reply.
  [#202714](https://github.com/openclaw/openclaw/pull/202714).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes Doctor's legacy state-directory migration using the launch-time home directory instead of the current `HOME` value.
  [#202850](https://github.com/openclaw/openclaw/pull/202850).

  Thanks [@steipete](https://github.com/steipete).
- Stops Doctor from advising a backup restore when a read-only SQLite inspection is interrupted during shutdown, telling you to rerun the check instead and reserving restore advice for real corruption or integrity errors.
  [#202984](https://github.com/openclaw/openclaw/pull/202984).

  Thanks [@steipete](https://github.com/steipete).
- Reads the stopped state database directly and read-only during offline `openclaw update migrate` Doctor checks instead of staging repeated whole-file copies.
  [#202985](https://github.com/openclaw/openclaw/pull/202985).

  Thanks [@steipete](https://github.com/steipete).
- Stops clean `openclaw update` runs from warning about skipped agent database path repair when no registrations need repair, and includes the affected count when repair is actually needed.
  [#203023](https://github.com/openclaw/openclaw/pull/203023).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Cleans up empty temporary snapshot directories left behind when a candidate Doctor state-discovery check is cancelled.
  [#203097](https://github.com/openclaw/openclaw/pull/203097).

  Thanks [@vincentkoc](https://github.com/vincentkoc) and [@RomneyDa](https://github.com/RomneyDa).
- Stops startup state upgrades from unregistering agent databases larger than 64 MiB when shadow-copy Doctor checks omit those files.
  [#203130](https://github.com/openclaw/openclaw/pull/203130).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves deferred optional Doctor inspections across shorter repair passes so upgrades from v2026.11.7 and v2026.11.10-beta.1 run them after the Gateway restarts.
  [#203959](https://github.com/openclaw/openclaw/pull/203959).

  Thanks [@obviyus](https://github.com/obviyus).
- Runs advisory Doctor inspections in the background after a successful release update and streams findings into open update details without delaying completion or rolling back.
  [#203994](https://github.com/openclaw/openclaw/pull/203994).

  Thanks [@obviyus](https://github.com/obviyus).
- Lets `openclaw doctor --fix` repair a release install while its Gateway is running on Linux hosts without `lsof` or `ss`.
  [#204017](https://github.com/openclaw/openclaw/pull/204017).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw doctor --fix` and updates failing or skipping migrations when an official provider plugin such as DeepSeek, Kimi, or Arcee is installed from npm.
  [#204122](https://github.com/openclaw/openclaw/pull/204122).

  Thanks [@steipete](https://github.com/steipete).
- Gives actionable recovery steps when `openclaw doctor --fix` cannot repair an unparseable `openclaw.json` instead of telling you to run `doctor --fix` again. Inspect the parse error with `openclaw config validate` and hand-edit the file, or move it aside and run `openclaw onboard`.
  Configs that `doctor --fix` can repair are still repaired automatically.

  [#204518](https://github.com/openclaw/openclaw/pull/204518).

  Thanks [@Anurag-5ingh](https://github.com/Anurag-5ingh).
- Fixes `openclaw doctor --fix`, `openclaw update repair`, and `openclaw gateway status --deep` failing or reporting false version drift on Git checkout installs after their first update.
  [#204676](https://github.com/openclaw/openclaw/pull/204676).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Clears the retired-model update warning from `openclaw update status` once Doctor finishes repairing the retired model.
  [#204778](https://github.com/openclaw/openclaw/pull/204778).

  Thanks [@Ayushdevo](https://github.com/Ayushdevo) and [@RomneyDa](https://github.com/RomneyDa).
- Cuts Gateway downtime during `openclaw doctor --fix` by avoiding redundant update-ledger hashing during service restoration and reports why and how long the Gateway was stopped.
  [#204910](https://github.com/openclaw/openclaw/pull/204910).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Restores cold-archived session transcripts before Doctor reimports legacy session history so upgrades do not roll back with transcript count mismatches.
  [#205011](https://github.com/openclaw/openclaw/pull/205011).

  Thanks [@SunnyShu0925](https://github.com/SunnyShu0925).
- Stops read-only `openclaw doctor --lint` and `openclaw update status` checks from staging full copies of a live SQLite database while the Gateway is serving.
  [#205108](https://github.com/openclaw/openclaw/pull/205108).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw doctor --fix` skipping its active-update guard and restarting the Gateway mid-update when run while a package update has temporarily stopped the service.
  [#205743](https://github.com/openclaw/openclaw/pull/205743).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Reduces Gateway downtime during repeated `openclaw doctor --fix` runs by avoiding redundant recovery-copy reuse checks when the Gateway has run since the last repair.
  Doctor still takes and retains the same pre-repair recovery copy and reuses an earlier copy when nothing has changed.

  [#205768](https://github.com/openclaw/openclaw/pull/205768).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw doctor --fix` and `openclaw update repair` refusing a Git checkout install after its first update with a false different-installation error, and stops `gateway status` from reporting false version drift.
  [#205804](https://github.com/openclaw/openclaw/pull/205804).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Git-checkout updates losing OpenClaw ID remote access by carrying forward a compatible local iroh binding or rebuilding it in the candidate worktree before switching.
  [#205900](https://github.com/openclaw/openclaw/pull/205900).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Doctor failing to recover an interrupted legacy heartbeat run on multi-agent installs by resolving the run's recorded owner instead of requiring a single default agent.
  [#205934](https://github.com/openclaw/openclaw/pull/205934).

  Thanks [@valkyriweb](https://github.com/valkyriweb).
- Cuts offline Gateway downtime during agent database schema upgrades by scoping pre-migration integrity and foreign-key checks to the schema and tables touched by the migration instead of scanning the entire database.
  State databases, same-version repairs, unscoped migrations, and `--full-integrity-check` still run whole-file checks, and the next Gateway start completes full verification in the background.

  [#205977](https://github.com/openclaw/openclaw/pull/205977).

  Thanks [@obviyus](https://github.com/obviyus).
- Shortens Gateway downtime during `openclaw doctor --fix` by removing abandoned updater folders before stopping the Gateway.
  [#206185](https://github.com/openclaw/openclaw/pull/206185).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Stops `openclaw doctor --fix` from rewriting the persisted plugin registry on healthy installations when no plugins have changed, while still rebuilding it when stale or damaged.
  [#206195](https://github.com/openclaw/openclaw/pull/206195).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Shortens update downtime when upgrading from earlier releases by skipping an unnecessary second Doctor pass when no plugins or model retirements need convergence.
  [#206227](https://github.com/openclaw/openclaw/pull/206227).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw doctor --fix` taking an exclusive write lock on the local credential store during its read-only damaged-identity check and skipping repairs when another client held the lock.
  [#206513](https://github.com/openclaw/openclaw/pull/206513).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Stops `openclaw doctor --fix` from opening the shared state, credential, and quarantine databases for writing or taking the schema lease during schema repair on healthy installs when no repair is needed.
  [#206694](https://github.com/openclaw/openclaw/pull/206694).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw doctor` renaming saved `codex` session routes to `openai` on installations with `OPENCLAW_CONFIG_READONLY=1`, keeping saved model selections intact while the provider remains configured.
  Selections that were already cleared before this update cannot be restored automatically.

  [#206753](https://github.com/openclaw/openclaw/pull/206753).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes published updates rolling back after Doctor finishes and offline `openclaw sessions --json` commands printing a cleanup error due to an unclosed model catalog reader.
  [#206877](https://github.com/openclaw/openclaw/pull/206877).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw doctor --lint --all` reporting false device-pairing and Gateway health warnings on healthy migrated profiles by reading client credentials from the source state.
  [#207208](https://github.com/openclaw/openclaw/pull/207208).

  Thanks [@obviyus](https://github.com/obviyus).
- Checks per-agent sandbox settings in `openclaw doctor` and `openclaw doctor --fix` so missing Docker or Podman engines and sandbox images are reported and offered for build before turns fail.
  [#207213](https://github.com/openclaw/openclaw/pull/207213).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops `openclaw doctor --lint` from leaving plugin capture copies behind in the system temp directory on every run.
  Existing capture folders left by earlier runs are cleaned up automatically by `openclaw doctor --fix` or Gateway startup after their one-hour grace period.

  [#207560](https://github.com/openclaw/openclaw/pull/207560).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw config set` exiting with an error while the Gateway is busy even though the Gateway already recovered and applied the edit.
  [#207918](https://github.com/openclaw/openclaw/pull/207918).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Continues `openclaw doctor --fix` and update-time Doctor migrations past a retained conflicting legacy `exec-approvals.json` file with a warning while keeping the canonical SQLite policy authoritative.
  [#207951](https://github.com/openclaw/openclaw/pull/207951).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds an interactive `openclaw doctor` and `openclaw doctor --fix` prompt to remove legacy Ollama Cloud `maxTokens` caps saved from the full context window that can cause HTTP 400 errors.
  Run `openclaw doctor` or `openclaw doctor --fix` interactively and confirm removal; unattended updates and `--yes` preserve the saved cap.

  [#208136](https://github.com/openclaw/openclaw/pull/208136).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw doctor --fix` refusing maintenance on a stopped Windows S4U Gateway task after mistaking its own compatibility lock record for a live embedded agent.
  [#208449](https://github.com/openclaw/openclaw/pull/208449).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Updates release-branch update planning and Doctor repair paths to locate and validate managed Git release slots accurately.
  [`73eabb21ed`](https://github.com/openclaw/openclaw/commit/73eabb21ed28556c060aad2330e76904bbdd0d7f).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes database state capture blocking Git-based updates from older 9.37 installations.
  [`8d8cf38c8f`](https://github.com/openclaw/openclaw/commit/8d8cf38c8fb78201e6ec1ed8c150503a0a9e0628).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps Doctor migration backup and recovery available even when SQLite full-text search indexes are stale.
  [`92b24829c2`](https://github.com/openclaw/openclaw/commit/92b24829c25c65d8be19b0d9b70326aab2ac35c5).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes canceled hosted Doctor runs exiting before pending cleanup finishes.
  [`ba5ccd88ba`](https://github.com/openclaw/openclaw/commit/ba5ccd88ba7ff422e490f762a2d597127a639ff3).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw doctor` releasing owned plugin metadata before deferred inspection reporting completes.
  [`c8eec01e7d`](https://github.com/openclaw/openclaw/commit/c8eec01e7d5f844116485e016ce95ecef5eac60f).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes update resumption losing the verified legacy Doctor handoff when continuing post-update maintenance.
  [`fd75197095`](https://github.com/openclaw/openclaw/commit/fd75197095363c09d59e058959d656a28e77c2bd).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).



##### Gateway startup, restarts, and services


- Fixes Gateway service repair on Windows missing temporary executable paths when their saved letter casing differs from the system environment.
  Existing installed programs continue to work even when `TEMP`, `TMP`, or `TMPDIR` points to a filesystem root.

  [#135400](https://github.com/openclaw/openclaw/pull/135400).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw node run` and other CLI clients refusing to start after a macOS reboot renumbers the state volume device ID.
  Replaced state databases with a new path or inode are still rejected as before.

  [#188973](https://github.com/openclaw/openclaw/pull/188973).

  Thanks [@jalehman](https://github.com/jalehman).
- Returns consistent retry guidance, non-cached headers, and accurate pause, restart, or shutdown states when the Gateway is unavailable during HTTP or WebSocket requests.
  Unknown outages are no longer mislabeled as upgrades.

  [#191933](https://github.com/openclaw/openclaw/pull/191933).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Gateway startup crash-looping when a previously deleted agent intentionally retained an older database.
  [#200284](https://github.com/openclaw/openclaw/pull/200284).
- Fixes orderly Gateway stops exiting with an error code when releasing retained state leases that require final SQLite cleanup.
  [#200330](https://github.com/openclaw/openclaw/pull/200330).

  Thanks [@steipete](https://github.com/steipete).
- Fixes interrupted initial Control UI builds on POSIX leaving behind a stale artifact lock that prevented the restarted Gateway from building and serving the UI.
  [#200338](https://github.com/openclaw/openclaw/pull/200338).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes stopping `openclaw gateway run` with `SIGTERM` or `SIGINT` during startup leaving state locks behind that required running `openclaw gateway recover-lock`.
  [#200504](https://github.com/openclaw/openclaw/pull/200504).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Fixes the first Gateway start after upgrading from 2026.11.4 failing with a SQLite disk I/O and missing-secrets error when any model provider is configured.
  [#200596](https://github.com/openclaw/openclaw/pull/200596).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Gateway startup failing with a SQLite disk I/O error after a copy-and-swap state upgrade by retiring previous read workers before swapping state.
  [#200656](https://github.com/openclaw/openclaw/pull/200656).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes daemon runtime-pin migration readers failing to recognize completed migration receipts when the source path uses a symlink alias.
  [#200762](https://github.com/openclaw/openclaw/pull/200762).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw gateway restart` reporting a healthy Gateway as still starting when startup state upgrades or plugin loading take longer than 60 seconds before the port opens.
  [#200837](https://github.com/openclaw/openclaw/pull/200837).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds the `OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE` environment variable so supervisors that intentionally stop and later start a Gateway can prevent interrupted turns from automatically resuming.
  [#201060](https://github.com/openclaw/openclaw/pull/201060).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Extends `OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE` to cover hard crashes and `SIGKILL`, preventing orphaned runs, queued inputs, and child completions from resuming under a different supervisor token.
  [#201186](https://github.com/openclaw/openclaw/pull/201186).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Keeps the Gateway `/readyz` readiness endpoint responsive during slow filesystem I/O by reading recorded runtime status instead of spawning checks on every probe.
  [#201248](https://github.com/openclaw/openclaw/pull/201248).

  Thanks [@steipete](https://github.com/steipete).
- Fixes Gateway startup failing during an update when database preparation is superseded by a newer model-runtime publication.
  [#201312](https://github.com/openclaw/openclaw/pull/201312).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Retries restart-recovery turns until a dedicated workspace node reconnects instead of immediately failing the interrupted turn.
  [#201755](https://github.com/openclaw/openclaw/pull/201755).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Traces spawn ownership through visible spawned child sessions after a Gateway restart so the true root conversation resumes automatically.
  [#201970](https://github.com/openclaw/openclaw/pull/201970).

  Thanks [@obviyus](https://github.com/obviyus).
- Settles lost yielded child runs on Gateway startup so waiting parent sessions wake up instead of staying parked indefinitely.
  [#202000](https://github.com/openclaw/openclaw/pull/202000).

  Thanks [@obviyus](https://github.com/obviyus).
- Resumes an interrupted root session whose `sessions_yield` wake source was lost during a Gateway restart instead of leaving the root session failed.
  [#202044](https://github.com/openclaw/openclaw/pull/202044).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps repaired Gateway services on legacy Git layouts pointed at their release launcher instead of directly at `dist/index.js`, preserving release selection and trial recovery.
  [#202238](https://github.com/openclaw/openclaw/pull/202238).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes update completion reports keeping stale cleanup warnings after late cleanup settles them.
  [#202244](https://github.com/openclaw/openclaw/pull/202244).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes failed upgrades from 9.x releases leaving the Gateway stopped when rollback hits SQLite maintenance locks, restoring the previous package and databases and restarting the Gateway.
  [#202301](https://github.com/openclaw/openclaw/pull/202301).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs), [@steipete](https://github.com/steipete), and [@vincentkoc](https://github.com/vincentkoc).
- Preserves nested error messages and error codes in the managed update handoff log when an update fails with multiple underlying errors.
  [#202370](https://github.com/openclaw/openclaw/pull/202370).

  Thanks [@qodelicious](https://github.com/qodelicious).
- Fixes one unreadable session registry row preventing all other healthy sessions from resuming after a graceful Gateway restart.
  [#202391](https://github.com/openclaw/openclaw/pull/202391).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps updates and unrelated Doctor repairs running when one plugin's migration contract fails to load, reporting the unloadable plugin and deferring its migration instead of leaving the Gateway stopped.
  Run `openclaw update repair` or `openclaw doctor --fix` once the plugin's migration contract is available.

  [#202414](https://github.com/openclaw/openclaw/pull/202414).

  Thanks [@steipete](https://github.com/steipete) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes a running Gateway hanging for several minutes on shutdown after an in-place update replaces its files, allowing clean exit in about a second.
  [#203241](https://github.com/openclaw/openclaw/pull/203241).

  Thanks [@steipete](https://github.com/steipete).
- Stops managed headless node runtimes from entering a 4-second restart loop on pending optional credential metadata upgrades and points required repairs to `openclaw doctor --fix` on the owning installation.
  [#203528](https://github.com/openclaw/openclaw/pull/203528).

  Thanks [@steipete](https://github.com/steipete).
- Fixes a Gateway restart requested during startup failing with an active native state-database borrower error.
  [#203530](https://github.com/openclaw/openclaw/pull/203530).

  Thanks [@steipete](https://github.com/steipete).
- Stops `openclaw update` before touching the Gateway or package when a running node host service holds the shared state database, naming `openclaw node stop`, `openclaw update`, and `openclaw node start` as the required steps.
  [#203578](https://github.com/openclaw/openclaw/pull/203578).

  Thanks [@steipete](https://github.com/steipete).
- Stops run-end transcript reads from reopening the sealed SQLite agent database while the Gateway is draining or shutting down.
  [#204544](https://github.com/openclaw/openclaw/pull/204544).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps already-acknowledged chat messages queued across a graceful Gateway restart so they run after restart instead of failing as unrecoverable.
  [#204848](https://github.com/openclaw/openclaw/pull/204848).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw update` failing candidate Gateway validation with a port 443 ownership error when Tailscale Serve or Funnel is enabled.
  The live Gateway keeps its Tailscale route throughout validation with no config changes or extra restarts required.

  [#205443](https://github.com/openclaw/openclaw/pull/205443).

  Thanks [@e-jung](https://github.com/e-jung).
- Fixes `openclaw gateway install --force` overwriting the resident release launcher with a direct package entrypoint and dropping pending trial rollback ownership.
  [#205655](https://github.com/openclaw/openclaw/pull/205655).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Gateway containers failing to restart after a `SIGKILL` crash with `GatewayLockNamespaceError` instead of automatically reclaiming the stale lock.
  Restarting the same container takes over immediately, and a replacement container on the same volume takes over once the old heartbeat is stale for more than 90 seconds.

  [#205709](https://github.com/openclaw/openclaw/pull/205709).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes the Gateway stalling for about five seconds at startup on Windows when the boot-time provenance lookup times out.
  [#205821](https://github.com/openclaw/openclaw/pull/205821).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes updates admitted for a managed Gateway service reading or writing the caller profile's channel and config instead of staying in the managed service's profile.
  [#205961](https://github.com/openclaw/openclaw/pull/205961).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops `sudo openclaw update` from running against root's empty state or writing root-owned files into a Linux systemd service that runs as another account, printing the safe service-account backup and update steps instead.
  [#206343](https://github.com/openclaw/openclaw/pull/206343).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes changing `gateway.port` on an unmanaged Gateway keeping the listener on the old port after its automatic in-process restart.
  [#206501](https://github.com/openclaw/openclaw/pull/206501).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Gateway cleanup closing database resources before execution workers finish stopping during lean-mode shutdown.
  [#206527](https://github.com/openclaw/openclaw/pull/206527).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes a busy Gateway dropping manual `SIGUSR2` restart signals when restart metadata takes longer than one second to read.
  [#206788](https://github.com/openclaw/openclaw/pull/206788).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops OpenClaw-managed Linux systemd service starts from copying the entire cleanly closed agent SQLite database into `~/.cache/openclaw`, preventing multi-gigabyte disk spikes and slow restarts.
  [#207969](https://github.com/openclaw/openclaw/pull/207969).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Restarts launcher-managed Gateways with crash backoff after exit code 78 outside update trials instead of leaving the serving release stopped.
  Update trial configuration refusals still roll back as before.

  [#207972](https://github.com/openclaw/openclaw/pull/207972).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the first session write after a Gateway restart failing with a schema-admission conflict when a worker reopens a database whose schema markers changed.
  [#208031](https://github.com/openclaw/openclaw/pull/208031).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw gateway run` looping endlessly on invalid arguments such as a bad port after a release-based update, printing the error once and exiting with status 1 once the updated Gateway and format-5 launcher are installed.
  Crash recovery and active update trial rollbacks remain unchanged.

  [#208068](https://github.com/openclaw/openclaw/pull/208068).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw gateway restart --preserve-definition` leaving a macOS Gateway stopped after reloading edited LaunchAgent arguments when both `RunAtLoad` and `KeepAlive` are disabled.
  [#208206](https://github.com/openclaw/openclaw/pull/208206).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Windows Startup-managed Gateways relaunching after `openclaw gateway stop --force` and keeping offline-state commands locked out.
  [#208357](https://github.com/openclaw/openclaw/pull/208357).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes a refused custom agent database stopping the entire Gateway at startup, now keeping healthy agents running while reporting `openclaw doctor --fix` for the affected agent.
  [#208364](https://github.com/openclaw/openclaw/pull/208364).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows you to run `openclaw doctor --fix` on a node machine to switch legacy stock node services from `dist/index.js` to `openclaw.mjs` so automatic updates work.
  Connection arguments, activation state, and custom native settings are preserved.

  [#208378](https://github.com/openclaw/openclaw/pull/208378).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Gateway startup waiting on a SQLite worker before opening its listener on adopted immutable installations, avoiding multi-minute startup delays.
  [#208471](https://github.com/openclaw/openclaw/pull/208471).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes a draining Gateway blocking operators from inspecting or resolving exact pending approvals, answering pending questions, or receiving results from already-connected nodes.
  [#208588](https://github.com/openclaw/openclaw/pull/208588).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw gateway restart --preserve-definition` on macOS continuing to use old inline environment variables such as `OPENCLAW_GATEWAY_PORT` after editing the LaunchAgent plist.
  [#208615](https://github.com/openclaw/openclaw/pull/208615).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw gateway restart --preserve-definition` on macOS missing environment edits when another LaunchAgent plist value spans multiple lines.
  Unchanged multiline values keep their existing launchd registration without unnecessary reloads.

  [#208710](https://github.com/openclaw/openclaw/pull/208710).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes restart discovery expanding a scoped agent subset to the full agent roster before validating session custody.
  [`bc261e9c65`](https://github.com/openclaw/openclaw/commit/bc261e9c655c0d871a072a41b72997f0af5e8249).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Git checkout and package manager updates


- Updates Git checkout installations to run from staged release worktrees behind a release link, avoiding slow runtime copies and reducing Gateway downtime during `openclaw update`.
  [#199706](https://github.com/openclaw/openclaw/pull/199706).

  Thanks [@obviyus](https://github.com/obviyus).
- Updates the bundled Undici dependency to 8.12.4 across the root package and the Anthropic Vertex, Browser, Discord, Slack, and Telegram plugins.
  [#200006](https://github.com/openclaw/openclaw/pull/200006).

  Thanks [@jesse-merhi](https://github.com/jesse-merhi).
- Moves all Git installations including Windows checkouts, package-to-Git switches, and checkouts without a Gateway service to release-based updates and removes the in-place Git runner.
  Package-to-Git switches keep the prior npm package intact as an automatic fallback if the new Git build fails to start twice.

  [#200578](https://github.com/openclaw/openclaw/pull/200578).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw update` on Git checkout installs failing before the new release starts when updating across a database schema change or while the serving Gateway keeps a database busy.
  [#201463](https://github.com/openclaw/openclaw/pull/201463).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes supervised Gateway updates failing with a database-locked error while recording the stop handoff when the Gateway token is stored in the secret store.
  [#201535](https://github.com/openclaw/openclaw/pull/201535).

  Thanks [@vishnusenthil-16](https://github.com/vishnusenthil-16).
- Fixes `openclaw update` on a half-switched Git release install falsely reporting already current or recording a never-started build as the rollback fallback.
  The next plain `openclaw update` now finishes activating the already-placed release without rebuilding.

  [#201538](https://github.com/openclaw/openclaw/pull/201538).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes package updates refusing to start during database schema preflight while a busy Gateway is writing to an agent database.
  Schema preflight now reads the live SQLite database in place without copying it, removing false snapshot-recovery warnings.

  [#201545](https://github.com/openclaw/openclaw/pull/201545).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Web UI Update and `/update` on macOS LaunchAgents serving directly from a Git checkout switching a separate release directory instead of updating the running checkout.
  [#201560](https://github.com/openclaw/openclaw/pull/201560).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Updates agent update guidance so an agent updating a Gateway served directly from a Git checkout preserves the in-place checkout method when host-authorized, instead of redirecting it to a release launcher.
  [#201570](https://github.com/openclaw/openclaw/pull/201570).

  Thanks [@beru-ant-king](https://github.com/beru-ant-king) and [@sallyom](https://github.com/sallyom).
- Stops `openclaw update` from refusing to start when a pre-migration database backup image does not fit on disk, skipping the optional backup with a warning while still verifying space for the migration itself.
  When the pre-migration image is skipped, rolling back to the previous version after a schema migration commits is unavailable and any failed update must be fixed forward.

  [#201579](https://github.com/openclaw/openclaw/pull/201579).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Git release-layout updates across a database schema change exiting with `post-update-failed` and skipping post-update plugin convergence and Doctor steps after the new release starts.
  [#201600](https://github.com/openclaw/openclaw/pull/201600).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Git checkout updates failing during candidate declaration builds when the preflight worktree sits inside the installed checkout.
  [#201629](https://github.com/openclaw/openclaw/pull/201629).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Stops `openclaw update --channel <beta|stable>` from breaking a pnpm-linked Git checkout when switching to the npm package, refusing safely before changing anything and naming the supported channel command.
  [#201701](https://github.com/openclaw/openclaw/pull/201701).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw update` on global pnpm installs leaving a broken `openclaw` launcher or refusing to restart the Gateway with a service-ownership error.
  [#201735](https://github.com/openclaw/openclaw/pull/201735).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Lets macOS updates and Gateway startup recover automatically from a dead lock file left behind by a Gateway older than 2026.10.1.
  Locks owned by a running process or whose exit cannot be proven are still refused.

  [#201912](https://github.com/openclaw/openclaw/pull/201912).

  Thanks [@steipete](https://github.com/steipete).
- Builds and serves managed Git releases outside `node_modules` so plugin TypeScript sources do not fail Gateway MCP turns with type-stripping errors.
  [#201917](https://github.com/openclaw/openclaw/pull/201917).

  Thanks [@obviyus](https://github.com/obviyus).
- Recognizes pnpm 11 group-local virtual stores as managed global installs so updates, Doctor, and Gateway service refreshes work without `unmanaged-package-install` refusals.
  [#202017](https://github.com/openclaw/openclaw/pull/202017).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Stops before invoking Apple's Git stub when macOS developer tools are missing and tells you to run `xcode-select --install` or select an Xcode installation before retrying.
  [#202934](https://github.com/openclaw/openclaw/pull/202934).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Builds Git updates side by side in a detached worktree, checks config and plugins before switching, and uses a resident launcher to verify the new Gateway or roll back automatically if startup fails.
  [#203194](https://github.com/openclaw/openclaw/pull/203194).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Windows Git updates leaving the `openclaw` command pinned to the original install build instead of repointing it to the current release launcher.
  [#203247](https://github.com/openclaw/openclaw/pull/203247).

  Thanks [@steipete](https://github.com/steipete).
- Names the working `openclaw gateway install --force` and `openclaw gateway restart` recovery commands in update warnings, `openclaw update status`, and `openclaw gateway status --deep` when an older pnpm updater leaves the Gateway stopped.
  [#203406](https://github.com/openclaw/openclaw/pull/203406).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes consecutive pnpm updates failing with `update-recovery-pending` after activating the new version when the updater itself was installed by a previous update.
  [#203458](https://github.com/openclaw/openclaw/pull/203458).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Allows `openclaw update repair` and subsequent `openclaw update` runs to settle leftover plugin recovery on pnpm installs when a previous update exited after activating.
  [#203486](https://github.com/openclaw/openclaw/pull/203486).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Allows `openclaw update repair` on Homebrew Node installs to settle a finished update even after `brew cleanup` removes retained launcher copies.
  [#203529](https://github.com/openclaw/openclaw/pull/203529).

  Thanks [@steipete](https://github.com/steipete).
- Fixes Git installs without a global `pnpm` failing to update by provisioning the target release's pinned `pnpm` automatically.
  [#203564](https://github.com/openclaw/openclaw/pull/203564).

  Thanks [@steipete](https://github.com/steipete).
- Fixes self-managed npm, pnpm, Bun, and Git installs inside containers, Podman, and LXC hosts being refused by update preflight, and restores startup for official container images.
  [#203735](https://github.com/openclaw/openclaw/pull/203735).

  Thanks [@obviyus](https://github.com/obviyus).
- Lets global npm, pnpm, and Bun installs on Linux prepare updates without a systemd user bus when no Gateway service is installed, such as in containers or WSL.
  [#203769](https://github.com/openclaw/openclaw/pull/203769).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes release-path schema updates failing on Windows by releasing retained SQLite handles before swapping migrated databases.
  [#204094](https://github.com/openclaw/openclaw/pull/204094).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops read-only SQLite readers such as status checks or backup tools from causing Windows updates to fail with a source-changed error during Doctor migration.
  [#204095](https://github.com/openclaw/openclaw/pull/204095).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops Git checkouts running early November 2026 main updaters from half-switching on a database schema migration and prints a single recovery command.
  [#204275](https://github.com/openclaw/openclaw/pull/204275).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Completes schema-migrating updates automatically in the background on Linux systemd Git checkouts running early November 2026 main updaters instead of requiring a manual rebuild.
  [#204322](https://github.com/openclaw/openclaw/pull/204322).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Stops Git release updates from building Control UI assets twice during update preparation.
  [#204512](https://github.com/openclaw/openclaw/pull/204512).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Applies a newly installed global npm package automatically when you run `openclaw gateway restart` or `openclaw update` instead of leaving the managed Gateway on the older resident release.
  Update status now separates CLI, selected release, and observed Gateway versions so pending upgrades are clear.

  [#204515](https://github.com/openclaw/openclaw/pull/204515).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes switching a Git checkout install back to the npm package via `openclaw update --channel stable` or `--channel beta` so both the CLI and managed Gateway rebind cleanly.
  [#204835](https://github.com/openclaw/openclaw/pull/204835).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes macOS package updates refusing to refresh the Gateway LaunchAgent when the installed `PATH` lists the Node directory after another directory.
  [#205004](https://github.com/openclaw/openclaw/pull/205004).

  Thanks [@gitprogam](https://github.com/gitprogam) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes `openclaw update` failing to build Git checkout installs on hosts where pnpm user config sets `virtualStoreType` to `global`.
  [#205010](https://github.com/openclaw/openclaw/pull/205010).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Windows updates failing post-install Doctor verification with `EBUSY` on SQLite databases larger than 1 GiB by hashing SQLite's lock-byte region consistently.
  [#205668](https://github.com/openclaw/openclaw/pull/205668).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes in-place package updates aborting when backup, sync, indexing, or antivirus tools modify file metadata without changing file contents.
  [#206199](https://github.com/openclaw/openclaw/pull/206199).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Automatically finishes database-migrating `openclaw update` runs on Linux and macOS Git checkouts from mid-November `main` instead of stopping for a manual rebuild.
  The older updater still reports its own step as failed while printing how to follow the background completion, and subsequent updates run normally.

  [#207062](https://github.com/openclaw/openclaw/pull/207062).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes updates started from another checkout of the same installation checking the wrong directory for dirty state, version comparisons, plugin maintenance, and rollback targets.
  Local edits in the original shared checkout stay untouched, and update history preserves the running database schema until the release trial begins.

  [#208822](https://github.com/openclaw/openclaw/pull/208822).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `sudo openclaw update` on root-owned npm or pnpm installs serving a separate systemd service account so it replaces only the package, restarts the unit without writing state as root, and runs plugin convergence under the service account on boot.
  [#209068](https://github.com/openclaw/openclaw/pull/209068).

  Thanks [@obviyus](https://github.com/obviyus) and [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes updates run as root against a Gateway service owned by another user account omitting actionable manual update commands when older updaters drive the upgrade.
  Operators now see the exact next steps in the refusal message.

  [#209302](https://github.com/openclaw/openclaw/pull/209302).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes root-run updates of a systemd Gateway owned by another account losing installation identity on shell wrappers, truncating long preparation failure causes, or creating extra root log files during refusal.
  Operators now get the unit-specific manual stop, install, reset-failed, and start commands once on stderr while preparation history keeps the root cause first.

  [#209454](https://github.com/openclaw/openclaw/pull/209454).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw node stop` logging failed shutdown hooks after an in-place npm update removes files under a running Linux node, taking effect for node processes started after installing this release.
  Database and plugin-cache cleanup references are now bound up front before dispatch.

  [#209510](https://github.com/openclaw/openclaw/pull/209510).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Finishes healthy legacy Git updates and clears their rollback trial once the new Gateway reaches readiness, even if an older updater exits before writing update history.
  A Gateway restart before recovery completes can still leave the older history entry unchanged while keeping the healthy release selected.

  [`41a797e409`](https://github.com/openclaw/openclaw/commit/41a797e409e29f4759e69cb5173cd5274482cce9).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).
- Awaits the legacy trial plugin-maintenance handoff during update recovery so background maintenance cannot outlive recovery or fail unhandled during SQLite shutdown.
  [`ac9824b5d2`](https://github.com/openclaw/openclaw/commit/ac9824b5d24b29e113f894c95bc012520833d3ce).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Repairs the legacy Git launcher from development build `d44f263` during Gateway maintenance and `openclaw update repair` so running `gateway status` no longer triggers false rollbacks on healthy installs.
  Custom launchers, read-only installs, and resident launchers are left unchanged.

  [`bc8efddaad`](https://github.com/openclaw/openclaw/commit/bc8efddaad40e645628610c5727c7a3fcb2fa8b4).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).



##### Lean resource profile and Gateway performance


- Fixes readiness probes freezing the Gateway main thread on large Linux deployments by running runtime viability checks through the spawn broker when available.
  [#200370](https://github.com/openclaw/openclaw/pull/200370).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway memory retained after restart by releasing temporary restart-recovery session rows once recovery finishes.
  [#200435](https://github.com/openclaw/openclaw/pull/200435).

  Thanks [@steipete](https://github.com/steipete).
- Fixes archived transcript usage reads blocking the Gateway main thread with synchronous filesystem path checks.
  [#200461](https://github.com/openclaw/openclaw/pull/200461).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Reduces database reads and decompression work during session accounting by stopping transcript body reads as soon as required usage and turn facts are resolved.
  [#200497](https://github.com/openclaw/openclaw/pull/200497).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Reduces SQLite page reads and writer CPU contention when recording audit events on large state databases.
  [#200523](https://github.com/openclaw/openclaw/pull/200523).

  Thanks [@steipete](https://github.com/steipete).
- Fixes GitHub session actions stalling the Gateway main thread on large role-assignment maps by indexing frozen role lookups.
  [#200554](https://github.com/openclaw/openclaw/pull/200554).

  Thanks [@steipete](https://github.com/steipete).
- Reduces CPU and memory allocations during prompt-hook preparation by skipping redundant deep copies of already-frozen message histories.
  [#200563](https://github.com/openclaw/openclaw/pull/200563).

  Thanks [@steipete](https://github.com/steipete).
- Reduces background CPU and memory allocation in Git and skill watchers while waiting for absent directories to appear.
  [#200564](https://github.com/openclaw/openclaw/pull/200564).

  Thanks [@steipete](https://github.com/steipete).
- Fixes completed spawn-broker command proxies being retained in memory after their broker closes.
  [#200567](https://github.com/openclaw/openclaw/pull/200567).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes worktree cleanup repeatedly rescanning unrelated placement records after ordinary local chat activity, keeping the Gateway responsive.
  [#200586](https://github.com/openclaw/openclaw/pull/200586).

  Thanks [@steipete](https://github.com/steipete).
- Fixes large managed-workspace reconciliations blocking the Gateway thread while serializing rollback packs, transferring them off-thread instead.
  [#200623](https://github.com/openclaw/openclaw/pull/200623).

  Thanks [@steipete](https://github.com/steipete).
- Reduces redundant authority checks on the Gateway main thread during pull request workspace preparation.
  [#200630](https://github.com/openclaw/openclaw/pull/200630).

  Thanks [@steipete](https://github.com/steipete).
- Reduces peak memory usage during background SQLite usage refreshes so long chat histories no longer run out of memory and leave token or cost totals stale.
  [#201064](https://github.com/openclaw/openclaw/pull/201064).

  Thanks [@Fuma2013](https://github.com/Fuma2013).
- Keeps subagent archival sweeps running without crashing the state-read worker when completed subagents have large retained task payloads.
  [#201960](https://github.com/openclaw/openclaw/pull/201960).

  Thanks [@steipete](https://github.com/steipete).
- Reclaims leftover file cache and removes empty Linux session cgroups when host exec commands finish.
  [#202278](https://github.com/openclaw/openclaw/pull/202278).

  Thanks [@steipete](https://github.com/steipete).
- Defaults newly installed Linux Gateway services and the official Docker image to `MALLOC_ARENA_MAX=2` to reduce glibc memory fragmentation while preserving any explicit operator override.
  [#202407](https://github.com/openclaw/openclaw/pull/202407).

  Thanks [@jalehman](https://github.com/jalehman).
- Adds `gateway.resources.profile` (`auto`, `standard`, or `lean`) and reports the active resource profile, effective memory limit, and live worker memory census in `openclaw status` and `diagnostics.lanes`.
  Restart the Gateway after changing `gateway.resources.profile`.

  [#202422](https://github.com/openclaw/openclaw/pull/202422).

  Thanks [@jalehman](https://github.com/jalehman).
- Retries Linux session cgroup cleanup when the last remaining process exits and during idle maintenance so empty cgroups do not hold file cache for hours.
  [#202447](https://github.com/openclaw/openclaw/pull/202447).

  Thanks [@steipete](https://github.com/steipete).
- Adds a shared worker host for the core SQLite, transcript, state-read, and catalog workers under the `lean` resource profile, reducing memory usage on machines with less than 8 GiB of effective memory.
  If a hosted task fails, is cancelled, or times out in `lean` mode, the shared host restarts cleanly and in-flight requests return an explicit error instead of hanging.

  [#202495](https://github.com/openclaw/openclaw/pull/202495).

  Thanks [@jalehman](https://github.com/jalehman).
- Adds a memory budget for worker pool growth in the `lean` resource profile so busy small hosts wait for existing workers instead of spawning unbounded new ones.
  You can inspect budget usage with `openclaw status` and override the default limit with `gateway.resources.memoryBudgetMiB`.

  [#202507](https://github.com/openclaw/openclaw/pull/202507).

  Thanks [@jalehman](https://github.com/jalehman).
- Lowers peak memory during first startup on lean-profile hosts under 8 GiB by deferring background post-ready maintenance until idle, skipping the Linux spawn broker, and preferring helper processes over the Gateway under Linux memory pressure.
  [#203790](https://github.com/openclaw/openclaw/pull/203790).

  Thanks [@jalehman](https://github.com/jalehman).
- Lets the Gateway wait briefly and start normally when another OpenClaw command momentarily holds the state database instead of failing immediately with an offline-maintenance error.
  [#204062](https://github.com/openclaw/openclaw/pull/204062).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Skips optional background history and template prewarm tasks when host memory headroom drops after startup, retrying workspace preparation once memory recovers.
  [#205119](https://github.com/openclaw/openclaw/pull/205119).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Reduces background database work on quiet Gateways by skipping unchanged idle chats during the minute-by-minute check for stranded turns.
  Parked turns with live children, controllers, commands, or continuations still wait normally and still report failures if their last wake source is lost.

  [#205835](https://github.com/openclaw/openclaw/pull/205835).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Pauses optional Gateway startup and cache work on Linux cgroup v2 hosts when a shared parent cgroup's working set reaches 80% of its memory limit.
  [#206041](https://github.com/openclaw/openclaw/pull/206041).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Releases retired pooled SQLite reader launch state once a reader closes and its queued requests and leases finish, preventing idle slots from retaining extra runtime objects.
  [#206221](https://github.com/openclaw/openclaw/pull/206221).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Sizes Linux Gateways, automatic resource profiles, worker admission, and child-command budgets from the service's visible delegated cgroup memory limit instead of host RAM or sibling cgroups.
  [#206230](https://github.com/openclaw/openclaw/pull/206230).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps SQLite reads on lean Gateways preferring the shared worker when available instead of retiring it after a burst and keeping an extra dedicated worker warm.
  [#206244](https://github.com/openclaw/openclaw/pull/206244).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Reads Gateway memory pressure checks from the service's visible delegated Linux cgroup v2 mount so idle worker retirement and optional work reflect actual headroom.
  [#206308](https://github.com/openclaw/openclaw/pull/206308).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops the Gateway from repeatedly opening tunnel timeouts and logging warnings for advisory disk-space checks while a managed worker's paired node runner is offline.
  The Gateway keeps the last disk sample until the node reconnects, while SSH-hosted workers continue normal checks.

  [#209443](https://github.com/openclaw/openclaw/pull/209443).

  Thanks [@vincentkoc](https://github.com/vincentkoc).



##### Managed worktrees and workspace cleanup


- Stops managed-worktree cleanup from indefinitely retrying checkouts that cannot be snapshotted safely, surfaces why a checkout was preserved, and lets you retry after repair with `openclaw worktrees gc --retry-deferred`.
  [#200350](https://github.com/openclaw/openclaw/pull/200350).

  Thanks [@steipete](https://github.com/steipete).
- Adds typed `cleanup` status metadata to `openclaw worktrees list --json`, skips redundant snapshot retries on preserved worktrees, and adds `openclaw worktrees remove <id> --retry-preserved` to retry after manual repair.
  [#200434](https://github.com/openclaw/openclaw/pull/200434).

  Thanks [@steipete](https://github.com/steipete).
- Adds source checkout and error details to managed worktree preparation logs when included files fall back from reflinks to byte copying.
  [#201005](https://github.com/openclaw/openclaw/pull/201005).

  Thanks [@steipete](https://github.com/steipete).
- Stops worktree cleanup from repeatedly rewriting full Git history packs on every maintenance pass.
  [#201930](https://github.com/openclaw/openclaw/pull/201930).

  Thanks [@steipete](https://github.com/steipete).
- Defaults `TMPDIR`, `TMP`, and `TEMP` for local agent commands to the workspace `.openclaw/tmp` directory so disposable validation trees are cleaned up under the 24-hour scratch rule instead of filling host `/tmp`.
  Services that need files to outlive a run should store them outside workspace scratch.

  [#202074](https://github.com/openclaw/openclaw/pull/202074).

  Thanks [@steipete](https://github.com/steipete).
- Preserves hardlinked shared Git packs during worktree housekeeping so maintenance only consolidates private packs and logs reclaimed storage bytes.
  [#202082](https://github.com/openclaw/openclaw/pull/202082).

  Thanks [@steipete](https://github.com/steipete).
- Fixes local scratch clones and leftover Git repack temp files blocking automatic cleanup of idle managed worktrees and pinning disk space.
  [#202122](https://github.com/openclaw/openclaw/pull/202122).

  Thanks [@steipete](https://github.com/steipete).
- Fixes worktree Git pack consolidation inflating delta storage size during maintenance.
  [#202128](https://github.com/openclaw/openclaw/pull/202128).

  Thanks [@steipete](https://github.com/steipete).
- Bounds background worktree deletion bursts and backs off on slow filesystems so retiring managed checkouts does not stall unrelated database writes.
  [#202197](https://github.com/openclaw/openclaw/pull/202197).

  Thanks [@steipete](https://github.com/steipete).
- Improves hourly managed-repository maintenance to consolidate small Git pack tails before large history packs and skip replacement packs that grow larger than their inputs.
  [#202557](https://github.com/openclaw/openclaw/pull/202557).

  Thanks [@steipete](https://github.com/steipete).
- Pauses retired worktree deletion on Linux btrfs filesystems when metadata reservations reach 40 GiB and resumes once pressure drops below 20 GiB.
  [#202563](https://github.com/openclaw/openclaw/pull/202563).

  Thanks [@steipete](https://github.com/steipete).
- Yields large retired-worktree cleanups sooner on Linux when btrfs commits slow down, giving chat transcript writes quiet intervals to complete.
  [#202607](https://github.com/openclaw/openclaw/pull/202607).

  Thanks [@steipete](https://github.com/steipete).
- Moves workspace Git snapshot imports and file-backed media probes off the Gateway main thread onto the spawn broker so heavy I/O does not stall other Gateway work.
  [#204336](https://github.com/openclaw/openclaw/pull/204336).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw worktrees gc` failing with recurring partial cleanup errors after a managed worktree's source repository directory has been deleted, while keeping recovery metadata intact if the directory returns.
  [#206502](https://github.com/openclaw/openclaw/pull/206502).

  Thanks [@VIOLETee0](https://github.com/VIOLETee0).
- Allows `openclaw agents delete <id>` and `agents.delete` to retire an unconfigured agent that still has a registered database, clearing recurring Doctor warnings about missing registered agent databases.
  [#207257](https://github.com/openclaw/openclaw/pull/207257).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows Doctor's restore-first warning in `openclaw agents delete` before deleting an agent store held back after a lost deletion journal (including on stderr under `--force`), though the Control UI delete dialog does not display this warning.
  [#207290](https://github.com/openclaw/openclaw/pull/207290).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes repeat deletions of a retired agent using default fallback paths instead of the agent's recorded custom paths, making keep-files repeats a clean no-op and ensuring file deletions target the actual kept workspace.
  [#207438](https://github.com/openclaw/openclaw/pull/207438).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes idle managed worktrees failing to clean up on large repositories when Git tracked-file listings exceed 16 MiB, and stops overflowing stdout from exposing tracked filenames in error messages.
  Eligible worktrees keep their recovery snapshots while buffered command errors still report the limit and any stderr output.

  [#208674](https://github.com/openclaw/openclaw/pull/208674).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes managed worktree cleanup, snapshotting, and restore failing on large repositories across status, diff, index, and reset Git commands that exceeded the 16 MiB output cap.
  Text-mode Git command errors also stop copying overflowing stdout into error output.

  [#208775](https://github.com/openclaw/openclaw/pull/208775).

  Thanks [@obviyus](https://github.com/obviyus).



##### Plugin updates and reloads


- Lets Gateways with automatic updates enabled automatically retry plugin updates that an earlier core update left unfinished, such as when npm was temporarily unreachable.
  [#201178](https://github.com/openclaw/openclaw/pull/201178).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes the Codex plugin getting stuck in a degraded migration state after an update when a long-lived session had been reset. Affected installs recover automatically on update or after running `openclaw doctor --fix`.
  [#201306](https://github.com/openclaw/openclaw/pull/201306).

  Thanks [@steipete](https://github.com/steipete).
- Runs plugin downloads, installs, and reloads after the updated Gateway starts so core updates finish promptly and schema-dependent plugin maintenance no longer fails under the old Gateway.
  [#204127](https://github.com/openclaw/openclaw/pull/204127).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes same-version Git updates leaving bundled plugins pinned to an older release directory and failing post-update plugin activation.
  [#205952](https://github.com/openclaw/openclaw/pull/205952).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the Gateway reporting not-ready on `/readyz` while plugins drain after an update, and releases plugin-generation leases when a prepared cron run is cancelled.
  [#206299](https://github.com/openclaw/openclaw/pull/206299).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes in-flight session activity recaps failing with a retired plugin inventory error after a plugin reload or hot config reload.
  [#207774](https://github.com/openclaw/openclaw/pull/207774).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes already-current updates unnecessarily restarting the Gateway when plugin maintenance only updates file timestamps without changing plugin artifacts.
  [#208119](https://github.com/openclaw/openclaw/pull/208119).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes background `openclaw update plugins` maintenance children failing cleanup during shutdown when an in-place update has already replaced hashed CLI files.
  [#208395](https://github.com/openclaw/openclaw/pull/208395).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes candidate plugin maintenance migrating live shared state while an older Gateway is still serving during an upgrade.
  Maintenance now defers with a warning until the new build activates and converges plugins after readiness.

  [#208776](https://github.com/openclaw/openclaw/pull/208776).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes plugins updated during boot or post-core maintenance refusing to reload with a changed-after-batch error, letting updated plugins activate without another restart or manual plugin command.
  Genuine concurrent modifications from another operation still block reload.

  [#209472](https://github.com/openclaw/openclaw/pull/209472).

  Thanks [@obviyus](https://github.com/obviyus).



##### PostgreSQL, SQLite, and backups


- Fixes Team Reports failing to port to PostgreSQL or back up after a successful dry run due to hyphenated schema names.
  [#190124](https://github.com/openclaw/openclaw/pull/190124).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes PostgreSQL-backed Gateways failing to start when recovering a configuration backup after the active config unexpectedly shrinks.
  [#193596](https://github.com/openclaw/openclaw/pull/193596).

  Thanks [@ceckert](https://github.com/ceckert).
- Fixes the first Gateway operation failing after host sleep or suspension when PostgreSQL workers hold stale idle sockets.
  [#193875](https://github.com/openclaw/openclaw/pull/193875).

  Thanks [@ceckert](https://github.com/ceckert).
- Fixes PostgreSQL shared-state stores created on v2026.11.5 or earlier main builds being refused as schema drift during updates and Doctor checks so they migrate in place.
  [#197425](https://github.com/openclaw/openclaw/pull/197425).

  Thanks [@ceckert](https://github.com/ceckert).
- Speeds up PostgreSQL backup exports, rollback captures, and `openclaw database port` on blob-heavy stores by avoiding hex-JSON conversion during row hashing.
  [#197777](https://github.com/openclaw/openclaw/pull/197777).

  Thanks [@etzelm](https://github.com/etzelm) and [@VACInc](https://github.com/VACInc).
- Fixes PostgreSQL backup restores failing when `--target` passes through a symlinked directory.
  [#197795](https://github.com/openclaw/openclaw/pull/197795).

  Thanks [@chelsealong](https://github.com/chelsealong).
- Fixes supervised PostgreSQL updates ignoring `database.postgres.recoveryCaptures` set to `server` and leaving server-side recovery captures orphaned after `openclaw update finish`.
  [#198469](https://github.com/openclaw/openclaw/pull/198469).

  Thanks [@steipete](https://github.com/steipete).
- Releases temporary disk space immediately as `openclaw backup create` deletes SQLite staging and verification copies instead of holding it until the command exits.
  [#199666](https://github.com/openclaw/openclaw/pull/199666).

  Thanks [@etzelm](https://github.com/etzelm).
- Speeds up SQLite backups by eliminating a redundant full-file hash pass before archive creation while still verifying the archived bytes.
  [#199675](https://github.com/openclaw/openclaw/pull/199675).

  Thanks [@etzelm](https://github.com/etzelm) and [@VACInc](https://github.com/VACInc).
- Uses dedicated gzip compression workers on hosts with seven or more CPU cores to speed up large backups while keeping standard `.tar.gz` archives.
  [#199712](https://github.com/openclaw/openclaw/pull/199712).

  Thanks [@etzelm](https://github.com/etzelm) and [@VACInc](https://github.com/VACInc).
- Fixes `openclaw database port --family agent --to sqlite` failing after an OpenClaw update when moving agents back from PostgreSQL to SQLite.
  [#200383](https://github.com/openclaw/openclaw/pull/200383).

  Thanks [@etzelm](https://github.com/etzelm).
- Stops cold-storage maintenance from rescanning every archived transcript every minute by bounding each pass with a persistent cursor.
  [#201129](https://github.com/openclaw/openclaw/pull/201129).

  Thanks [@steipete](https://github.com/steipete).
- Fixes porting an upgraded SQLite state store to PostgreSQL failing when its valid content-version marker is older than the current schema version.
  [#201299](https://github.com/openclaw/openclaw/pull/201299).

  Thanks [@chelsealong](https://github.com/chelsealong).
- Speeds up `openclaw database port --to postgres` over network links by batching transcript search row inserts instead of sending one insert per message.
  [#201374](https://github.com/openclaw/openclaw/pull/201374).

  Thanks [@deepujain](https://github.com/deepujain).
- Fixes disposable subagent sessions piling up under capacity pressure while automatic archiving waits for automations to finish loading.
  [#201510](https://github.com/openclaw/openclaw/pull/201510).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw database port --to postgres` aborting on empty AUTOINCREMENT tables whose `sqlite_sequence` row has `seq = 0`.
  [#201583](https://github.com/openclaw/openclaw/pull/201583).

  Thanks [@MasterSwords1](https://github.com/MasterSwords1).
- Fixes completed SQLite inspection snapshots holding open file descriptors on Linux after cleanup, releasing disk space without requiring a Gateway restart.
  [#201661](https://github.com/openclaw/openclaw/pull/201661).

  Thanks [@Alix-007](https://github.com/Alix-007).
- Keeps PostgreSQL state leases alive during lock contention, deadlocks, and serialization conflicts instead of dropping ownership.
  [#201853](https://github.com/openclaw/openclaw/pull/201853).

  Thanks [@VACInc](https://github.com/VACInc).
- Enables TCP keepalive and per-request deadlines on PostgreSQL bridge clients so a silent connection drop fails only the affected connection instead of resetting healthy workers.
  [#201856](https://github.com/openclaw/openclaw/pull/201856).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes PostgreSQL session-key repair and Doctor failing with an ambiguous `revision` column error when sessions have boards or progress cards.
  [#201857](https://github.com/openclaw/openclaw/pull/201857).

  Thanks [@VACInc](https://github.com/VACInc).
- Reopens and retries a dropped PostgreSQL connection once during state-lease heartbeats so transient disconnects do not stall lease renewal until restart.
  [#201858](https://github.com/openclaw/openclaw/pull/201858).

  Thanks [@VACInc](https://github.com/VACInc).
- Raises the database port and PostgreSQL backup row scan limit to 128 MiB so supported 100 MiB plugin blobs can be ported, backed up, and restored.
  [#201862](https://github.com/openclaw/openclaw/pull/201862).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes `openclaw database port --to sqlite` refusing fresh PostgreSQL installations due to config revision sequence allocation checks.
  [#201867](https://github.com/openclaw/openclaw/pull/201867).

  Thanks [@VACInc](https://github.com/VACInc).
- Gives large PostgreSQL schema migrations and search index rebuilds a one-hour SQL timeout budget while keeping ordinary queries on their existing limits.
  [#201869](https://github.com/openclaw/openclaw/pull/201869).

  Thanks [@VACInc](https://github.com/VACInc).
- Allows scheduled Git backups to capture PostgreSQL stores online while the Gateway is running instead of failing with an offline-ownership requirement.
  PostgreSQL restores and generic local snapshots still require offline custody.

  [#201870](https://github.com/openclaw/openclaw/pull/201870).

  Thanks [@VACInc](https://github.com/VACInc).
- Keeps retained shared-state writers working without a restart when another process creates a first-use PostgreSQL table.
  [#201877](https://github.com/openclaw/openclaw/pull/201877).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes updates from 2026.11.3 or older failing on official Node.js builds when shared state contains a legacy `sqlite_stat4` table.
  [#201914](https://github.com/openclaw/openclaw/pull/201914).

  Thanks [@steipete](https://github.com/steipete).
- Speeds up watched session updates on PostgreSQL by batching independent watcher cursor writes into a single database request.
  [#202092](https://github.com/openclaw/openclaw/pull/202092).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes config validation accepting reserved PostgreSQL schema prefixes such as `pg` or `pg_openclaw`, pointing directly to `database.postgres.schemaPrefix` before Gateway startup fails.
  [#202097](https://github.com/openclaw/openclaw/pull/202097).

  Thanks [@VACInc](https://github.com/VACInc).
- Updates the Git schema-inspection warning and update guide so PostgreSQL operators are told to run Doctor with writers stopped instead of expecting automatic migration at startup.
  [#202098](https://github.com/openclaw/openclaw/pull/202098).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes PostgreSQL-to-SQLite database porting copying data before failing on incompatible installation ownership, reporting the setting up front during both live runs and dry runs.
  [#202101](https://github.com/openclaw/openclaw/pull/202101).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes voice-session lookups and stale-session recovery on PostgreSQL so they use their partial indexes instead of scanning closed voice history.
  [#202103](https://github.com/openclaw/openclaw/pull/202103).

  Thanks [@VACInc](https://github.com/VACInc).
- Speeds up chat compaction on PostgreSQL by batching message reads instead of making one database round trip per short message.
  [#202104](https://github.com/openclaw/openclaw/pull/202104).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes `openclaw database ownership status` to display the recorded external supervisor for PostgreSQL shared state.
  [#202110](https://github.com/openclaw/openclaw/pull/202110).

  Thanks [@VACInc](https://github.com/VACInc).
- Stops SQLite-to-PostgreSQL database porting before moving data when an installed plugin's Doctor migration contract cannot load.
  [#202466](https://github.com/openclaw/openclaw/pull/202466).

  Thanks [@steipete](https://github.com/steipete) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes read-only CLI inspections such as dry-run plugin updates copying the entire shared state database beside a live Gateway, now reading directly through a read-only connection when the live owner is verified.
  [#202608](https://github.com/openclaw/openclaw/pull/202608).

  Thanks [@steipete](https://github.com/steipete).
- Fixes small PostgreSQL transcript rewrites briefly hiding messages from search until reindexing completes and ensures queue and archive totals return as numbers.
  [#202629](https://github.com/openclaw/openclaw/pull/202629).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes database ports reporting a failed memory index with retry advice when `memory.search.enabled` is false, now reporting memory search as disabled.
  [#202630](https://github.com/openclaw/openclaw/pull/202630).

  Thanks [@VACInc](https://github.com/VACInc).
- Documents how to rehearse an isolated PostgreSQL archive restore against a staging database while the production Gateway stays running.
  [#202704](https://github.com/openclaw/openclaw/pull/202704).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes `openclaw doctor --fix` reporting a newly imported legacy session as missing on PostgreSQL stores by validating against the configured database engine instead of the local SQLite anchor file.
  [#202710](https://github.com/openclaw/openclaw/pull/202710).

  Thanks [@VACInc](https://github.com/VACInc).
- Moves workspace lease ownership checks off the Gateway main thread onto the lease worker so publishing a session workspace on PostgreSQL does not stall other requests.
  [#202713](https://github.com/openclaw/openclaw/pull/202713).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes `openclaw backup create` failing with a 1 MiB manifest limit error on long-running installs by skipping the legacy `plugin-runtime-deps` cache.
  [#203923](https://github.com/openclaw/openclaw/pull/203923).

  Thanks [@sukhdeepjohar](https://github.com/sukhdeepjohar).
- Protects PostgreSQL updates by migrating private server-side copies during release trials so a failed upgrade rolls back cleanly to the original data and previous release.
  Restarts take longer and namespace names change on schema-changing updates; update any namespace-bound scripts to read the current anchor.

  [#204502](https://github.com/openclaw/openclaw/pull/204502).

  Thanks [@obviyus](https://github.com/obviyus).
- Releases the live SQLite read transaction before running backup integrity verification and compaction so concurrent writes do not stall WAL checkpoints.
  [#204907](https://github.com/openclaw/openclaw/pull/204907).

  Thanks [@obviyus](https://github.com/obviyus).
- Releases background SQLite integrity readers automatically when blocked WAL checkpoint pressure grows too high so normal reads and writes continue smoothly.
  [#204943](https://github.com/openclaw/openclaw/pull/204943).

  Thanks [@obviyus](https://github.com/obviyus).
- Restores the full source path and snapshot diagnostic when `openclaw backup sqlite create` fails on a corrupt SQLite database.
  [#205009](https://github.com/openclaw/openclaw/pull/205009).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps inactive chats eligible for cold storage after archiving, pinning, or unpinning them instead of resetting their activity timestamp.
  [#205026](https://github.com/openclaw/openclaw/pull/205026).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Automatically retries `openclaw backup create` when Gateway startup creates a new SQLite database mid-scan instead of exiting without an archive.
  [#207037](https://github.com/openclaw/openclaw/pull/207037).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops Gateway tool-usage retention from recreating empty SQLite directories for agents you already removed from config.
  [#207212](https://github.com/openclaw/openclaw/pull/207212).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes stopping the Gateway while transcript search index repair is running leaving the agent database without a clean-close seal.
  [#208594](https://github.com/openclaw/openclaw/pull/208594).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw doctor` and `openclaw update repair` failing on PostgreSQL installations that have an explicit auth profile order while the Gateway is stopped.
  Doctor now checks the auth order without clearing it, dropping agent anchors, or discarding update history.

  [#208889](https://github.com/openclaw/openclaw/pull/208889).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Gateway startup dropping its POSIX file locks on live SQLite state databases while checking database headers, preventing another process from modifying the database underneath a running Gateway.
  Non-SQLite files are still refused with the same Doctor guidance.

  [#208920](https://github.com/openclaw/openclaw/pull/208920).

  Thanks [@arifrhm](https://github.com/arifrhm).
- Fixes `openclaw doctor --repair --non-interactive --yes` on PostgreSQL skipping agent credential checks or reporting an internal ownership error instead of naming expired credentials when the Gateway is stopped.
  Doctor now identifies the affected agent profile and credential issue during repair.

  [#208963](https://github.com/openclaw/openclaw/pull/208963).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Git backup creation reporting success when a repository hook alters or unstages files, rejecting incomplete backup commits before pushing.
  [`937112e9eb`](https://github.com/openclaw/openclaw/commit/937112e9ebd00af57f454756cd7d3c387125357c).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes backup creation failing when concurrent scratch-directory repair runs during archive publication by retrying scratch allocation.
  [`d859986483`](https://github.com/openclaw/openclaw/commit/d85998648354063fcd3dbbf54956e81bb9149970).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Side-by-side updates and rollback


- Prevents `openclaw` from becoming unstartable if the first release-layout npm update is killed mid-conversion by using an atomic path exchange on macOS and supported Linux hosts.
  [#200273](https://github.com/openclaw/openclaw/pull/200273).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes updates aborting with a stale SQLite capture error when normal credential activity modifies `credentials.sqlite` between snapshot capture and Doctor admission.
  Automatic database rollback stays disabled for that update so a later failure cannot overwrite newer data with the stale backup.

  [#200328](https://github.com/openclaw/openclaw/pull/200328).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Tracks failed shell-completion and Gateway service-definition refreshes as owed update steps so `openclaw update` succeeds, `openclaw update status` reports them, and a later `openclaw update` or `openclaw update repair` retries them automatically.
  [#200331](https://github.com/openclaw/openclaw/pull/200331).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes killed pnpm, Bun, and non-journaled npm updates leaving `openclaw` missing and unrunnable by switching package replacement to an atomic exchange on macOS and supported Linux hosts.
  [#200366](https://github.com/openclaw/openclaw/pull/200366).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes the running Gateway restarting itself mid-update during `openclaw update --no-restart`, which could stall state handoff and roll the update back.
  [#200389](https://github.com/openclaw/openclaw/pull/200389).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes killed global npm updates leaving `openclaw` missing mid-swap by publishing the replacement package with a single atomic exchange on macOS and supported Linux hosts.
  [#200460](https://github.com/openclaw/openclaw/pull/200460).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw update` rolling back a completed core update when a follow-up plugin convergence or Doctor step throws without changing plugin records, recording the step as owed for a later `openclaw update` or `openclaw update repair`.
  [#200507](https://github.com/openclaw/openclaw/pull/200507).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw update repair` on Linux npm installs refusing to recover an interrupted update when the retained package journal points to an older lease store.
  [#200532](https://github.com/openclaw/openclaw/pull/200532).

  Thanks [@steipete](https://github.com/steipete).
- Lets the next `openclaw update` or `openclaw update repair` automatically settle leftover npm package publications after a killed update instead of requiring a manual external-runtime recovery command.
  If an interrupted update run still has unfinished recovery, one `openclaw update repair` clears it so updates can resume.

  [#200550](https://github.com/openclaw/openclaw/pull/200550).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Control UI updates on Linux global npm installs failing post-update Doctor when the outgoing Gateway writes to SQLite during shutdown, continuing with a warning while keeping automatic rollback from the stale backup disabled.
  [#200569](https://github.com/openclaw/openclaw/pull/200569).

  Thanks [@steipete](https://github.com/steipete).
- Fixes switching from a Git checkout to a package install rolling back when the old checkout wrapper cannot be removed and no Gateway restart was verified, keeping the new package with a warning naming the leftover wrapper path.
  [#200579](https://github.com/openclaw/openclaw/pull/200579).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Windows global npm updates rolling back during Doctor validation when a private plugin dependency such as `typebox` lives inside the staged package's nested `node_modules`.
  [#200595](https://github.com/openclaw/openclaw/pull/200595).

  Thanks [@steipete](https://github.com/steipete).
- Fixes switching from a dev checkout back to a package install failing the whole update if the old package link cannot be removed, keeping the verified package with a `package-backup-retention` warning naming the link to remove.
  [#200613](https://github.com/openclaw/openclaw/pull/200613).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw doctor --fix` on Linux failing to reclaim abandoned updater runtime directories when an unrelated root-owned Node process is running.
  [#200657](https://github.com/openclaw/openclaw/pull/200657).

  Thanks [@steipete](https://github.com/steipete).
- Keeps updates launched from OpenClaw 2026.11.5 recoverable if an update fails instead of crashing with a missing module error during rollback.
  [#200662](https://github.com/openclaw/openclaw/pull/200662).

  Thanks [@steipete](https://github.com/steipete).
- Lets a new `openclaw update` settle unfinished recovery from a previously killed update automatically when nothing needs manual repair, and names `openclaw update repair` when manual reconciliation is still required.
  [#200680](https://github.com/openclaw/openclaw/pull/200680).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes Windows manual cleanup commands printed by updates and Doctor so they can remove retained runtime directories with paths longer than 260 characters.
  [#200686](https://github.com/openclaw/openclaw/pull/200686).

  Thanks [@steipete](https://github.com/steipete).
- Allows one-off explicit `--tag` targets on the `extended-stable` channel without changing your saved channel.
  [#200726](https://github.com/openclaw/openclaw/pull/200726).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes `openclaw doctor --fix` and later updates on macOS failing to delete old updater runtime copies while node-host services or the macOS app are running.
  [#200732](https://github.com/openclaw/openclaw/pull/200732).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Lets a plain `openclaw update` automatically finish a previously killed update that had already installed the new version, started rolling back plugins, or left the Gateway stopped, without requiring `openclaw update repair`.
  [#200866](https://github.com/openclaw/openclaw/pull/200866).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Lets the next `openclaw update` on Linux and macOS settle a killed update automatically even after the machine restarts or loses power, without requiring `openclaw update repair`.
  [#200994](https://github.com/openclaw/openclaw/pull/200994).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Lets the next `openclaw update` automatically recover from a killed source-checkout update instead of requiring a manual `openclaw update repair`, unless the checkout was modified by hand afterward.
  [#201009](https://github.com/openclaw/openclaw/pull/201009).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes a single malformed retained-install marker aborting cleanup of other retired installations.
  [#201199](https://github.com/openclaw/openclaw/pull/201199).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Adds update compatibility bridges for OpenClaw 2026.10.33 so installations on the extended-stable channel can upgrade smoothly to newer builds.
  [#201309](https://github.com/openclaw/openclaw/pull/201309).

  Thanks [@steipete](https://github.com/steipete).
- Fixes updates from OpenClaw 2026.11.4 and older (and 2026.10 extended-stable) reporting failure when the previous Gateway left a plugin lifecycle lease behind by waiting for the lease to clear.
  [#201314](https://github.com/openclaw/openclaw/pull/201314).

  Thanks [@steipete](https://github.com/steipete).
- Fixes updates and read-only database inspections aborting when the Gateway is actively writing to a large agent database by taking a consistent SQLite read snapshot instead of giving up.
  [#201327](https://github.com/openclaw/openclaw/pull/201327).

  Thanks [@steipete](https://github.com/steipete).
- Fixes updates failing and leaving the Gateway stopped when an external script or monitoring tool opens OpenClaw's SQLite databases read-only during the update.
  [#201330](https://github.com/openclaw/openclaw/pull/201330).

  Thanks [@steipete](https://github.com/steipete).
- Fixes core updates with official npm plugins failing on read-only or symlinked `openclaw.json` files when the plugin update needs no configuration changes.
  [#201331](https://github.com/openclaw/openclaw/pull/201331).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Lets the next update automatically recover from an interrupted update even after a reboot renumbers the disk (such as macOS APFS) instead of blocking until you run `openclaw update repair`.
  [#201336](https://github.com/openclaw/openclaw/pull/201336).

  Thanks [@steipete](https://github.com/steipete).
- Shows the pending restart countdown and Hold 1 h button in the Control UI Inbox when an automatic update still needs a restart to finish plugin updates.
  The Inbox row stays visible and cannot be dismissed while the restart is waiting, held, or applying, with the earlier update outcome shown underneath.

  [#201354](https://github.com/openclaw/openclaw/pull/201354).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes scheduled automatic updates restarting early for owed plugin retries or cancelling a retry held with Hold 1 h outside the schedule window.
  Owed plugin retries now wait a full hour after the installing update, and held retries resume once when the hold ends.

  [#201355](https://github.com/openclaw/openclaw/pull/201355).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Stops plain `openclaw update` from settling a killed update automatically when the checkout build identity, partial clone state, or shared container process namespace is ambiguous, directing you to `openclaw update repair` instead.
  Also fixes a false history-repair warning on installations with 99 or more older update runs.

  [#201361](https://github.com/openclaw/openclaw/pull/201361).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes updates and rollbacks waiting through the maintenance-drain timeout on an already-stopped Gateway when local client credentials are unavailable.
  [#201496](https://github.com/openclaw/openclaw/pull/201496).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops failed updates from marking data at risk when a rollback check cannot read the database schema or has no pre-activation baseline, avoiding unnecessary `openclaw update repair` blocks.
  [#201498](https://github.com/openclaw/openclaw/pull/201498).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Checks recorded data-at-risk update marks against on-disk state automatically during `openclaw update` and `openclaw update repair`, clearing false marks when state is consistent.
  If real inconsistency is found, the update or repair still stops safely and points you to `openclaw triage` first.

  [#201668](https://github.com/openclaw/openclaw/pull/201668).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Deletes verified update backups and older updater backups automatically once the new version passes its health check, reporting freed space and naming any unverified files left behind.
  Already-current updates also clean up their temporary state capture when they finish.

  [#201711](https://github.com/openclaw/openclaw/pull/201711).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw update --tag` and update repair misclassifying version-like npm dist-tags as exact version numbers.
  [#201829](https://github.com/openclaw/openclaw/pull/201829).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops `openclaw update` from copying all databases when the installation is already up to date or the update is refused before changing state.
  [#201978](https://github.com/openclaw/openclaw/pull/201978).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes updates failing with `database is locked` when another tool briefly reads an OpenClaw database by waiting for short-lived readers to finish and naming the held database if the lock persists.
  [#202541](https://github.com/openclaw/openclaw/pull/202541).

  Thanks [@steipete](https://github.com/steipete).
- Clarifies `openclaw update migration-plan` help and refusal output so it clearly states the command is diagnostic only and directs users to `openclaw update`.
  [#202546](https://github.com/openclaw/openclaw/pull/202546).

  Thanks [@steipete](https://github.com/steipete).
- Fixes abandoned `openclaw-update-runtime` directories accumulating on busy hosts where other OpenClaw processes stay running, allowing updates and `openclaw doctor --fix` to reclaim them safely.
  [#202590](https://github.com/openclaw/openclaw/pull/202590).

  Thanks [@jalehman](https://github.com/jalehman).
- Retires leftover `.databases` update snapshot directories from earlier or failed updates once a later update is verified healthy, both automatically and via `openclaw update cleanup`.
  [#202591](https://github.com/openclaw/openclaw/pull/202591).

  Thanks [@jalehman](https://github.com/jalehman).
- Speeds up update recovery capture for large WhatsApp credential folders by batching disk flushes instead of flushing each file one by one.
  [#202696](https://github.com/openclaw/openclaw/pull/202696).

  Thanks [@steipete](https://github.com/steipete).
- Fixes updates being blocked on installs that have both a retired heartbeat setting and custom model capability overrides on a catalog-known model.
  [#202718](https://github.com/openclaw/openclaw/pull/202718).

  Thanks [@steipete](https://github.com/steipete).
- Fixes managed Git updates failing prematurely when a busy Gateway is still draining active work during restart, waiting for the new process to take over before verifying.
  [#202735](https://github.com/openclaw/openclaw/pull/202735).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Fixes update rollbacks leaving restored SQLite databases in DELETE journal mode on WAL filesystems, which previously caused repeated Doctor maintenance-lease failures.
  [#202801](https://github.com/openclaw/openclaw/pull/202801).

  Thanks [@yy19971996](https://github.com/yy19971996), [@vincentkoc](https://github.com/vincentkoc), and [@RomneyDa](https://github.com/RomneyDa).
- Keeps live Gateway writes moving during post-activation update verification by running cold integrity checks before taking an immediate SQLite write lock.
  [#202987](https://github.com/openclaw/openclaw/pull/202987).

  Thanks [@steipete](https://github.com/steipete).
- Fixes retried npm updates after a package rollback failing in live Doctor when acquiring the agent database maintenance lease.
  [#203024](https://github.com/openclaw/openclaw/pull/203024).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Updates the kept-backup cleanup hint after an update to tell you to run `openclaw gateway stop` before running `openclaw update cleanup --include-unmanifested`.
  [#203139](https://github.com/openclaw/openclaw/pull/203139).

  Thanks [@steipete](https://github.com/steipete).
- Fixes updates failing with `managed-service-stop-failed` on Linux systemd Gateways that OpenClaw relaunched under a compatible Node runtime.
  Installs already stuck on an older release need a one-time service refresh from a supported Node CLI or a manual npm update first.

  [#203152](https://github.com/openclaw/openclaw/pull/203152).

  Thanks [@steipete](https://github.com/steipete).
- Stops `openclaw update` before replacing the package when an unmanaged running Gateway would block a required database migration, showing the pending schema changes and Gateway PID so you can stop it first.
  [#203170](https://github.com/openclaw/openclaw/pull/203170).

  Thanks [@steipete](https://github.com/steipete).
- Stops update failure reports from repeating old step warnings after the final update result clears or replaces them.
  [#203173](https://github.com/openclaw/openclaw/pull/203173).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps shutdown restart-resume markers and subagent settlement loaded at startup so sessions interrupted during an in-place package replacement still resume afterward.
  [#203185](https://github.com/openclaw/openclaw/pull/203185).

  Thanks [@steipete](https://github.com/steipete).
- Stops automatic updates from retrying the same pre-change failure every hour by backing off from 1 hour up to once per day until a new release or manual `openclaw update` resets it.
  [#203236](https://github.com/openclaw/openclaw/pull/203236).

  Thanks [@steipete](https://github.com/steipete).
- Fixes failed Windows updates leaving the Gateway Scheduled Task disabled during rollback, bringing the previous Gateway back online automatically.
  Installs benefit once the updater being updated from includes this fix. Until then, recover manually with `schtasks /Change /TN "OpenClaw Gateway" /ENABLE` followed by `openclaw gateway start`.

  [#203264](https://github.com/openclaw/openclaw/pull/203264).

  Thanks [@steipete](https://github.com/steipete).
- Prepares global npm, pnpm, and Bun updates side by side while the current Gateway stays running, committing the trial once the new Gateway is ready or rolling back automatically if startup fails.
  [#203497](https://github.com/openclaw/openclaw/pull/203497).

  Thanks [@obviyus](https://github.com/obviyus).
- Retains the tail of failed build, install, or fetch output without terminal escape codes so `openclaw update` shows the actual error behind a failed release preparation.
  [#203502](https://github.com/openclaw/openclaw/pull/203502).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves `--accept-capabilities` plugin consent when updating through a running Gateway and refuses updates requested from a different checkout before changing releases.
  [#203504](https://github.com/openclaw/openclaw/pull/203504).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes chat-requested managed updates such as `/update` from Telegram failing with a locked SQLite database error and leaving the Gateway stopped.
  [#203555](https://github.com/openclaw/openclaw/pull/203555).

  Thanks [@steipete](https://github.com/steipete).
- Removes leftover `openclaw-update-runtime-*` directories left behind by earlier in-place updates during the next `openclaw update`, reclaiming roughly 640 MiB of disk space.
  [#203917](https://github.com/openclaw/openclaw/pull/203917).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Marks an update as failed and releases its preparation lock when the Gateway restarts after dying mid-preparation, so Settings no longer stays stuck on Updating.
  [#203925](https://github.com/openclaw/openclaw/pull/203925).

  Thanks [@obviyus](https://github.com/obviyus).
- Restores the previous version within ten minutes instead of twenty when a new release stalls after boot migration, reporting a clear failure message.
  [#203990](https://github.com/openclaw/openclaw/pull/203990).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows the actual startup failure, restored version, completed preparation steps, and clear Retry or Report update failure actions in Settings after an update rolls back.
  [#204054](https://github.com/openclaw/openclaw/pull/204054).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes clicking Update shortly after a Gateway start marking the running update as failed and interrupted even though it succeeds.
  [#204215](https://github.com/openclaw/openclaw/pull/204215).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Windows Gateways hanging after a rollback cleanup so a subsequent update can exit the old process and start the pending release.
  The serving Gateway needs this fix installed before it can release the launcher handle on exit.

  [#204224](https://github.com/openclaw/openclaw/pull/204224).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes repeated failure lines and misleading unavailable-health notices from Settings and `openclaw update status` after an update rolls back.
  The summary keeps the rollback cause, the running version, and one clear Retry next step.

  [#204253](https://github.com/openclaw/openclaw/pull/204253).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw update --tag <tgz>` starting a new release trial when the archive matches the already-installed version and build identity.
  Rebuilt archives with a different or missing build identity still update as before.

  [#204426](https://github.com/openclaw/openclaw/pull/204426).

  Thanks [@obviyus](https://github.com/obviyus).
- Reports final update and rollback outcomes from the serving Gateway so expired preparation locks or reused PIDs no longer overwrite a succeeded or rolled-back update as interrupted.
  [#204700](https://github.com/openclaw/openclaw/pull/204700).

  Thanks [@obviyus](https://github.com/obviyus).
- Checks database rollback safety before stopping the serving Gateway during updates, removes database size refusals, and handles healthy closed WAL databases without SHM files.
  Databases outside supported recovery paths are refused before shutdown with the affected path and next step.

  [#204752](https://github.com/openclaw/openclaw/pull/204752).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves warnings, failures, and recovery steps when update run history hits its size limit and shows a truncation count in `openclaw update status`.
  [#204794](https://github.com/openclaw/openclaw/pull/204794).

  Thanks [@EnesKartal](https://github.com/EnesKartal) and [@RomneyDa](https://github.com/RomneyDa).
- Keeps converted installations bound to their resident update launcher and prevents node-only hosts without a Gateway from being placed into unactivatable Gateway update trials.
  [#204866](https://github.com/openclaw/openclaw/pull/204866).

  Thanks [@obviyus](https://github.com/obviyus).
- Waits for retiring Gateway and CLI readers to close SQLite files before switching releases, preventing Windows `EPERM` startup failures on `openclaw.sqlite-wal` and stalled restarts.
  If an unmanaged foreground launcher exits before readiness, the previous runtime prints `openclaw gateway` as the recovery command.

  [#204868](https://github.com/openclaw/openclaw/pull/204868).

  Thanks [@obviyus](https://github.com/obviyus).
- Skips unreadable optional files and subdirectories such as `lost+found` or macOS `._*` files with a warning during post-upgrade startup instead of keeping the Gateway offline.
  Unreadable required database files or journals still refuse startup before copying.

  [#204908](https://github.com/openclaw/openclaw/pull/204908).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Publishes candidate-owned `.restore` manifests with hard-linked SQLite pre-images during update trials so rollbacks restore exact state without extra database byte copies.
  [#204915](https://github.com/openclaw/openclaw/pull/204915).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes first Gateway startup after upgrading failing with exit code 78 when valid `$include` config files live beside an external config root or inside a workspace.
  If a protected trial must rewrite an include outside launcher recovery paths, startup asks you to run `openclaw doctor --fix` before retrying.

  [#204916](https://github.com/openclaw/openclaw/pull/204916).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Allows Gateways to roll back and reopen SQLite and PostgreSQL databases across compatible additive schema changes when the recorded reader floor permits it.
  Incompatible schema changes still stop startup with a clear schema refusal.

  [#204956](https://github.com/openclaw/openclaw/pull/204956).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps a valid restored config in place after an update rollback instead of letting automatic recovery overwrite it with an incompatible backup from a newer version.
  [#204961](https://github.com/openclaw/openclaw/pull/204961).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves live `$include` config files unchanged when a post-upgrade startup check rejects an unsafe or unpublishable migration.
  If a changed include sits behind a symlinked directory or single-file mount, run `openclaw doctor --fix` before retrying.

  [#204979](https://github.com/openclaw/openclaw/pull/204979).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@daniel-lxs](https://github.com/daniel-lxs).
- Preserves source-conflict detection when a recovery backup changes during Gateway startup so startup exits cleanly before writing config.
  [#205012](https://github.com/openclaw/openclaw/pull/205012).

  Thanks [@obviyus](https://github.com/obviyus).
- Refuses startup recovery when the current config has lost `gateway.mode` and the only recovery backup belongs to a newer release.
  [#205073](https://github.com/openclaw/openclaw/pull/205073).

  Thanks [@obviyus](https://github.com/obviyus).
- Updates Gateway state migrations to run in place under exclusive database custody instead of copying the entire state tree, reducing disk and time overhead during updates.
  Only databases whose reader floor advances take a pre-release rollback image, using copy-on-write clones or byte copies for SQLite and namespace copies for PostgreSQL.

  [#205165](https://github.com/openclaw/openclaw/pull/205165).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the previous Gateway failing to restart after an update rollback because it rejected the restored credential database.
  [#205169](https://github.com/openclaw/openclaw/pull/205169).

  Thanks [@steipete](https://github.com/steipete).
- Fixes failed update rollbacks restoring stale build-global receipts or deleting stores created later by normal runtime, restoring only the failed release's recorded files instead.
  If a rollback manifest is invalid or incomplete, the launcher now fails visibly with recovery guidance rather than guessing.

  [#205578](https://github.com/openclaw/openclaw/pull/205578).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes chat-requested updates falsely reporting requester revocation for typed `<channel>:user:<id>` owners (such as Discord, Mattermost, Slack, and Teams) when that channel plugin has a pending state migration.
  [#205666](https://github.com/openclaw/openclaw/pull/205666).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes chat-requested updates rejecting a configured owner before Doctor runs when the config still contains the retired `skills.workshop` key.
  [#205669](https://github.com/openclaw/openclaw/pull/205669).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes subsequent `openclaw update` runs refusing with a manual repair prompt after a 2026.11.10 pnpm global update verified its new Gateway but left its plugin cohort reserved.
  [#205736](https://github.com/openclaw/openclaw/pull/205736).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes interrupted managed pnpm updates by tying recovery and final status recording to the installed generation after pnpm retires the previous versioned package root.
  Authenticated readiness and recorded build IDs are preserved across recovery.

  [#205849](https://github.com/openclaw/openclaw/pull/205849).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes chat-requested updates failing for configured Discord owners when both a pending Discord migration and the retired `skills.workshop` key are present.
  [#205850](https://github.com/openclaw/openclaw/pull/205850).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes `openclaw update` exiting with an error while polling a restarting Gateway when `gateway.auth.token` uses a store-backed SecretRef.
  [#205898](https://github.com/openclaw/openclaw/pull/205898).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw update` and `openclaw doctor --fix` leaving behind multi-gigabyte `openclaw-update-runtime-*` folders created by earlier releases.
  [#206124](https://github.com/openclaw/openclaw/pull/206124).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Stops unrelated unfinished update recovery records from blocking new release updates, marking stale runs as interrupted while keeping live lease and restore guards active.
  [#206295](https://github.com/openclaw/openclaw/pull/206295).

  Thanks [@obviyus](https://github.com/obviyus).
- Completes release update activation cleanly after a slow launcher response so `openclaw update --yes` stops hanging on restarting status once the new Gateway is healthy.
  [#206503](https://github.com/openclaw/openclaw/pull/206503).

  Thanks [@obviyus](https://github.com/obviyus).
- Joins the shared worker host cleanly at terminal shutdown so macOS updates and `openclaw doctor` runs no longer fail cleanup and roll back.
  [#206930](https://github.com/openclaw/openclaw/pull/206930).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes dev-channel Git updates leaving stale Git worktree registrations behind when a built candidate fails release checks and its staging files are deleted.
  [#207040](https://github.com/openclaw/openclaw/pull/207040).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes update preparation locks expiring during slow updates or being deleted by late cleanup, while safely reclaiming abandoned locks whose process ID has been reused.
  [#207139](https://github.com/openclaw/openclaw/pull/207139).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Uses short filenames with a `sources.json` map for update recovery database copies so updates no longer fail when the state directory path is deeply nested.
  [#207756](https://github.com/openclaw/openclaw/pull/207756).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Acknowledges update trials as soon as the Gateway first becomes ready instead of waiting for later startup completion, and adds active-work inventory counts to restart-signal logs to aid troubleshooting.
  [#207819](https://github.com/openclaw/openclaw/pull/207819).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes container-targeted Gateway commands such as `openclaw --container <name> gateway run` consuming host update trial starts and rolling back a newly staged host update.
  [#208271](https://github.com/openclaw/openclaw/pull/208271).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes candidate Doctor reporting pending recovery during updates on systems with six-digit or larger process IDs after the history writer misclassified the PID and service fingerprint as a token.
  [#208345](https://github.com/openclaw/openclaw/pull/208345).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes updates to candidates with a lower version label but newer state or agent database schemas running plugin migrations while the previous Gateway is still serving.
  [#208473](https://github.com/openclaw/openclaw/pull/208473).

  Thanks [@obviyus](https://github.com/obviyus).
- Refuses to stop a running Windows Gateway during an in-place update when an explicit timeout leaves too little time to complete the switch, advising you to retry with a longer or unset timeout once this check is installed in the active updater.
  Passing this check still cannot guarantee completion if storage stalls or a later step fails.

  [#208540](https://github.com/openclaw/openclaw/pull/208540).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Restores the previously configured update channel when `openclaw update --channel <name>` is refused, fails, or rolls back, while still-running, unknown, or forcibly killed CLI runs keep the requested channel saved.
  [#208628](https://github.com/openclaw/openclaw/pull/208628).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes OpenClaw.app leaving its local Gateway offline with a client credentials recovery error after an in-app update when the config still uses the legacy `allowPromptInjection` plugin hook permission.
  Doctor backs up the original config and migrates the existing grant or denial to `allowPromptModification`, while conflicting values still halt startup.

  [#209072](https://github.com/openclaw/openclaw/pull/209072).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Marks healthy core updates finished as soon as the Gateway passes readiness instead of leaving them stuck in a verifying state while post-ready plugin maintenance runs, and preserves exact retry commands if a plugin update fails.
  Ordinary boots still never inherit historical consent or rewrite settled update history.

  [#209205](https://github.com/openclaw/openclaw/pull/209205).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes a failed `openclaw update` leaving behind a full ~0.7 GB published release directory on disk while reporting that nothing changed.
  Abandoned candidate trees and their Git worktree registrations are now removed automatically while successful pending trials stay intact.

  [#209719](https://github.com/openclaw/openclaw/pull/209719).

  Thanks [@obviyus](https://github.com/obviyus).
- Packages the session transcript reader in the sealed worker runtime manifest so portable SQLite history reads work reliably.
  [`fddbaa7979`](https://github.com/openclaw/openclaw/commit/fddbaa7979f881eaffe8ed0d402a5ee4cd21584f).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Status, logs, and diagnostics


- Preserves SQLite contention errors and up to 12 stack frames inside saved update failure reports and repair prompts.
  [#200322](https://github.com/openclaw/openclaw/pull/200322).
- Fixes `openclaw update status` discarding completed update history if optional owed-step enrichment stalls until the command deadline.
  [#200431](https://github.com/openclaw/openclaw/pull/200431).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Summarizes expected plugin deferrals during update finalization as a single info message instead of repeating noisy per-plugin warning logs.
  [#200459](https://github.com/openclaw/openclaw/pull/200459).

  Thanks [@steipete](https://github.com/steipete).
- Fixes update reports listing an initial npm install attempt as failed after a fallback retry succeeded, reporting a recovery warning instead.
  [#200492](https://github.com/openclaw/openclaw/pull/200492).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw update status` repeatedly copying large state databases and timing out while the Gateway is running.
  [#200687](https://github.com/openclaw/openclaw/pull/200687).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw gateway status` and onboarding on Linux reporting `last exit 0, reason 0` for a running systemd Gateway that has never exited.
  [#200778](https://github.com/openclaw/openclaw/pull/200778).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds specific file-entry and stat details when an update refuses package replacement due to baseline package drift.
  [#200802](https://github.com/openclaw/openclaw/pull/200802).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw status` redacting the first word and truncating the conflict resolution hint when `OPENCLAW_GATEWAY_TOKEN` conflicts with `gateway.auth.token`.
  [#200940](https://github.com/openclaw/openclaw/pull/200940).

  Thanks [@etzelm](https://github.com/etzelm).
- Includes the specific unavailability reason in skipped restart-resume logs when an operator run's recovery source is missing.
  [#200942](https://github.com/openclaw/openclaw/pull/200942).

  Thanks [@steipete](https://github.com/steipete).
- Splits prepared-reply execution time from preparation time in slow chat-send logs and diagnostic events so normal agent turns are not misreported as preparation stalls.
  [#201011](https://github.com/openclaw/openclaw/pull/201011).

  Thanks [@steipete](https://github.com/steipete).
- Adds per-stage timing breakdowns to local sandbox unpause logs during GitHub publication so operators can see which step held the sandbox paused.
  [#201039](https://github.com/openclaw/openclaw/pull/201039).

  Thanks [@steipete](https://github.com/steipete).
- Includes affected row counts in slow SQLite write warnings so operators can size retention deletes and heavy writes.
  [#201143](https://github.com/openclaw/openclaw/pull/201143).

  Thanks [@steipete](https://github.com/steipete).
- Adds a copyable Read report command (`cat` on POSIX shells or PowerShell `Get-Content` on Windows) beside saved update report paths so pasting the output does not try to execute the Markdown file.
  [#201366](https://github.com/openclaw/openclaw/pull/201366).

  Thanks [@etzelm](https://github.com/etzelm).
- Lets bounded Prometheus metric families use available capacity under the 16,576-entry cap instead of starving smaller families behind unused reservations.
  Existing metric names, labels, and per-family ceilings stay unchanged.

  [#201743](https://github.com/openclaw/openclaw/pull/201743).

  Thanks [@steipete](https://github.com/steipete).
- Stops `openclaw logs` from printing raw JSON records containing hostnames and home paths for blank lines, formatting them as timestamp and level lines instead.
  [#201821](https://github.com/openclaw/openclaw/pull/201821).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto).
- Stops marking an update as "data at risk" when a migrated candidate Gateway starts on the new version but misses a post-restart readiness check.
  [#201894](https://github.com/openclaw/openclaw/pull/201894).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes `openclaw status --deep` telling you to add `--deep` while the Gateway is still starting, naming the startup phase that deferred the checks instead.
  [#202100](https://github.com/openclaw/openclaw/pull/202100).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes `openclaw update repair` hiding the failed update it repaired in the Control UI and `openclaw update status`, now labeling the run as a repair and keeping the original failure details visible.
  [#202558](https://github.com/openclaw/openclaw/pull/202558).

  Thanks [@steipete](https://github.com/steipete).
- Includes the bundled worker script name and Linux native thread ID in heavy SQLite reader warnings so operators can match them to kernel I/O counters.
  [#202580](https://github.com/openclaw/openclaw/pull/202580).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw update status` on PostgreSQL installs so it reads pending plugin and session migration warnings from the configured database and clears resolved warnings.
  [#203849](https://github.com/openclaw/openclaw/pull/203849).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Refuses `--full-integrity-check` up front on release-path updates where that flag does not run, pointing you to `openclaw doctor --fix --full-integrity-check` instead.
  [#203926](https://github.com/openclaw/openclaw/pull/203926).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds fallback class and main-or-worker thread labels to the `openclaw_child_process_spawn_total` Prometheus metric so operators can spot commands falling back to in-process spawning.
  [#204217](https://github.com/openclaw/openclaw/pull/204217).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw gateway status --deep` and `openclaw update status` failing when run as a service user from an unreadable working directory such as `/root`.
  [#204706](https://github.com/openclaw/openclaw/pull/204706).

  Thanks [@Anurag-5ingh](https://github.com/Anurag-5ingh).
- Fixes `openclaw update status` hiding the entire recovery-set list when one capture directory, capture root, or parent folder is unreadable.
  Unreadable entries are now reported beside the recovery sets that can still be verified.

  [#205039](https://github.com/openclaw/openclaw/pull/205039).

  Thanks [@SunnyShu0925](https://github.com/SunnyShu0925).
- Fixes `openclaw logs --follow` opening a new Gateway WebSocket connection on every poll and flooding the log with repeated connection lines.
  [#205320](https://github.com/openclaw/openclaw/pull/205320).

  Thanks [@obviyus](https://github.com/obviyus).
- Waits for required plugin work to finish before publishing the final update completion notice and shares one consistent update summary across CLI, status, Doctor history, and Control UI.
  Failed steps name their exact recovery command without rolling back a healthy core update.

  [#205987](https://github.com/openclaw/openclaw/pull/205987).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw update status --json` failing to read channel status with an invalid-request error when `--timeout` is 30 seconds or higher.
  [#206250](https://github.com/openclaw/openclaw/pull/206250).

  Thanks [@wangmiao0668000666](https://github.com/wangmiao0668000666).
- Makes `openclaw update --timeout` apply a single shared deadline across Gateway dispatch, status checks, restart requests, and consent retries instead of entering fixed longer waits, though it bounds only client Gateway waits rather than all preparation steps.
  [#206252](https://github.com/openclaw/openclaw/pull/206252).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw update` reports and `update --json` truncating the Doctor timing breakdown and slowest-contributions summary.
  [#206290](https://github.com/openclaw/openclaw/pull/206290).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Preserves and prints the Gateway's acknowledged update run ID in both human and JSON output when update status is unavailable or fails, including after capability-consent retries.
  An acknowledged run ID lets you inspect the update but does not by itself confirm completion.

  [#206562](https://github.com/openclaw/openclaw/pull/206562).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Avoids loading Gateway bootstrap modules during config preflight for non-Gateway CLI commands.
  [#206752](https://github.com/openclaw/openclaw/pull/206752).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Separates past non-retryable delivery failures from active unresolved dead letters in `openclaw health`, `status --deep`, and `status --all` so old receipts stop keeping queue warnings active.
  [#207897](https://github.com/openclaw/openclaw/pull/207897).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Removes noisy warnings from healthy `openclaw update status` checks, flags built Git installs with unverified runtime artifacts, and shows a management explanation instead of an update button in Control UI when an app or host owns updates.
  [#208359](https://github.com/openclaw/openclaw/pull/208359).

  Thanks [@obviyus](https://github.com/obviyus).
- Retains up to three nearby OpenClaw caller frames in main-thread stall profile reports so operators can identify which operation triggered a shared-helper stall.
  Longer caller chains share the 2 KiB report budget, so lower-ranked entries may truncate sooner.

  [#208503](https://github.com/openclaw/openclaw/pull/208503).

  Thanks [@steipete](https://github.com/steipete).
- Fixes failed early-release recovery startups leaving a phantom running update record in update status when lock acquisition or predecessor tracking fails.
  The original error remains visible in update status while acquired custody is still released cleanly.

  [#208794](https://github.com/openclaw/openclaw/pull/208794).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes early-release recovery leaving an update marked as running when writing its detail row fails.
  Recovery now still attempts to record the terminal outcome and preserves underlying storage or release errors in the recovery log.

  [#208912](https://github.com/openclaw/openclaw/pull/208912).

  Thanks [@vincentkoc](https://github.com/vincentkoc).




#### Messaging

Broad reliability, formatting, voice, and interactive control improvements across WhatsApp, Discord, Telegram, Slack, Matrix, Microsoft Teams, and other channels.



##### Channel commands, setup, and access


- Fixes `sessions cleanup --fix-dm-scope` retiring active DM sessions that are still matched by a route binding when the global DM scope is `main`.
  [#190813](https://github.com/openclaw/openclaw/pull/190813).

  Thanks [@zhangguiping-xydt](https://github.com/zhangguiping-xydt).
- Fixes messages sent right after `/stop` going unanswered when the Stop confirmation reply finishes delivering late.
  [#195612](https://github.com/openclaw/openclaw/pull/195612).

  Thanks [@amittell](https://github.com/amittell).
- Stops offering the message tool to sessions that have no supported reply route or configured outbound sender.
  [#197553](https://github.com/openclaw/openclaw/pull/197553).

  Thanks [@vincentkoc](https://github.com/vincentkoc), [@jalehman](https://github.com/jalehman), and [@GrahamMcBain](https://github.com/GrahamMcBain).
- Fixes Telegram, Discord, and Slack native commands failing after an unrelated plugin reloads and replaces the command registry.
  [#199743](https://github.com/openclaw/openclaw/pull/199743).

  Thanks [@555aaditya](https://github.com/555aaditya).
- Fixes slash commands mentioned in the middle of ordinary sentences executing as commands across Gateway and channel reply paths, interpreting them only when the message starts with `/`.
  [#200458](https://github.com/openclaw/openclaw/pull/200458).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes independent session creation failing with a false identity error for admitted unlinked channel users when an agent passes an external Team profile ID.
  [#200465](https://github.com/openclaw/openclaw/pull/200465).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes bare `/think` commands hanging with no reply in Telegram topics and aligns `/think` level pickers across Telegram, Discord, and Slack with the published model catalog.
  [#201254](https://github.com/openclaw/openclaw/pull/201254).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes using a command picker or sending a command like `/think` while an agent turn is running aborting the in-flight reply.
  [#201271](https://github.com/openclaw/openclaw/pull/201271).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes agent-authored callback buttons sent through the message tool so button taps return their callback value to the agent across Slack, Discord, Teams, Telegram, Feishu, Mattermost, and LINE.
  [#201764](https://github.com/openclaw/openclaw/pull/201764).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes queued channel requests refused after access revocation so the session owner sees why the run stopped and no literal `NO_REPLY` text is sent back to the channel.
  [#202252](https://github.com/openclaw/openclaw/pull/202252).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Telegram, Discord, and Mattermost `/models` pickers dropping discovered provider models after a runtime config change until the Gateway restarts.
  [#202781](https://github.com/openclaw/openclaw/pull/202781).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes Ask OpenClaw failing to list channels or show channel setup guides on multi-agent Gateways that configure `agents.defaults.systemAgent.agentId` without a default agent.
  [#204341](https://github.com/openclaw/openclaw/pull/204341).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes Codex browser sign-in links breaking in plain-text chats without buttons by preserving underscores and line breaks around the URL.
  [#204900](https://github.com/openclaw/openclaw/pull/204900).

  Thanks [@shu-chen-dot-ca](https://github.com/shu-chen-dot-ca).
- Admits verified Discord and Telegram owners listed in `commands.ownerAllowFrom` with full owner operator authority so tools like `github_publish` work from chat just like in Control UI.
  [#204904](https://github.com/openclaw/openclaw/pull/204904).

  Thanks [@obviyus](https://github.com/obviyus).
- Routes plain-text replies from the same sender in a bound channel directly to an ACP agent's pending question instead of queuing them behind the turn or sending them as a new prompt if cancelled.
  [#207035](https://github.com/openclaw/openclaw/pull/207035).

  Thanks [@DonnieFi](https://github.com/DonnieFi).
- Preserves count-path `session.message` and `sessions.changed` updates when session-store discovery runs concurrently so connected clients do not miss live updates.
  [#208004](https://github.com/openclaw/openclaw/pull/208004).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Telegram and Signal approval prompts sent to a different chat than the requesting run missing from that chat's history when the approver asks about them.
  [#208204](https://github.com/openclaw/openclaw/pull/208204).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes target-less message-tool sends from a WebChat turn in a channel-bound session leaking into the external group channel instead of staying in WebChat.
  [#208622](https://github.com/openclaw/openclaw/pull/208622).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes inbound channel turns failing until Gateway restart after a channel plugin reconnects its transport from an account-scheduled callback.
  Account-scheduled callbacks now run outside the scheduler job's closed async work scope.

  [#208736](https://github.com/openclaw/openclaw/pull/208736).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes typed chat replies not being accepted to answer pending interactive agent questions.
  [`5caa46fa1d`](https://github.com/openclaw/openclaw/commit/5caa46fa1db7fdfdc29aa0d2b2290219528a1995).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).



##### Discord and voice channels


- Fixes Discord voice run controls and realtime phone-call agent consultations failing on PostgreSQL-backed Gateways.
  [#189999](https://github.com/openclaw/openclaw/pull/189999).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes Discord realtime voice sessions blocking provider-side voice interruption when local `bargeIn` is disabled and `interruptResponseOnInputAudio` is enabled.
  [#197595](https://github.com/openclaw/openclaw/pull/197595).

  Thanks [@clawSean](https://github.com/clawSean).
- Fixes Discord messages silently failing without a busy notice when reply-session initialization exhausts its conflict retries.
  Equivalent nested session metadata written with a different key order no longer triggers repeated initialization conflicts.

  [#201363](https://github.com/openclaw/openclaw/pull/201363).

  Thanks [@steipete](https://github.com/steipete).
- Fixes multi-account Discord Gateways leaving some bot accounts stuck in READY timeouts after a network or DNS outage until a full Gateway restart.
  [#201415](https://github.com/openclaw/openclaw/pull/201415).

  Thanks [@obviyus](https://github.com/obviyus).
- Reduces Gateway CPU and memory copying during continuous Discord voice capture by transferring decoded audio buffers directly from the audio worker.
  [#201465](https://github.com/openclaw/openclaw/pull/201465).

  Thanks [@steipete](https://github.com/steipete).
- Fixes an ordinary message from another participant in a Discord guild channel steering into and replacing an active task instead of waiting for its own turn.
  Same-requester guidance and explicit commands keep their existing behavior.

  [#201518](https://github.com/openclaw/openclaw/pull/201518).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes already-admitted Talk consultations failing mid-run if their device is revoked before completion.
  New consultations still require fresh authorization, and explicit Stop still cancels pending approvals.

  [#201527](https://github.com/openclaw/openclaw/pull/201527).

  Thanks [@steipete](https://github.com/steipete).
- Reduces redundant media-provider discovery and transcription checks when refreshing Talk speech-to-text readiness.
  [#201702](https://github.com/openclaw/openclaw/pull/201702).

  Thanks [@steipete](https://github.com/steipete).
- Stops agent-authored Discord buttons and selects from expiring after 30 minutes or across Gateway restarts.
  [#201965](https://github.com/openclaw/openclaw/pull/201965).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes queued Discord messages still running after the sender loses channel access while waiting behind a busy turn, re-checking access when the queued turn starts.
  [#202330](https://github.com/openclaw/openclaw/pull/202330).

  Thanks [@obviyus](https://github.com/obviyus).
- Switches default OpenAI voice transcription to `gpt-transcribe` to cut non-speech hallucinations in Discord voice transcripts and applies hot-reloaded audio config without restarting the Gateway.
  [#202362](https://github.com/openclaw/openclaw/pull/202362).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes queued Talk voice consults failing for callers with read and talk access but without write permission.
  [#204036](https://github.com/openclaw/openclaw/pull/204036).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps long bold first-column table labels properly formatted across Discord's 2,000-character message split boundary instead of leaking asterisks or turning italic.
  [#205328](https://github.com/openclaw/openclaw/pull/205328).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Discord voice rooms ignoring live changes to audio transcription enablement or maximum upload size for new speakers until the bot rejoins.
  [#205925](https://github.com/openclaw/openclaw/pull/205925).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps accepted agent work running when a Gateway or Control UI Talk call ends, drops, or reconnects instead of canceling the run, while keeping Stop response and explicit aborts able to cancel it.
  [#206321](https://github.com/openclaw/openclaw/pull/206321).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Fixes Talk replies with fractional-millisecond timestamps, such as from iPhone Talk transcripts, failing to save to session history and disappearing after a reload.
  [#207876](https://github.com/openclaw/openclaw/pull/207876).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Fixes Discord quoting a single mention in an idle thread when `replyToMode` is set to `"batched"`.
  Lone mentions now receive an ordinary thread post while debounced multi-message bursts remain eligible for native replies.

  [#208923](https://github.com/openclaw/openclaw/pull/208923).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Discord dropping the forwarded quote when you send a forwarded message with a note and follow it with another direct message inside the debounce window.
  Each note now stays paired with its forwarded message within the batched turn.

  [#209126](https://github.com/openclaw/openclaw/pull/209126).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes a Discord channel that ignores messages addressed to other people dropping your earlier unmentioned request if you mention someone else in a follow-up within the debounce window.
  Your plain request now receives its reply while the message addressed to someone else still stays ignored.

  [#209237](https://github.com/openclaw/openclaw/pull/209237).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### IRC, Nostr, Tlon, and LINE


- Gives the unsaved changes notice its own row in the Nostr profile editor so Save & Publish no longer covers the text.
  [#203327](https://github.com/openclaw/openclaw/pull/203327).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes owner-targeted Nostr automation announcements failing with an invalid pubkey error by normalizing the `nostr:` route prefix.
  [#203409](https://github.com/openclaw/openclaw/pull/203409).

  Thanks [@chelsealong](https://github.com/chelsealong).
- Adds a three-minute total deadline to Tlon media downloads and cancels inbound image fetches when incoming work is abandoned.
  [#203928](https://github.com/openclaw/openclaw/pull/203928).

  Thanks [@pgondhi987](https://github.com/pgondhi987).
- Warns in the Tlon group DM approval prompt and channel documentation that ships invited after one-time approval can also trigger the agent.
  [#204126](https://github.com/openclaw/openclaw/pull/204126).

  Thanks [@joshavant](https://github.com/joshavant).
- Fixes LINE stripping spaces inside inline code cells when rendering Markdown tables in Flex cards and text fallbacks.
  [#205274](https://github.com/openclaw/openclaw/pull/205274).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes IRC status probes failing when a server enforces shorter nickname length limits.
  [`b4b0ae6a4c`](https://github.com/openclaw/openclaw/commit/b4b0ae6a4c96af37e128a6c149e7249a215d2024).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Matrix, Mattermost, and Feishu


- Fixes Feishu sending rich-text posts instead of static interactive cards when `renderMode` is set to `card` with preview streaming off and block streaming enabled.
  [#169681](https://github.com/openclaw/openclaw/pull/169681).

  Thanks [@Anurag-5ingh](https://github.com/Anurag-5ingh).
- Fixes Matrix polls and agent votes appearing as unsupported events in Element X.
  [#191700](https://github.com/openclaw/openclaw/pull/191700).

  Thanks [@chelsealong](https://github.com/chelsealong).
- Fixes Matrix replies that quote an earlier bot mention from triggering unintended bot turns in mention-only rooms.
  [#197091](https://github.com/openclaw/openclaw/pull/197091).

  Thanks [@Jo2234](https://github.com/Jo2234).
- Keeps `openclaw matrix doctor inspect` and `openclaw matrix doctor recover --account <id> --accept-snapshot-rollback` available during a deferred Matrix plugin migration so operators can recover from an unsafe crypto shutdown before running `openclaw update repair`.
  [#200805](https://github.com/openclaw/openclaw/pull/200805).

  Thanks [@steipete](https://github.com/steipete).
- Fixes queued recovery replies failing on Matrix and other channels when the original turn closes its channel consumer before the follow-up sends.
  [#201554](https://github.com/openclaw/openclaw/pull/201554).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Renders typed agent callback buttons on Mattermost and Feishu, and stops Mattermost from delivering each button click to the agent twice.
  [#201973](https://github.com/openclaw/openclaw/pull/201973).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows live progress previews in Matrix when progress streaming is enabled alongside `messages.visibleReplies` set to `message_tool`.
  [#203025](https://github.com/openclaw/openclaw/pull/203025).

  Thanks [@ericcurtin](https://github.com/ericcurtin).
- Keeps named Markdown links intact in one post when splitting long Mattermost file captions across messages.
  [#204955](https://github.com/openclaw/openclaw/pull/204955).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Feishu outbound attachments sent through the message tool ignoring an explicit `filename` override and falling back to the local file basename.
  [#205287](https://github.com/openclaw/openclaw/pull/205287).

  Thanks [@erywim](https://github.com/erywim).
- Fixes Matrix poll tallies miscounting or dropping votes when two answer IDs differ only by trailing spaces.
  [#205295](https://github.com/openclaw/openclaw/pull/205295).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Matrix poll tallies partially counting spoiled replacement ballots that include an unknown choice ID.
  [#205345](https://github.com/openclaw/openclaw/pull/205345).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes clicking Mattermost buttons returning a 404 error when the button value contains non-ASCII characters, spaces, or punctuation.
  [#206228](https://github.com/openclaw/openclaw/pull/206228).

  Thanks [@hannnnn-l](https://github.com/hannnnn-l).
- Fixes the first encrypted Matrix message sent after a restart being unreadable on recipient devices added while the bot was offline.
  [#206491](https://github.com/openclaw/openclaw/pull/206491).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes OpenClaw re-answering Matrix messages older than 30 days in quiet rooms after a Gateway restart or room join when replay tombstones had expired.
  [#208571](https://github.com/openclaw/openclaw/pull/208571).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes long Feishu replies stalling after ten minutes and posting a duplicate static card when the streaming window expires.
  [`0ff5c3354c`](https://github.com/openclaw/openclaw/commit/0ff5c3354cbb31f03c379c703e177aad1bd92b1c).
- Fixes Matrix DM replies leaving the original thread by preserving case-sensitive thread root IDs in session storage and repairing existing aliases from delivery metadata.
  [`ba731fb61d`](https://github.com/openclaw/openclaw/commit/ba731fb61d5b217551219d8f74981975f24637f0).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).



##### Message delivery, queuing, and formatting


- Fixes streamed fenced code blocks turning into plain prose or swallowing following paragraphs when a chunk boundary splits the fence marker line.
  [#190992](https://github.com/openclaw/openclaw/pull/190992).

  Thanks [@lhy-dcf](https://github.com/lhy-dcf).
- Renders formatting inside Markdown image alt text cleanly instead of showing literal asterisks, entities, or escape backslashes when an image is sent as text.
  [#196196](https://github.com/openclaw/openclaw/pull/196196).

  Thanks [@Chr0mium24](https://github.com/Chr0mium24).
- Fixes outbound messages silently dropping tables that lack a caption instead of rejecting the malformed table up front.
  Tables sent through the message action now require a caption so Slack and other channels do not report a message as sent without its table.

  [#196367](https://github.com/openclaw/openclaw/pull/196367).

  Thanks [@indra622](https://github.com/indra622).
- Fixes scripted `openclaw message send` calls writing directly to a resident Gateway session from the CLI process, preventing stale session state and transcript sequence collisions.
  [#199365](https://github.com/openclaw/openclaw/pull/199365).

  Thanks [@EnesKartal](https://github.com/EnesKartal) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes multi-megabyte outbound replies with spaces or non-ASCII text stalling the Gateway and spiking memory while splitting messages into chunks.
  [#199543](https://github.com/openclaw/openclaw/pull/199543).

  Thanks [@ericcurtin](https://github.com/ericcurtin).
- Fixes queued messages being silently dropped as withheld during temporary access-policy outages, keeping them queued for retry unless explicitly cancelled, revoked, or consumed.
  [#200433](https://github.com/openclaw/openclaw/pull/200433).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `claude-cli` WebChat turns dropping the final text answer when the agent sent an earlier non-final progress message through the `message` tool.
  [#200470](https://github.com/openclaw/openclaw/pull/200470).

  Thanks [@chaeyn](https://github.com/chaeyn).
- Fixes the first message sent while an agent database is still starting failing with a session-changed error by waiting for agent startup readiness before authorizing the chat.
  [#200510](https://github.com/openclaw/openclaw/pull/200510).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Records explicit end causes for queued messages, shows a clear notice in chat when a queued message could not run, and recovers acknowledged queued messages across unexpected Gateway crashes.
  [#200533](https://github.com/openclaw/openclaw/pull/200533).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes final text answers being lost after a Gateway restart interrupts sending on channels such as Telegram, WhatsApp, and iMessage by resending the saved reply once on recovery.
  Media, interactive controls, and tool-initiated message actions are not resent automatically, and channels with delivery reconciliation still check sent status first.

  [#200553](https://github.com/openclaw/openclaw/pull/200553).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes internal session-reconciliation instructions appearing in chat as large SYSTEM notices when resuming a goal or updating a watched session, hiding existing saved notices on reload while preserving history.
  [#200621](https://github.com/openclaw/openclaw/pull/200621).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes A2A tasks getting stuck unfinished when a peer sends a follow-up message in `steer` queue mode while the agent is still answering.
  [#200846](https://github.com/openclaw/openclaw/pull/200846).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes unconfirmed Discord subagent announcements being prematurely marked delivered when the requesting session had already read the child result in its transcript.
  [#201123](https://github.com/openclaw/openclaw/pull/201123).
- Fixes split backtick runs across streamed chunks breaking inline-code detection and leaving trailing TTS directives visible in replies.
  [#201266](https://github.com/openclaw/openclaw/pull/201266).

  Thanks [@qingminglong](https://github.com/qingminglong).
- Keeps channel transport metadata such as `messageId` on oversized `chat.history` placeholders so channel clients can still correlate large inbound messages.
  [#201698](https://github.com/openclaw/openclaw/pull/201698).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes follow-up chat messages being rejected when the previous run finishes between preparation and admission on both durable and in-memory sessions.
  [#201790](https://github.com/openclaw/openclaw/pull/201790).

  Thanks [@RomneyDa](https://github.com/RomneyDa), [@vincentkoc](https://github.com/vincentkoc), [@daniel-lxs](https://github.com/daniel-lxs), [@vyctorbrzezowski](https://github.com/vyctorbrzezowski), [@jesse-merhi](https://github.com/jesse-merhi), [@jacobtomlinson](https://github.com/jacobtomlinson), and [@sallyom](https://github.com/sallyom).
- Shows a retry progress notice in chats that display model-wait updates while Codex retries a request, clearing it once the reply arrives.
  [#202616](https://github.com/openclaw/openclaw/pull/202616).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes WhatsApp, Signal, iMessage, Matrix, Microsoft Teams, and Feishu group chats, as well as Slack and Discord DMs with DM history enabled, duplicating already-replayed session turns in the channel history block.
  [#202637](https://github.com/openclaw/openclaw/pull/202637).

  Thanks [@VACInc](https://github.com/VACInc).
- Stops the Codex harness from reposting images that the agent only inspected when the agent chooses to stay silent with `NO_REPLY`.
  [#204647](https://github.com/openclaw/openclaw/pull/204647).

  Thanks [@brandon-julio-t](https://github.com/brandon-julio-t).
- Fixes the message tool turning literal backslashes in poll questions and options, such as `C:\notes`, into newlines.
  [#205352](https://github.com/openclaw/openclaw/pull/205352).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps short inline code spans together in one streamed reply block when a clean boundary fits so channels like Telegram do not show broken backticks.
  [#205414](https://github.com/openclaw/openclaw/pull/205414).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes a callback reference leak when retrying a shared queued follow-up turn fails partway through, preventing plugin cleanup from stalling.
  [#205988](https://github.com/openclaw/openclaw/pull/205988).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes rotating an A2A peer's inbound token with `openclaw channels add` clearing the peer's saved URL and outbound credential.
  [#206398](https://github.com/openclaw/openclaw/pull/206398).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops hidden helper subagents from posting raw background-command wake reports directly to your chat so only the parent agent's summary appears.
  Visible spawned sessions, thread-bound helpers, and persistent ACP sessions keep replying in their own conversations.

  [#206570](https://github.com/openclaw/openclaw/pull/206570).

  Thanks [@stealthybear](https://github.com/stealthybear).
- Replaces raw internal steering receipt timeout errors in chat with a plain notice telling you the input could not be confirmed and was not sent again.
  The underlying runtime error is still logged as a Gateway diagnostic warning, and the running tool call is not interrupted.

  [#207150](https://github.com/openclaw/openclaw/pull/207150).

  Thanks [@brandon-julio-t](https://github.com/brandon-julio-t).
- Posts a clear failure notice in chat when a channel-delivered subagent report turn fails before starting, and sends direct-message completions as plain text when a reply is owed.
  [#207194](https://github.com/openclaw/openclaw/pull/207194).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows background-result session appends through the outbound delivery fence so automation notices arrive in chat before the agent's reply instead of after.
  [#207445](https://github.com/openclaw/openclaw/pull/207445).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows typing indicators while a parent turn waits on spawned subagents across every channel that supports guarded typing, such as Discord, instead of only Telegram.
  [#207483](https://github.com/openclaw/openclaw/pull/207483).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `.xpi`, `.jar`, and `.apk` files being renamed to `.zip` when agents send them through the media store.
  [#207487](https://github.com/openclaw/openclaw/pull/207487).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Discord direct messages not showing typing indicators while a parent turn waits on a subagent or resumes after it finishes.
  [#207501](https://github.com/openclaw/openclaw/pull/207501).

  Thanks [@obviyus](https://github.com/obviyus).
- Reports when a `message_sending` hook intentionally cancels an outbound Gateway send instead of returning a generic unavailable delivery error.
  [#207714](https://github.com/openclaw/openclaw/pull/207714).

  Thanks [@volodymyrkatkalov](https://github.com/volodymyrkatkalov).
- Filters tagged `<final>NO_REPLY</final>` markers out of Control UI, Android, and macOS chat transcripts and streaming previews so duplicate silent replies no longer appear after a message-tool send.
  [#207738](https://github.com/openclaw/openclaw/pull/207738).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Queues messages sent through `sessions.create` for an active chat using the same policy as `chat.send` so follow-ups do not interrupt the active transcript writer.
  [#207800](https://github.com/openclaw/openclaw/pull/207800).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes messages sent by an isolated automation through the message tool missing from the receiving chat's model history, so later replies have context for what was sent.
  [#208049](https://github.com/openclaw/openclaw/pull/208049).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes plugin send actions such as Telegram recording the same visible message twice in the destination chat's model history.
  [#208130](https://github.com/openclaw/openclaw/pull/208130).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes messages delivered by isolated agent runs, cron announces, or recovery sends missing from the receiving chat's conversation history when the user replies.
  [#208169](https://github.com/openclaw/openclaw/pull/208169).

  Thanks [@obviyus](https://github.com/obviyus).
- Delivers every overflowed queued message in full to the agent under the default summarize queue policy instead of truncating overflow messages to 160-character previews or dropping older overflow entries.
  [#208259](https://github.com/openclaw/openclaw/pull/208259).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes OpenClaw dropping real final answers that partially repeat text sent earlier through the message tool, now suppressing duplicates only on exact text matches.
  [#208260](https://github.com/openclaw/openclaw/pull/208260).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes agents assuming a user saw a final reply that the messaging channel permanently rejected, now recording the delivery failure so later turns reflect what happened.
  [#208328](https://github.com/openclaw/openclaw/pull/208328).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the Gateway returning final 404 errors that cause webhook providers to drop deliveries while crash-loop safe mode is holding channel accounts stopped.
  [#208356](https://github.com/openclaw/openclaw/pull/208356).

  Thanks [@brandon-julio-t](https://github.com/brandon-julio-t).
- Reports an explicit full-queue error when `sessions_send` with `mode` set to `notify` hits the 20-event limit on a target session instead of returning a generic unqueued message.
  [#208411](https://github.com/openclaw/openclaw/pull/208411).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes chats receiving a progress update and never getting the final report when the model returns an empty response right after sending the update.
  [#208462](https://github.com/openclaw/openclaw/pull/208462).

  Thanks [@VACInc](https://github.com/VACInc).



##### Slack and Microsoft Teams


- Displays streamed reasoning in Slack as live task rows and rolls long native streams into continuation messages instead of truncating reasoning bursts after the opening sentence.
  [#143882](https://github.com/openclaw/openclaw/pull/143882).

  Thanks [@n1hility](https://github.com/n1hility) and [@sallyom](https://github.com/sallyom).
- Fixes Microsoft Teams sending a duplicate reply when progress streaming finishes and Teams rejects the reformatted final message.
  [#158429](https://github.com/openclaw/openclaw/pull/158429).

  Thanks [@ericcaiwx-star](https://github.com/ericcaiwx-star).
- Stops listing conversations from blocking the Gateway main thread when thousands of Slack-bound conversations are present.
  Returned results and access checks remain unchanged.

  [#196089](https://github.com/openclaw/openclaw/pull/196089).

  Thanks [@arcabotai](https://github.com/arcabotai).
- Fixes an unauthorized Slack button press replacing the agent's question and buttons for everyone in the thread with a permission-denied message.
  The denial and other private button feedback now appear only to the person who pressed, leaving the question intact for authorized participants.

  [#201371](https://github.com/openclaw/openclaw/pull/201371).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Microsoft Teams dropping the fallback message when Teams rejects the end of a streamed reply, delivering the rest of the answer as a normal message.
  [#202368](https://github.com/openclaw/openclaw/pull/202368).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds a Slack `channel-list` action so agents can discover readable channels, plus an optional `readAs` parameter (`bot` or `user`) on `read` and `channel-list` to choose which token reads them.
  [#202410](https://github.com/openclaw/openclaw/pull/202410).

  Thanks [@jalehman](https://github.com/jalehman).
- Scopes Microsoft Teams reply attachments to the replying agent's media roots so replies cannot load local files from another session's sandbox.
  [#204026](https://github.com/openclaw/openclaw/pull/204026).

  Thanks [@pgondhi987](https://github.com/pgondhi987).
- Rejects Slack reaction, pin, membership, edit, delete, and interaction events when their conversation type cannot be determined instead of falling back to channel permissions.
  Grant `channels:read`, `groups:read`, and `mpim:read` scopes in your Slack app manifest if these events are dropped.

  [#204444](https://github.com/openclaw/openclaw/pull/204444).

  Thanks [@pgondhi987](https://github.com/pgondhi987).
- Fixes newly posted Microsoft Teams polls rejecting the first vote with a missing-poll error before registration finishes.
  [#205240](https://github.com/openclaw/openclaw/pull/205240).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes later Slack mentions seeing the original unedited thread starter for up to six hours when automatic room history is disabled.
  [#208067](https://github.com/openclaw/openclaw/pull/208067).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes queued replies in Slack Agent View landing in a different DM thread when direct replies are set to `all` and the answer contains a reply tag pointing elsewhere.
  [#208404](https://github.com/openclaw/openclaw/pull/208404).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes queued replies in Slack group DMs configured for batched threading posting at the chat root instead of threading under the triggering message.
  [#208587](https://github.com/openclaw/openclaw/pull/208587).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes mention-gated Slack channels ignoring follow-up messages without an extra @mention inside threads that the bot itself started after the bot has already replied.
  Starting a thread alone does not count as participation, and `requireMentionInBotThreads` set to `true` still requires a mention.

  [#209278](https://github.com/openclaw/openclaw/pull/209278).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes mention-gated Slack channels ignoring a reply to the bot when the sender checks Also send to channel.
  An explicit `requireMentionInBotThreads` setting of `true` still takes precedence.

  [#209441](https://github.com/openclaw/openclaw/pull/209441).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Telegram


- Fixes Telegram messages sent in bot-private DM topics dropping linked requester and operator identity.
  [#198832](https://github.com/openclaw/openclaw/pull/198832).

  Thanks [@dankarization](https://github.com/dankarization).
- Fixes Telegram chats and topics stalling behind a message whose attachment repeatedly fails to download, so later messages continue to be answered.
  [#200682](https://github.com/openclaw/openclaw/pull/200682).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Telegram bot accounts silently stopping message intake after Telegram resets update IDs following an idle period.
  [#201167](https://github.com/openclaw/openclaw/pull/201167).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Telegram forum-topic sessions repeating already-replayed user and assistant turns in the conversation context block on every turn.
  [#202542](https://github.com/openclaw/openclaw/pull/202542).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes Telegram CLI sends with attachments failing when a Gateway has explicit ownership and multiple agents, staging media under the selected agent's workspace media policy.
  [#202868](https://github.com/openclaw/openclaw/pull/202868).

  Thanks [@moonbow0407](https://github.com/moonbow0407).
- Preserves numbering on ordered lists in Telegram rich messages, including nested numbered lists and HTML lists with custom starting numbers.
  [#204343](https://github.com/openclaw/openclaw/pull/204343).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes streamed Telegram replies splitting block-level HTML tags such as `<details>`, `<ul>`, `<table>`, and `<aside>` across separate messages and showing raw markup.
  [#205318](https://github.com/openclaw/openclaw/pull/205318).

  Thanks [@websirnik](https://github.com/websirnik).
- Fixes Telegram delivery receipts and progress callbacks claiming every page of a split reply carried a native reply reference when it did not.
  [#205439](https://github.com/openclaw/openclaw/pull/205439).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Sends a clear reply on Telegram when an explicit `/followup` is dropped because the session queue is full with `drop` set to `new`.
  [#207449](https://github.com/openclaw/openclaw/pull/207449).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops Telegram DM topics that have their own session from resending earlier messages in the conversation context block on every turn.
  [#207684](https://github.com/openclaw/openclaw/pull/207684).

  Thanks [@stealthybear](https://github.com/stealthybear).
- Fixes queued `/followup` replies in Telegram losing the sender's quoted text selection when another turn is running with `replyToMode` set to `all`.
  [#208064](https://github.com/openclaw/openclaw/pull/208064).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes false delivery-failed alerts when an automation running in a Telegram topic posts its report through the message tool.
  [#208102](https://github.com/openclaw/openclaw/pull/208102).

  Thanks [@stealthybear](https://github.com/stealthybear).
- Fixes Telegram forum topic messages leaking into Home chat history when Home retains a stale participant link for that topic, though previously copied entries are not retroactively removed.
  Genuine IRC direct messages configured to share Home history continue to work as before.

  [#208778](https://github.com/openclaw/openclaw/pull/208778).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Retries Telegram replies automatically when the connection resets during the TLS handshake before the message is sent.
  [`adff2fb235`](https://github.com/openclaw/openclaw/commit/adff2fb2354d012bda380f4a5e3d3fa81c1ccee6).

  Thanks [@VACInc](https://github.com/VACInc) and [@RomneyDa](https://github.com/RomneyDa).



##### WhatsApp, Signal, and SMS


- Fixes explicit WhatsApp group reactions to the triggering message silently failing to attach because the original sender was omitted.
  [#190121](https://github.com/openclaw/openclaw/pull/190121).

  Thanks [@brandon-julio-t](https://github.com/brandon-julio-t).
- Stops repeated WhatsApp reconnects from filling the agent session event queue with duplicate connection notices and crowding out other notices.
  [#191037](https://github.com/openclaw/openclaw/pull/191037).

  Thanks [@ericcurtin](https://github.com/ericcurtin).
- Fixes Signal `/approve` commands and approval reactions waiting behind the blocked turn or failing for UUID approvers.
  [#194034](https://github.com/openclaw/openclaw/pull/194034).

  Thanks [@JGSphaela](https://github.com/JGSphaela).
- Fixes inbound Twilio MMS photos appearing as attachment unavailable by allowing Twilio's redirect to `mms.twiliocdn.com`.
  [#200890](https://github.com/openclaw/openclaw/pull/200890).

  Thanks [@deepujain](https://github.com/deepujain).
- Fixes shared WhatsApp contact cards losing folded names or phone numbers that span multiple vCard lines.
  [#205215](https://github.com/openclaw/openclaw/pull/205215).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes WhatsApp inbound message batching dropping shared contact card details when a follow-up message arrives within the debounce window.
  [#205254](https://github.com/openclaw/openclaw/pull/205254).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes shared WhatsApp contacts corrupting names or phone numbers when a quoted vCard parameter contains a colon.
  [#205294](https://github.com/openclaw/openclaw/pull/205294).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves column spacing and trailing spaces inside Markdown code tables when WhatsApp splits long messages across chunks.
  [#205327](https://github.com/openclaw/openclaw/pull/205327).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes WhatsApp group messages dropping recipient mention metadata when a member's phone number is formatted in italics.
  [#205355](https://github.com/openclaw/openclaw/pull/205355).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves trailing spaces and whitespace-only monospace ranges in Signal inline code cells at the end of messages or chunks.
  [#205359](https://github.com/openclaw/openclaw/pull/205359).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Identifies the audio as media and the caption as text in send order on combined WhatsApp delivery receipts for captioned voice notes.
  [#205381](https://github.com/openclaw/openclaw/pull/205381).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes a WhatsApp attachment that fails to decrypt crashing the Gateway in a restart loop.
  [#206815](https://github.com/openclaw/openclaw/pull/206815).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes coalesced WhatsApp DM replies sent while another turn is running arriving unquoted instead of quoting the latest message under `replyToMode` set to `batched`.
  [#208532](https://github.com/openclaw/openclaw/pull/208532).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes WhatsApp bots quoting follow-up messages when `channels.whatsapp.replyToMode` is explicitly set to `"off"` and the incoming message used WhatsApp Reply.
  Leaving the setting unset preserves the existing follow-up quoting behavior.

  [#208745](https://github.com/openclaw/openclaw/pull/208745).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes WhatsApp logins and reconnects failing with connection errors after WhatsApp retired the pinned client version, fetching the live WhatsApp Web revision automatically without requiring a relink.
  If WhatsApp does not respond within 10 seconds, connection falls back to the bundled version and logs a warning.

  [#209941](https://github.com/openclaw/openclaw/pull/209941).

  Thanks [@obviyus](https://github.com/obviyus).




#### Memory

Stronger Knowledge workflows, faster and fresher memory indexing, and better session recall across SQLite and PostgreSQL backends.



##### Knowledge and scribes


- Fixes `wiki_search` timing out and `wiki.search` hanging while a large Memory Wiki import compiles by answering immediately from existing pages while syncing in the background.
  [#188256](https://github.com/openclaw/openclaw/pull/188256).

  Thanks [@Baumus](https://github.com/Baumus).
- Fixes scheduled Knowledge scribes stopping after one item instead of processing their target batch size per run, and updates unedited saved scribe instructions automatically.
  [#199744](https://github.com/openclaw/openclaw/pull/199744).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes Knowledge memory saving noisy step-by-step progress updates so recall and entity pages focus on decisions, user preferences, and finished outcomes.
  [#200333](https://github.com/openclaw/openclaw/pull/200333).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes agents frequently failing their first `knowledge_remember`, `knowledge_lookup`, and `knowledge_grep` calls by showing exact call shapes in the Knowledge memory prompt.
  [#200339](https://github.com/openclaw/openclaw/pull/200339).

  Thanks [@jalehman](https://github.com/jalehman).
- Adds a Learn from Slack scribe to Knowledge so you can ingest decisions, commitments, plans, and project updates from Slack channels on demand or on a schedule, with opt-in switches for your user token and DMs.
  Reads only through the Slack plugin and never sends or edits messages in Slack.

  [#202411](https://github.com/openclaw/openclaw/pull/202411).

  Thanks [@jalehman](https://github.com/jalehman).
- Lets you change an ongoing Knowledge scribe's schedule and time zone directly from its detail view without breaking its access to Knowledge.
  [#202416](https://github.com/openclaw/openclaw/pull/202416).

  Thanks [@jalehman](https://github.com/jalehman).
- Starts Knowledge storage and its registry on first use and retires idle unwatched workers after 60 seconds in Gateway `lean` mode (selected automatically under 8 GiB of memory), while keeping watched vaults live and standard mode unchanged.
  Plugin authors can also read and subscribe to the Gateway resource profile through `openclaw/plugin-sdk/resource-profile`.

  [#202478](https://github.com/openclaw/openclaw/pull/202478).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes the Knowledge Consolidation scribe stopping at claim linking due to invalid subject page ID fields and unsupported fingerprint requirements in the bundled skill instructions.
  [#202724](https://github.com/openclaw/openclaw/pull/202724).

  Thanks [@jalehman](https://github.com/jalehman).
- Speeds up Knowledge project recall after vault edits by avoiding redundant directory walks and validation of unchanged records.
  [#202757](https://github.com/openclaw/openclaw/pull/202757).

  Thanks [@steipete](https://github.com/steipete).
- Gives the Knowledge store name and sharing details their own row on phones so full names remain readable without truncation.
  [#203636](https://github.com/openclaw/openclaw/pull/203636).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes fresh Knowledge chats with Tool Search turned off falsely rejecting the first message as exceeding the context window.
  [#204925](https://github.com/openclaw/openclaw/pull/204925).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Honors `agents.defaults.systemAgent` as the operator default for Knowledge session actions on explicit-ownership installs with multiple agents.
  Installs without a configured system agent still require choosing an agent explicitly.

  [#205394](https://github.com/openclaw/openclaw/pull/205394).

  Thanks [@yy19971996](https://github.com/yy19971996) and [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes published Knowledge pages reporting missing links or failing verification when they cite a claim ID that has been superseded.
  [#208061](https://github.com/openclaw/openclaw/pull/208061).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Memory import, trust, and dreaming


- Stops Active Memory from repeating the missing private-transcript-recall warning on every turn, logging it once per memory provider and agent instead.
  [#198438](https://github.com/openclaw/openclaw/pull/198438).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes unused Code Mode tool lookups tainting a turn as untrusted external content and quarantining later owner-requested memory writes.
  Consumed or emitted external metadata, MCP declarations, and network tool results keep their provenance protections.

  [#201519](https://github.com/openclaw/openclaw/pull/201519).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Aligns the Import memory introductory sentence with the import sections below it on phones.
  [#203293](https://github.com/openclaw/openclaw/pull/203293).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps short destination agent names and paths beside their labels on phones in Memory import.
  [#203630](https://github.com/openclaw/openclaw/pull/203630).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps `MEMORY.md` edits trusted for automatic context when a Gateway owner's background command finishes and wakes their own WebChat session.
  Guest, tainted, and cross-session completions remain untrusted.

  [#204785](https://github.com/openclaw/openclaw/pull/204785).

  Thanks [@EnesKartal](https://github.com/EnesKartal) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes Dream Diary entries being dropped on full 512-entry recall stores by completing both Light and REM ingestion before Light selects diary sources.
  [#205016](https://github.com/openclaw/openclaw/pull/205016).

  Thanks [@Companion](https://github.com/Companion).



##### Memory indexing and storage backends


- Fixes heading-only memory files with CJK headings merging into oversized embedding chunks that exceed the weighted character budget.
  Existing v6 memory indexes rebuild automatically on upgrade to apply the corrected chunk boundaries.

  [#198996](https://github.com/openclaw/openclaw/pull/198996).

  Thanks [@RileyJJY](https://github.com/RileyJJY).
- Fixes memory searches falsely reporting stale results right after a foreground index repair while still reindexing edits that arrive after the scan.
  [#201329](https://github.com/openclaw/openclaw/pull/201329).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Lets a memory slot owner query other enabled memory plugins as passive backends so fusion memory plugins can combine multiple stores without granting tools, hooks, or prompt injection to the backend plugins.
  Fusion slot owners opt in with `memoryBackends: true` in their manifest, and operators can exclude or opt in individual plugins with `plugins.entries.<id>.memoryBackend`.

  [#201340](https://github.com/openclaw/openclaw/pull/201340).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes `openclaw memory index` running out of worker memory on PostgreSQL agent stores with large chat histories.
  [#201826](https://github.com/openclaw/openclaw/pull/201826).

  Thanks [@Vaibhav2824](https://github.com/Vaibhav2824).
- Keeps memory scope hashes stable across locale changes and Unicode path orderings so existing indexes recover cleanly after upgrading.
  [#201865](https://github.com/openclaw/openclaw/pull/201865).

  Thanks [@sunlit-deng](https://github.com/sunlit-deng).
- Lets `openclaw memory index --force` rebuild PostgreSQL vector and keyword search indexes after changing embedding dimensions or switching tokenizers.
  [#201871](https://github.com/openclaw/openclaw/pull/201871).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes `@openclaw/memory-lancedb` failing to load on macOS arm64, Linux arm64, and Windows by restoring install-time platform binding selection and shrinking the package from about 82 MB to 150 KB.
  [#203539](https://github.com/openclaw/openclaw/pull/203539).

  Thanks [@steipete](https://github.com/steipete) and [@wr-web](https://github.com/wr-web).
- Fixes an idle Gateway running under Bun burning CPU by scanning deep directory trees that shallow `extraPaths` memory patterns can never match.
  [#205478](https://github.com/openclaw/openclaw/pull/205478).

  Thanks [@Israel-Kli](https://github.com/Israel-Kli).
- Fixes Gateway plugin reloads stalling for up to 90 seconds waiting on an obsolete background memory embedding job instead of canceling it when the index manager closes.
  [#205832](https://github.com/openclaw/openclaw/pull/205832).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes memory indexing silently truncating long notes when using a small LM Studio embedding context by splitting documents to fit the preloaded context.
  Run `openclaw memory index --force` to rebuild an existing index after updating.

  [#205968](https://github.com/openclaw/openclaw/pull/205968).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw memory status` hitting a stack overflow and reporting a null file count in very large memory directories.
  [#206011](https://github.com/openclaw/openclaw/pull/206011).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Remembers when an implicit OpenAI-compatible endpoint refuses embedding requests and degrades cleanly to keyword search instead of pausing memory search or repeating refused calls.
  Temporary errors like rate limits or server faults still retry after the readiness window, and explicitly configured embedding providers are unaffected.

  [#206582](https://github.com/openclaw/openclaw/pull/206582).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps `openclaw doctor --lint --all` and `ltm stats` strictly read-only on `memory-lancedb` table directories instead of creating custody lock folders or missing directories.
  [#207559](https://github.com/openclaw/openclaw/pull/207559).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows the installed memory engine's display name in Memory Overview instead of its raw ID, appending the ID in parentheses only when two installed engines share the same name.
  [#208009](https://github.com/openclaw/openclaw/pull/208009).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Avoids re-exporting unchanged session transcripts on every batch during offline `openclaw memory session-backfill --apply`, cutting elapsed time and CPU usage on large retained sessions.
  [#208434](https://github.com/openclaw/openclaw/pull/208434).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the first chat after Gateway startup stalling for minutes on agents with large unindexed session histories while memory catch-up scans transcript sizes.
  Unindexed sessions still queue for background indexing without blocking the first reply.

  [#209073](https://github.com/openclaw/openclaw/pull/209073).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Session recall, compaction, and context


- Cuts Gateway main-thread memory usage during long-lived session compaction by roughly tenfold and speeds up large-session compaction by about twofold without holding the entire history in memory.
  [#201304](https://github.com/openclaw/openclaw/pull/201304).

  Thanks [@jalehman](https://github.com/jalehman).
- Reduces Gateway CPU and memory work during session history searches on large rosters by preparing and filtering candidate sessions once per batch.
  [#201490](https://github.com/openclaw/openclaw/pull/201490).

  Thanks [@steipete](https://github.com/steipete).
- Speeds up concurrent `sessions_search` calls by sorting candidate metadata before generating SQLite snippets and retaining worker read scopes.
  [#201566](https://github.com/openclaw/openclaw/pull/201566).

  Thanks [@steipete](https://github.com/steipete).
- Fixes tool-only turns crashing with an invalid time error when a context engine such as Lossless Claw adds messages without timestamps.
  [#201766](https://github.com/openclaw/openclaw/pull/201766).

  Thanks [@jalehman](https://github.com/jalehman).
- Marks forwarded channel messages with `__openclaw.forwarded` in saved transcripts and `chat.history` so memory systems and readers do not attribute forwarded text to the forwarder.
  [#202053](https://github.com/openclaw/openclaw/pull/202053).

  Thanks [@garrytan](https://github.com/garrytan) and [@obviyus](https://github.com/obviyus).
- Fixes PostgreSQL session recall silently dropping CJK substring matches when scores came back as text instead of numbers.
  [#202304](https://github.com/openclaw/openclaw/pull/202304).

  Thanks [@vincentkoc](https://github.com/vincentkoc).




#### Skills

Updates to Skill Workshop, Skill Library, template authoring, and faster skill discovery with more compact system prompts.



##### Skill Library and discovery


- Fixes Lobster being skipped with missing frontmatter warnings when skill tooling scans the repository.
  [#195179](https://github.com/openclaw/openclaw/pull/195179).

  Thanks [@TheAngryPit](https://github.com/TheAngryPit).
- Fixes simple local file tasks triggering unnecessary skill searches and improves Code Mode guidance for first-class edit tools and multiline shell commands.
  [#200498](https://github.com/openclaw/openclaw/pull/200498).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes remote Codex app-servers receiving an unreadable local Gateway filesystem path for Skill Library skills instead of instructions to use `skills_read`.
  [#201491](https://github.com/openclaw/openclaw/pull/201491).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Fixes creating a Skill Library skill with an already-used name leaving an orphaned skill bundle directory behind on disk.
  [#201494](https://github.com/openclaw/openclaw/pull/201494).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Removes unreadable local Gateway file paths from `skills_read` and `skills_search` results on remote Codex app-servers so the model does not try to open missing remote files.
  [#201667](https://github.com/openclaw/openclaw/pull/201667).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Fixes Skill Library requests targeting a session with no messages yet returning a generic unavailable error instead of explaining that the session starts with its first message.
  [#201669](https://github.com/openclaw/openclaw/pull/201669).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Prepares a read-path index per skill snapshot to reduce CPU and allocation work on read-tool skill attribution in large skill catalogs.
  [#202015](https://github.com/openclaw/openclaw/pull/202015).

  Thanks [@steipete](https://github.com/steipete).
- Tightens the base system prompt and switches the skills catalog to a compact name-based format, substantially reducing per-turn context overhead when many skills are installed.
  [#202326](https://github.com/openclaw/openclaw/pull/202326).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds ClawHub category browsing and category-scoped search to the Skills page in the Control UI, with View all shelves matching Plugins and Templates.
  [#202756](https://github.com/openclaw/openclaw/pull/202756).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen), [@vincentkoc](https://github.com/vincentkoc), [@RomneyDa](https://github.com/RomneyDa), [@vyctorbrzezowski](https://github.com/vyctorbrzezowski), and [@VACInc](https://github.com/VACInc).
- Keeps the refresh icon aligned on one vertical line when switching between Skills settings tabs on phones.
  [#203268](https://github.com/openclaw/openclaw/pull/203268).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Moves keyboard focus directly to the skill name when opening a catalog or installed skill detail page.
  [#203280](https://github.com/openclaw/openclaw/pull/203280).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Wraps Skills category filters below the search box on desktop and tablet to match the Plugins page while keeping a swipeable row on phones.
  [#203615](https://github.com/openclaw/openclaw/pull/203615).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Compacts the Codex runtime's `<available_skills>` prompt catalog to skill names when `skills_read` and `skills_search` are available, matching the embedded runtime and trimming prompt overhead on every request.
  [#206995](https://github.com/openclaw/openclaw/pull/206995).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes bare `openclaw skills`, `skills list`, `skills info`, and `skills check` failing on remote-only clients when the remote Gateway uses a default agent other than `main`.
  [#208284](https://github.com/openclaw/openclaw/pull/208284).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Skill Workshop and authoring


- Updates background chat forks used by Skill Workshop reviews and plugin reviewers to reuse the parent chat's prompt cache, see the full conversation, keep running alongside other chats or cron jobs, and use the agent's full run timeout instead of a two-minute cap.
  [#200545](https://github.com/openclaw/openclaw/pull/200545).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the skill-creator validator and packager rejecting `SKILL.md` files that declare a `version` frontmatter field.
  [#201692](https://github.com/openclaw/openclaw/pull/201692).

  Thanks [@LolPanda2004](https://github.com/LolPanda2004).
- Keeps long Skill Workshop draft previews scrolling cleanly inside their rounded frame, distinguishes New skill from Update drafts, and centralizes Undo on the skill's History tab.
  [#203285](https://github.com/openclaw/openclaw/pull/203285).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the first message sent after a Control UI reconnect being blocked from authoring skills or answering a pending agent question.
  [#204698](https://github.com/openclaw/openclaw/pull/204698).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps daily Skill Workshop maintenance running when a learned skill contains Markdown files outside its standard support folders by skipping that skill with a clear log line.
  [#204881](https://github.com/openclaw/openclaw/pull/204881).

  Thanks [@shu-chen-dot-ca](https://github.com/shu-chen-dot-ca).
- Stops `openclaw doctor` from prompting you to add `skill_workshop` to `tools.allow` when the Skill Workshop plugin is disabled.
  Health checks for an enabled Skill Workshop plugin are unchanged.

  [#205395](https://github.com/openclaw/openclaw/pull/205395).

  Thanks [@JayPokale](https://github.com/JayPokale).
- Fixes concurrent Apply requests on the same Skill Workshop draft recording duplicate history versions that required multiple Undo actions to revert.
  [#205913](https://github.com/openclaw/openclaw/pull/205913).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes the Undo command printed after archiving a Skill Workshop skill restoring a newer recreated copy instead of pinning the exact archived version ID.
  [#206182](https://github.com/openclaw/openclaw/pull/206182).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw skills workshop` commands rejecting `--agent` names that exist only on the selected remote Gateway.
  [#208457](https://github.com/openclaw/openclaw/pull/208457).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes daily Skill Workshop cleanup failing inside model harnesses with an uninitialized runtime error when checking whether learning is still enabled.
  Turning learning off still stops the next model request and leaves the skill unchanged.

  [#209496](https://github.com/openclaw/openclaw/pull/209496).

  Thanks [@vincentkoc](https://github.com/vincentkoc).



##### Skills CLI and worker execution


- Fixes worker sessions reading Gateway skill paths instead of their delivered skill bundles so supporting scripts and omission notices match the bundle prepared for the turn.
  [#202453](https://github.com/openclaw/openclaw/pull/202453).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw skills list`, `info`, and `check` failing before contacting a running Gateway when local state has a newer schema and model providers are configured.
  [#207038](https://github.com/openclaw/openclaw/pull/207038).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw skills`, `skills list`, `skills info`, and `skills check` rejecting `--agent` names that exist only on the selected remote Gateway.
  [#208251](https://github.com/openclaw/openclaw/pull/208251).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `skills.status` rejecting calls that identify a workspace by `sessionKey` when a different agent is configured as the system agent.
  [#208362](https://github.com/openclaw/openclaw/pull/208362).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Allows `openclaw skills install .` and `openclaw skills install ..` to install skills from the current or parent directory without requiring a trailing slash.
  [#208598](https://github.com/openclaw/openclaw/pull/208598).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes forcing a same-version ClawHub skill reinstall leaving `openclaw skills info` displaying a stale locally edited description until a restart.
  The CLI now reports the reinstall and refreshes skill metadata immediately, while overwriting local edits still requires `--force`.

  [#209222](https://github.com/openclaw/openclaw/pull/209222).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Templates and managed agents


- Adds live installation of unpublished local template projects via `openclaw templates add ./my-template` or the **+ Import** button on the Templates page without restarting the Gateway.
  Local CLI paths refer to the Gateway host, and uploaded `.tgz` archives open a review modal requiring confirmation before installation.

  [#196203](https://github.com/openclaw/openclaw/pull/196203).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen), [@Patrick-Erichsen](https://github.com/Patrick-Erichsen), and [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates the bundled `create-template` skill so agents can draft a new Template and review card directly from a plain description rather than only copying the current agent.
  [#202773](https://github.com/openclaw/openclaw/pull/202773).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Documents bundled file entry shapes and manifest category placement in the `create-template` skill and updates progress messages to announce added skills, plugins, and automations.
  [#202778](https://github.com/openclaw/openclaw/pull/202778).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Names the exact missing consent or database fact when an agent's Template tool authority cannot be verified instead of always telling you to repair the state database.
  [#204116](https://github.com/openclaw/openclaw/pull/204116).

  Thanks [@steipete](https://github.com/steipete).




#### Native Apps

Refinements across the macOS Dashboard, iOS, Android, and desktop apps covering chat stability, Voice Talk, notifications, accessibility, and onboarding.



##### Android app


- Fixes Android chat history browsing so you can load earlier message pages and keep your reading position while new replies arrive.
  Confirmed reasoning-level changes also survive history catch-up updates instead of reverting to an older window.

  [#191597](https://github.com/openclaw/openclaw/pull/191597).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Fixes Android all-day calendar events being created one day early in time zones east of UTC.
  [#193283](https://github.com/openclaw/openclaw/pull/193283).

  Thanks [@jondihaynes](https://github.com/jondihaynes).
- Closes and cleanly reconnects overloaded Android Gateway WebSocket connections instead of letting an unbounded event backlog exhaust app memory.
  Already-accepted replies and pairing credentials finish settling before cleanup, and uncertain requests are not replayed.

  [#194424](https://github.com/openclaw/openclaw/pull/194424).

  Thanks [@jason-allen-oneal](https://github.com/jason-allen-oneal).
- Fixes Android manual microphone dictation silently discarding repeated phrases that match an earlier idle-flushed partial transcript.
  [#195678](https://github.com/openclaw/openclaw/pull/195678).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Fixes failed Android camera recordings keeping the camera locked until the full requested duration expires instead of releasing it promptly.
  [#195732](https://github.com/openclaw/openclaw/pull/195732).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Fixes native Android Talk dropping earlier finalized phrases when speech recognition restarts before the turn's silence timeout.
  [#195894](https://github.com/openclaw/openclaw/pull/195894).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Fixes Android notification replies sending arbitrary text to notification actions that only allow a fixed set of choices.
  [#195974](https://github.com/openclaw/openclaw/pull/195974).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Preserves the matched aggregate contact display name in Android `contacts.search` results instead of replacing it with a linked raw contact's name.
  Contacts without an aggregate display name keep the existing fallback.

  [#195976](https://github.com/openclaw/openclaw/pull/195976).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Improves Android screen-reader selection and state announcements across the agent picker, thread filters, unread rows, chat questions, recorded sources, appearance themes, app language, microphone input, and branch switcher.
  [#196214](https://github.com/openclaw/openclaw/pull/196214).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Improves Android screen-reader labels so skill switches announce the skill name, the chat audio seek slider announces Audio position, and collapsed browser previews announce Agent browser as a button.
  [#196221](https://github.com/openclaw/openclaw/pull/196221).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Fixes taps near the edge of Android sidebar sections or the Pages pencil button accidentally activating neighboring controls.
  [#196300](https://github.com/openclaw/openclaw/pull/196300).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Fixes local Android builds staying pinned to stale version `2026.8.2` by deriving the version from the root package at build time.
  [#200562](https://github.com/openclaw/openclaw/pull/200562).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Makes the Android Back button close an open keyboard first before leaving the current chat or screen.
  [#202065](https://github.com/openclaw/openclaw/pull/202065).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Nests child sessions such as subagent runs, workers, and forks under their parent conversation in the Android sidebar behind a collapsible disclosure instead of mixing them into top-level chats.
  [#202124](https://github.com/openclaw/openclaw/pull/202124).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Replaces pending updates for the same ongoing Android notification instead of queuing a separate agent turn for every update and filling the session event queue.
  [#204853](https://github.com/openclaw/openclaw/pull/204853).

  Thanks [@kitiyeung](https://github.com/kitiyeung).
- Fixes Android chat jumping back to the top of a long code block when a streaming reply finishes and moves into history.
  [#205564](https://github.com/openclaw/openclaw/pull/205564).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves supplementary Unicode characters cleanly when shortening long photo attachment filenames on Android instead of leaving a broken character before `.jpg`.
  [#205718](https://github.com/openclaw/openclaw/pull/205718).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes tapping Talk on Android doing nothing when microphone permission was permanently denied, instead showing the Settings dialog with a button to open app permissions.
  [#206609](https://github.com/openclaw/openclaw/pull/206609).

  Thanks [@anmol0b](https://github.com/anmol0b).
- Fixes Android overwriting a newly edited composer draft when a pending Rewind to Here response arrives, even if you cleared and retyped the same words.
  [#208227](https://github.com/openclaw/openclaw/pull/208227).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Gateway setting changes such as accent updates jumping an Android chat view back to the newest messages instead of keeping older loaded messages in place.
  [#208283](https://github.com/openclaw/openclaw/pull/208283).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Avoids scanning the device's full system CA store before opening pinned Gateway connections on Android, speeding up initial TLS handshakes while still rejecting mismatched certificate pins.
  [#208425](https://github.com/openclaw/openclaw/pull/208425).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Updates saved Gateway toggle switches on Android so screen readers announce each Gateway by name.
  [`2661994c9e`](https://github.com/openclaw/openclaw/commit/2661994c9e70c3187be5c0311283f7f8f9546f28).

  Thanks [@Solvely-Colin](https://github.com/Solvely-Colin).
- Stops in-flight Android media downloads promptly when the calling screen or request is canceled.
  [`2fdb063b3b`](https://github.com/openclaw/openclaw/commit/2fdb063b3bf8e9f3ec9905998f51d0fe9cdb92a7).

  Thanks [@Solvely-Colin](https://github.com/Solvely-Colin).



##### Linux and Windows desktop apps


- Fixes menus, popovers, pickers, and tooltips failing to appear and causing high CPU usage in the Linux desktop app under WebKitGTK.
  [#202500](https://github.com/openclaw/openclaw/pull/202500).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes right-docked Home panel header buttons overlapping the top-right window controls on Linux and Windows desktop apps.
  [#202733](https://github.com/openclaw/openclaw/pull/202733).

  Thanks [@AyhamJo7](https://github.com/AyhamJo7).
- Fixes Linux Quick Chat failing to receive keystrokes after opening with Ctrl+Shift+Space until you click the composer, so you can type and send right away.
  [#206889](https://github.com/openclaw/openclaw/pull/206889).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Linux Quick Chat staying stuck on an Interrupted partial reply after reconnecting when the Gateway delivers the completed answer for that turn.
  [#208073](https://github.com/openclaw/openclaw/pull/208073).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Linux Quick Chat leaving a completed answer marked Interrupted when a follow-up sent right after reconnecting fails while the first reply is finishing.
  [#208343](https://github.com/openclaw/openclaw/pull/208343).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Linux Quick Chat sending messages to the first agent's main session when the Gateway requires choosing an agent, now opening the agent picker on Return while keeping your draft.
  [#208431](https://github.com/openclaw/openclaw/pull/208431).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Linux Quick Chat displaying the new default agent's name above a recovered reply from an earlier agent when the default changed before recovery completed.
  [#208515](https://github.com/openclaw/openclaw/pull/208515).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Prevents Linux Quick Chat from silently sending a draft to a different agent if the Gateway replaces its sole agent while the composer is open, instead keeping the draft and refreshing the displayed recipient so you can confirm before sending.
  [#208647](https://github.com/openclaw/openclaw/pull/208647).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Linux Quick Chat showing a missing-run-ID error and leaving `/stop` in the composer after the Gateway stops a run or when nothing is running.
  A successful stop now clears the composer without reconnecting or replacing an earlier reply.

  [#208681](https://github.com/openclaw/openclaw/pull/208681).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Lets `/stop` interrupt an actively streaming Linux Quick Chat reply instead of holding the command behind the stream.
  If the stop acknowledgment is lost, retrying the unchanged draft targets only that original reply and will not cancel a newer reply.

  [#208815](https://github.com/openclaw/openclaw/pull/208815).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Linux Quick Chat leaving a reply marked Interrupted and keeping the connection warning visible after you reconnect and send `/stop`.
  Quick Chat now marks the reply Stopped, preserves any partial answer, and clears the connection warning once the Gateway confirms the abort.

  [#208977](https://github.com/openclaw/openclaw/pull/208977).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes retrying `/stop` in Linux Quick Chat canceling a newer dashboard reply when Quick Chat had already shown Interrupted and the first stop acknowledgment was lost.
  Pressing Return again on the unchanged stop draft now stays bound to the original reply.

  [#209101](https://github.com/openclaw/openclaw/pull/209101).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Shared Apple apps and Voice Talk


- Fixes iOS and macOS Gateway connections failing behind hostname-routed HTTPS reverse proxies by omitting the default port 443 from `wss` URLs.
  [#143648](https://github.com/openclaw/openclaw/pull/143648).

  Thanks [@kramerc](https://github.com/kramerc).
- Retains hidden chat-backed Talk consultation prompts in model history so follow-up turns preserve provider prompt cache prefixes.
  [#179237](https://github.com/openclaw/openclaw/pull/179237).

  Thanks [@khensthoth](https://github.com/khensthoth).
- Fixes steering, following up on, or canceling an active voice agent consultation failing on PostgreSQL-backed Gateways.
  [#189036](https://github.com/openclaw/openclaw/pull/189036).

  Thanks [@ceckert](https://github.com/ceckert).
- Stops the iOS chat composer from redrawing the model menu and outer controls on every keystroke while editing a draft.
  [#194235](https://github.com/openclaw/openclaw/pull/194235).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Fixes authenticated Gateway administrators in native apps seeing restricted automation lists or not-found errors for other conversations' jobs.
  [#194443](https://github.com/openclaw/openclaw/pull/194443).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen) and [@sallyom](https://github.com/sallyom).
- Honors native Control UI capabilities across Gateway features so native apps receive startup model catalogs, agent-driven navigation, dashboard commands, and display-safe plugin notices without impersonating a browser.
  [#200909](https://github.com/openclaw/openclaw/pull/200909).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen) and [@VACInc](https://github.com/VACInc).
- Fixes fresh Gateway-relay Talk calls, including Android Talk, starting without the selected conversation's recent history.
  [#201352](https://github.com/openclaw/openclaw/pull/201352).

  Thanks [@davelutztx](https://github.com/davelutztx).
- Fixes Apple apps erasing a newly typed draft that ends up matching the previous message's text when the earlier send finishes after reconnecting.
  [#205389](https://github.com/openclaw/openclaw/pull/205389).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Apple chats prematurely moving a failed outbox message back into the composer when only the newest history page has loaded.
  [#205404](https://github.com/openclaw/openclaw/pull/205404).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes native Apple chat losing your stashed draft when pressing Down from recalled input history after an older history page loads.
  [#205429](https://github.com/openclaw/openclaw/pull/205429).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps repeated older messages with identical text and timestamps visible when paging back through retained flat transcripts in the Apple chat client.
  [#205508](https://github.com/openclaw/openclaw/pull/205508).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves the exact Unicode spelling of snippets in Apple chat code blocks and workspace file previews during syntax highlighting.
  [#205658](https://github.com/openclaw/openclaw/pull/205658).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Apple chat clearing a newer draft with identical text when an earlier send finishes while you are recalling input history.
  [#206117](https://github.com/openclaw/openclaw/pull/206117).

  Thanks [@vincentkoc](https://github.com/vincentkoc).



##### iOS app


- Fixes iOS Talk sometimes saving an assistant reply above the spoken user turn that prompted it when speech transcription finishes late.
  [#197136](https://github.com/openclaw/openclaw/pull/197136).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Keeps displayed conversation history visible on iOS while the app resolves its default agent or switches from an alias to the canonical conversation.
  [#198251](https://github.com/openclaw/openclaw/pull/198251).

  Thanks [@mikengyn](https://github.com/mikengyn) and [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes iOS chat sends failing with an unsupported thinking-level error when a Claude CLI model config opts out of reasoning while the runtime publishes mandatory thinking levels.
  [#198646](https://github.com/openclaw/openclaw/pull/198646).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes iOS approval notifications continuing to use an earlier OpenClaw ID role after a member's access changes.
  Earlier preview native pairings without OpenClaw ID attribution must be removed and paired again through OpenClaw ID before reuse.

  [#200360](https://github.com/openclaw/openclaw/pull/200360).

  Thanks [@joshavant](https://github.com/joshavant).
- Fixes native iOS chat rendering empty avatar rows for nested tool activity, displaying expandable nested results in chronological order inside the owning run's Worked group.
  [#200521](https://github.com/openclaw/openclaw/pull/200521).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Rebuilds the iOS chat transcript around the web reading model with continuous upward history loading, a unified reading column, folded Worked turn summaries, clickable Launched subagent rows, failed command exit codes, file and PR chips, and session titles in the header.
  [#200592](https://github.com/openclaw/openclaw/pull/200592).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the iPhone sidebar drawer pausing before moving on open or close and stops the chat behind it from scrolling while you swipe the drawer.
  [#200677](https://github.com/openclaw/openclaw/pull/200677).

  Thanks [@mikengyn](https://github.com/mikengyn).
- Fixes nearly invisible placeholder text in the iOS setup code and manual connection fields in Light appearance.
  [#201902](https://github.com/openclaw/openclaw/pull/201902).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Adds a **New to OpenClaw? Start here** setup guide on iOS Connect Gateway and shows a clear "Not connected yet" prompt with a **Connect** button in chat until a Gateway is connected.
  [#202042](https://github.com/openclaw/openclaw/pull/202042).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@Solvely-Colin](https://github.com/Solvely-Colin).
- Fixes iOS `reminders.add` scheduling a reminder at the earlier occurrence when a daylight saving fallback creates two matching wall-clock times.
  [#205513](https://github.com/openclaw/openclaw/pull/205513).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes the iOS Share Extension dropping a shared link's caption when the source app provides a blank or whitespace-only title.
  [#205525](https://github.com/openclaw/openclaw/pull/205525).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes iPhone and iPad chats overwriting a draft you edited while a Rewind to Here request was pending, keeping your new text and attachments intact.
  [#208526](https://github.com/openclaw/openclaw/pull/208526).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes iOS and companion Apple Watch approval cards reporting that another reviewer already decided a request right after you tapped Allow once or Deny on your own device.
  Your device now keeps confirmation for approvals it resolved while still showing another reviewer's decision when someone else answers first.

  [#209115](https://github.com/openclaw/openclaw/pull/209115).

  Thanks [@vincentkoc](https://github.com/vincentkoc).



##### macOS Dashboard and app


- Stops `swabble serve` from overwriting an unreadable configuration file with defaults, exiting with the load error instead while leaving the file intact.
  [#194845](https://github.com/openclaw/openclaw/pull/194845).

  Thanks [@thejesh23](https://github.com/thejesh23).
- Fixes the macOS app crashing during the first Speech Recognition permission callback when starting Talk Mode.
  [#198869](https://github.com/openclaw/openclaw/pull/198869).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes the macOS app failing on the first chat after onboarding with a false low-memory error and restores deferred background maintenance and prewarming on Macs.
  Host memory checks on Bun now account for reclaimable macOS memory instead of counting only completely free pages.

  [#200373](https://github.com/openclaw/openclaw/pull/200373).

  Thanks [@jalehman](https://github.com/jalehman).
- Delays the macOS Local Network permission prompt until you start Gateway discovery instead of showing it before the Welcome screen.
  [#201004](https://github.com/openclaw/openclaw/pull/201004).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the macOS app staying stuck without a window and blocking subsequent launches after a credential startup failure until force-quit.
  [#201505](https://github.com/openclaw/openclaw/pull/201505).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen).
- Fixes the Open OpenClaw ID button in the macOS app's device sign-in dialog opening in the embedded browser panel instead of your default browser.
  [#201555](https://github.com/openclaw/openclaw/pull/201555).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes Sign in with OpenClaw ID doing nothing inside the macOS app by completing local sign-in in an app-owned login window and returning to the account menu.
  [#201642](https://github.com/openclaw/openclaw/pull/201642).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen).
- Fixes the macOS app quitting at launch when its bundled CLI cannot resolve an environment-only PostgreSQL secret even though client credentials are already ready.
  [#202102](https://github.com/openclaw/openclaw/pull/202102).

  Thanks [@VACInc](https://github.com/VACInc).
- Hides OpenClaw ID onboarding pages, setup options, settings, and menu bar items in macOS builds that do not include native OpenClaw ID transport.
  [#202170](https://github.com/openclaw/openclaw/pull/202170).

  Thanks [@jalehman](https://github.com/jalehman).
- Stops the macOS app from requesting Local Network permission when setting up or running OpenClaw on this Mac, searching the local network only when you choose Nearby or Remote mode.
  [#202614](https://github.com/openclaw/openclaw/pull/202614).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the macOS welcome flow failing to load connection options when running with the bundled Bun Gateway by passing the bundled SQLite library path to read-only setup workers.
  [#203177](https://github.com/openclaw/openclaw/pull/203177).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Compacts the macOS Dashboard titlebar area so Plugins headings sit closer to the titlebar and scrollbars clear the rounded window edge.
  [#203284](https://github.com/openclaw/openclaw/pull/203284).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Restores the previous macOS Dashboard top spacing and Plugins scrollbar placement along the rounded workspace edge.
  [#203651](https://github.com/openclaw/openclaw/pull/203651).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps open Mac Browser tabs visible as a dimmed still behind the Command Palette instead of blanking the page when you press Cmd+K.
  Pressing Escape restores the same live tab without reloading; video and other hardware-rendered content may not appear in the still.

  [#203661](https://github.com/openclaw/openclaw/pull/203661).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Matches macOS Dashboard browser tab favicons and site color-scheme preferences to the app theme, and refreshes icons after system appearance changes while the Dashboard was hidden.
  [#203665](https://github.com/openclaw/openclaw/pull/203665).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps dashboard toast notifications above open Mac Browser tabs so alerts and Open session buttons stay readable and clickable without hiding the tab.
  [#203675](https://github.com/openclaw/openclaw/pull/203675).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Unifies the left and right sidebar toggle icons in the macOS Dashboard titlebar so both show a clear open or closed state.
  [#203676](https://github.com/openclaw/openclaw/pull/203676).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds in-page text search to focused macOS browser tabs with Command+F or Ctrl+F, using Return and Shift+Return to step through matches and Escape to close.
  Chat keeps its own find shortcut when focused, and streamed Agent browser tabs are unchanged.

  [#203873](https://github.com/openclaw/openclaw/pull/203873).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Aligns the chat loading header with the macOS Dashboard titlebar and clears collapsed sidebar controls without showing a double seam.
  [#203903](https://github.com/openclaw/openclaw/pull/203903).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps hidden or minimized macOS Dashboard windows connected across Gateway and SSH tunnel recoveries so controls work immediately when you return.
  [#203974](https://github.com/openclaw/openclaw/pull/203974).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Waits for WebKit to apply a Dashboard theme switch before reading browser tab favicons so tabs do not keep stale icons on busy Macs.
  [#204064](https://github.com/openclaw/openclaw/pull/204064).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes typing stopping and Backspace navigating to the previous page in the macOS app chat composer after inserting an `@` mention or other rich content.
  [#204705](https://github.com/openclaw/openclaw/pull/204705).

  Thanks [@jalehman](https://github.com/jalehman).
- Keeps the Up arrow inside multiline drafts in the macOS composer instead of recalling message history when the caret is on a later line after CRLF or Unicode line breaks.
  Pressing Up with a collapsed caret on the first line still recalls sent history.

  [#205434](https://github.com/openclaw/openclaw/pull/205434).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes the macOS app showing a Doctor prompt instead of an **Open Downloads** update alert when local state was already migrated to a newer schema by a newer Gateway.
  [#205670](https://github.com/openclaw/openclaw/pull/205670).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes closed macOS chat windows continuing to hold a profile's Gateway connection alive after closing.
  [#206913](https://github.com/openclaw/openclaw/pull/206913).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the macOS app refusing to open when its legacy Application Support directory holds a shared OpenClaw database, allowing the app to request migration directly without manual cleanup.
  [#208315](https://github.com/openclaw/openclaw/pull/208315).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes macOS Talk ignoring `talk.providers.elevenlabs.outputFormat` settings such as MP3 and falling back to PCM playback.
  [#208338](https://github.com/openclaw/openclaw/pull/208338).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the macOS app repeatedly rescanning its bundle and using high CPU while idle after macOS denies access to a signed file.
  Verification now stays idle after a failure until files inside the app change or another copy is installed.

  [#208841](https://github.com/openclaw/openclaw/pull/208841).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).




#### Models and Providers

Warm prompt-cache compaction, automatic cache prewarming, GPT-6.2 and Codex support, automatic model discovery, and more resilient provider sign-in and failover.



##### Anthropic and Claude CLI


- Fixes `claude-cli` retries starting a brand-new Claude session and losing context after a first-turn output-limit refusal instead of resuming the existing session.
  [#192838](https://github.com/openclaw/openclaw/pull/192838).

  Thanks [@yousan](https://github.com/yousan).
- Classifies Claude Code session-limit and 5-hour-limit notices as rate limits instead of unknown errors so failover handling applies.
  [#194860](https://github.com/openclaw/openclaw/pull/194860).

  Thanks [@DasX](https://github.com/DasX).
- Keeps mid-turn narration and earlier replies from Claude CLI sessions in chat history and the Control UI even after the underlying CLI session resets or changes.
  [#196092](https://github.com/openclaw/openclaw/pull/196092).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored) and [@jalehman](https://github.com/jalehman).
- Fixes Anthropic turns that hit the output token cap mid-tool-call reporting a generic incomplete-tool-call error instead of naming the output limit.
  [#196587](https://github.com/openclaw/openclaw/pull/196587).

  Thanks [@wr-web](https://github.com/wr-web).
- Fixes long subagent results above 10,000 characters being truncated to a preview and unreadable file path on Claude CLI completion turns.
  [#200226](https://github.com/openclaw/openclaw/pull/200226).

  Thanks [@etzelm](https://github.com/etzelm) and [@VACInc](https://github.com/VACInc).
- Fixes long tool-heavy Claude CLI turns dropping their final reply after hitting stream line or character limits on discarded control frames.
  [#200501](https://github.com/openclaw/openclaw/pull/200501).

  Thanks [@obviyus](https://github.com/obviyus).
- Reduces local CPU overhead when preparing Anthropic requests in conversations with many large images by avoiding repeated base64 scans.
  [#201209](https://github.com/openclaw/openclaw/pull/201209).

  Thanks [@steipete](https://github.com/steipete).
- Stops retrying Anthropic HTTP 429 `credits_required` errors as rate limits so billing failures surface immediately and fall back to configured fallback models.
  [#201997](https://github.com/openclaw/openclaw/pull/201997).

  Thanks [@LinzeShi](https://github.com/LinzeShi).
- Fixes switching an existing chat from another model to Claude CLI dropping all prior conversation history, refusing saved history only when a different CLI account ran the session.
  [#202428](https://github.com/openclaw/openclaw/pull/202428).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops applying OpenClaw exec approvals to Claude CLI's own tools such as WebSearch, Agent, and Workflow so Claude CLI chats no longer fail without a prompt under default exec allowlist settings.
  Native Bash remains blocked when OpenClaw owns exec, and `before_tool_call` plugin hooks continue to run.

  [#202962](https://github.com/openclaw/openclaw/pull/202962).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops Claude CLI document uploads from appearing twice in chat by associating expanded native prompts with the original message and attachment cards.
  [#203866](https://github.com/openclaw/openclaw/pull/203866).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Preserves completed Claude CLI tool call status after reloading a chat instead of showing Outcome unknown when `is_error` is omitted on success.
  [#203877](https://github.com/openclaw/openclaw/pull/203877).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Displays `show_widget` canvas blocks live and in chat history for Claude CLI sessions instead of dropping MCP content-block results.
  [#203922](https://github.com/openclaw/openclaw/pull/203922).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps Claude CLI inline `show_widget` blocks attached to the visible assistant reply after reloading a chat instead of moving them onto a hidden thinking row.
  [#204102](https://github.com/openclaw/openclaw/pull/204102).

  Thanks [@fonchaves](https://github.com/fonchaves).
- Fixes Claude CLI thinking summaries appearing twice in live chat output when finished blocks are re-emitted.
  [#204918](https://github.com/openclaw/openclaw/pull/204918).

  Thanks [@obviyus](https://github.com/obviyus).
- Bounds long Claude CLI messages before JSON-encoding them for opt-in OpenTelemetry model-content capture, reducing temporary memory allocations without changing captured output.
  [#205749](https://github.com/openclaw/openclaw/pull/205749).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Recognizes expired Claude Code login time-limit errors and prompts you in chat with a Sign in button to run `/login` instead of showing a generic reply failure.
  [#206218](https://github.com/openclaw/openclaw/pull/206218).

  Thanks [@DasX](https://github.com/DasX).
- Updates the chat context meter during active Claude CLI turns from the parent call's measurements instead of showing zero or letting delegated calls overwrite it.
  [#207036](https://github.com/openclaw/openclaw/pull/207036).

  Thanks [@DonnieFi](https://github.com/DonnieFi).
- Marks stranded-reply recovery prompts as host-generated on `claude-cli` agents so retries no longer appear in chat history as messages you wrote.
  [#207128](https://github.com/openclaw/openclaw/pull/207128).

  Thanks [@Tosko4](https://github.com/Tosko4).
- Allows listing and selecting routed Claude models through ClawRouter without requiring the Claude CLI plugin, and improves multi-word search matching in the chat model picker.
  [#207806](https://github.com/openclaw/openclaw/pull/207806).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes forked Claude CLI conversations resuming the parent session after a Gateway crash during the first turn, keeping messages in the fork separate from the original chat.
  [#208048](https://github.com/openclaw/openclaw/pull/208048).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes running `/compact` right after forking a Claude CLI chat in Control UI starting a fresh native session on the next reply when the agent uses a separate working directory.
  This does not restore native sessions that were already dropped before updating.

  [#208317](https://github.com/openclaw/openclaw/pull/208317).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes queued chats and scheduled runs replaying a previously rejected thinking block after an automatic retry already succeeded.
  Active history now saves the repair on the first retry and keeps combined queued inputs traceable to their original messages.

  [#208713](https://github.com/openclaw/openclaw/pull/208713).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Claude CLI turns reporting `claude-cli/...` instead of the selected model reference in the runtime prompt, which caused allow-listed `agent exec --model` and subagent spawns to fail.
  Agents can now reuse the displayed model reference without changing allow-lists or logins.

  [#208999](https://github.com/openclaw/openclaw/pull/208999).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes forked Claude CLI conversations forgetting a stopped prompt and its partial reply on the next turn.
  The first message in a full Claude fork can now reference the interrupted exchange, with long partial replies truncated cleanly to the 2,000-character limit.

  [#209000](https://github.com/openclaw/openclaw/pull/209000).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes forked Claude CLI conversations omitting a stopped prompt and partial reply when the turn immediately before it ended with a silent `NO_REPLY`.
  New silent replies stay invisible while carrying the session identity needed for full forks after Stop.

  [#209379](https://github.com/openclaw/openclaw/pull/209379).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes an unreadable sibling tool descriptor breaking healthy forced tools on Anthropic native and SDK routes.
  Requests that force the unreadable tool itself still fail locally.

  [`1cae5e5284`](https://github.com/openclaw/openclaw/commit/1cae5e52847d65182260b1d3684a938c2bb9b8f2).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Requires strict CLI model runtimes such as Claude CLI to verify both plugin admission and the actual forwarded account before reporting a model as ready.
  Non-strict runtimes such as Gemini CLI keep their existing readiness behavior.

  [`3481ce3036`](https://github.com/openclaw/openclaw/commit/3481ce30360e8fc404d8c4858ed5038cbc57748a).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### CLI model runtimes and local inference


- Clarifies managed llama.cpp runtime download failures by reporting the requested artifact, download source, and original error alongside the local command setting for offline hosts.
  [#173805](https://github.com/openclaw/openclaw/pull/173805).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes configured ACP bindings such as Claude going offline and dropping messages when the inherited `thinkingDefault` is `adaptive`.
  [#199377](https://github.com/openclaw/openclaw/pull/199377).

  Thanks [@etzelm](https://github.com/etzelm).
- Stops a long Claude CLI turn that hits the output limit after already running tools from replaying its tool work on a fallback model.
  [#200801](https://github.com/openclaw/openclaw/pull/200801).

  Thanks [@fede-kamel](https://github.com/fede-kamel).
- Fixes local Claude CLI host capacity refusals being reported as provider rate limits and triggering unnecessary login cooldowns.
  [#202602](https://github.com/openclaw/openclaw/pull/202602).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes background Claude CLI runs that use a stored subscription token and send prompts over stdin failing with an unavailable secret input descriptor on foreground Gateways, containers, and Windows.
  [#202646](https://github.com/openclaw/openclaw/pull/202646).

  Thanks [@obviyus](https://github.com/obviyus).
- Routes plugin session forks such as Better Prompt and Skill Workshop reviews through the active subscription CLI instead of failing for a missing API key or billing metered API usage.
  [#202659](https://github.com/openclaw/openclaw/pull/202659).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops `openclaw infer model run --local` from querying an absent local Gateway for config SecretRefs when it already owns offline state locally.
  [#204762](https://github.com/openclaw/openclaw/pull/204762).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Omits `costUsd` and `usage.cost` from `openclaw agent exec --json` when a custom model has no configured price instead of reporting zero.
  Explicitly free and paid models continue to report their configured costs.

  [#204901](https://github.com/openclaw/openclaw/pull/204901).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Includes the requested context length in LM Studio embedding errors when both preload and fallback inference fail, making small-host memory limits easier to diagnose.
  [#205747](https://github.com/openclaw/openclaw/pull/205747).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes CLI inference rejecting an explicitly allowlisted model when `--model` includes an `@profile` auth-profile suffix.
  [#206399](https://github.com/openclaw/openclaw/pull/206399).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes non-interactive Ollama onboarding saving known Cloud vision models such as `kimi-k3:cloud` as text-only when absent from local `/api/tags`, which caused chat requests to drop image attachments. Existing setups are not rewritten automatically, so add `image` to the model's `input` list or rerun Ollama onboarding after preserving custom entries.
  [#208239](https://github.com/openclaw/openclaw/pull/208239).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes custom Ollama providers stripping the `ollama/` prefix from installed models that genuinely include it while preserving the `ollama/<name>` shortcut for plain model names.
  [#208401](https://github.com/openclaw/openclaw/pull/208401).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes non-interactive Ollama setup saving unlisted Cloud vision models such as `gemma4:cloud` as text-only by inspecting vision capabilities through the configured daemon. Existing setups are not rewritten automatically, so add `image` to the model's `input` list or rerun Ollama onboarding after preserving custom entries.
  [#208531](https://github.com/openclaw/openclaw/pull/208531).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Ollama model references that start with `ollama/` losing their namespace when selected as a default, which could cause 404 errors or route chat to the wrong installed model.
  Plugin allowlists and setup now keep namespaced tags separate from plain tags with the same suffix.

  [#208793](https://github.com/openclaw/openclaw/pull/208793).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes vLLM rejecting numeric DeepSeek V4 reasoning effort settings by sending integer efforts as JSON numbers instead of strings.
  Named effort tiers continue to be sent as strings.

  [#208821](https://github.com/openclaw/openclaw/pull/208821).

  Thanks [@leapdragon](https://github.com/leapdragon).
- Fixes classic Ollama onboarding saving newly downloaded Gemma 4 models as text-only when the daemon reports image support, though previously saved rows are not rewritten automatically.
  Switching Ollama hosts also preserves vision capability for the new host's downloaded model.

  [#208865](https://github.com/openclaw/openclaw/pull/208865).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### ClawRouter, Bedrock, and other providers


- Fixes image-returning tools failing on non-Claude Amazon Bedrock routes such as GPT-6 Sol, GPT-6.1 Sol, Kimi K3, and application inference profiles.
  [#186834](https://github.com/openclaw/openclaw/pull/186834).

  Thanks [@yousan](https://github.com/yousan).
- Fixes Gemini models accessed through LiteLLM `openai-completions` routes losing reasoning after the first tool call by round-tripping LiteLLM thought signatures.
  [#186942](https://github.com/openclaw/openclaw/pull/186942).

  Thanks [@wr-web](https://github.com/wr-web).
- Adds ClawRouter routing for qualified Amazon Bedrock ConverseStream offers using only the selected ClawRouter API key without requiring AWS credentials.
  Supports `aws-bedrock/amazon.nova-lite-v1:0` when an explicit model declaration and router runtime support are present.

  [#192450](https://github.com/openclaw/openclaw/pull/192450).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Updates `llama-server` discovery and onboarding to detect the new default port `9931` automatically.
  If you run an older `llama-server` on port `8080`, enter its URL manually during setup. Existing saved configurations are unaffected.

  [#196594](https://github.com/openclaw/openclaw/pull/196594).

  Thanks [@erusev](https://github.com/erusev).
- Fixes OpenRouter BYOK turns recording `$0` spend when OpenRouter reports only its own fee by counting upstream inference cost in session totals.
  [#196880](https://github.com/openclaw/openclaw/pull/196880).

  Thanks [@Shizoqua](https://github.com/Shizoqua).
- Fixes uncurated Ollama Cloud models failing every request with a reply-length error by capping their default `num_predict` output budget to 32,768 tokens instead of the full context window.
  [#199930](https://github.com/openclaw/openclaw/pull/199930).

  Thanks [@kybrcore](https://github.com/kybrcore).
- Reports exhausted OpenRouter organization and workspace spending budgets as billing failures instead of sign-in errors.
  [#201395](https://github.com/openclaw/openclaw/pull/201395).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes `web_search` and other hydrated Tool Search directory tools failing on OpenAI-compatible chat-completions providers such as LiteLLM in front of Anthropic that reject assistant prefill.
  [#202436](https://github.com/openclaw/openclaw/pull/202436).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes reasoning-capable Chat Completions proxies configured under the provider name `openai` dropping earlier reasoning content after tool calls.
  [#202774](https://github.com/openclaw/openclaw/pull/202774).

  Thanks [@steipete](https://github.com/steipete).
- Preserves provider-specific URL prefixes for ClawRouter Messages models and rejects ambiguous or withdrawn catalog offers before inference instead of falling back unexpectedly.
  [#203898](https://github.com/openclaw/openclaw/pull/203898).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Removes retired MiniMax M2 models from onboarding and pickers and switches MiniMax PDF reading to `MiniMax-M3` so selections and PDF reads stop failing with 404 errors.
  [#203998](https://github.com/openclaw/openclaw/pull/203998).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Adds `zai/glm-5.4` to the model catalog and sets it as the default model for new Z.AI Coding Plan setups.
  Supports a 1,048,576-token context window, 131,072 output tokens, text and image input, and `/think off|low|high|max` (default `max`).

  [#204522](https://github.com/openclaw/openclaw/pull/204522).

  Thanks [@steipete](https://github.com/steipete).
- Fixes a rate limit on one ClawRouter model putting the entire shared ClawRouter auth profile on cooldown and blocking healthy models on the same key.
  [#205871](https://github.com/openclaw/openclaw/pull/205871).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Honors configured `params.fusionTier` values (`standard`, `high`, or `max`) for `github-copilot/fusion` across ordinary turns, isolated completions, and settled turns.
  Changing the tier starts a compatible fresh Copilot SDK session.

  [#205907](https://github.com/openclaw/openclaw/pull/205907).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves root-session input, output, and cache token counts for native GitHub Copilot isolated completions and stops subagent usage from overwriting parent counts.
  [#205962](https://github.com/openclaw/openclaw/pull/205962).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Answers `/btw` side questions natively through the GitHub Copilot SDK in a fresh tool-free session while honoring the configured Fusion tier, usage reporting, and request hooks.
  [#205963](https://github.com/openclaw/openclaw/pull/205963).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes LM Studio reporting roughly double the real context usage once prompt caching warms up, preventing premature compaction.
  [#206543](https://github.com/openclaw/openclaw/pull/206543).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes refreshing the model picker with ClawRouter enabled overwriting other providers' model metadata or hiding chat-capable Luna routes.
  [#206672](https://github.com/openclaw/openclaw/pull/206672).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Displays 5-hour and weekly credit quota pools for credit-metered z.ai GLM Coding Plans in `openclaw status --usage` and the Usage view.
  [#207476](https://github.com/openclaw/openclaw/pull/207476).

  Thanks [@brandon-julio-t](https://github.com/brandon-julio-t).
- Uses native Gemini reasoning through ClawRouter instead of instructing the model to wrap reasoning and answers in text tags.
  [#207746](https://github.com/openclaw/openclaw/pull/207746).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Classifies ClawRouter catalog misses as `model_not_found` and names the missing model and next steps instead of showing an unknown failure in chats and automations.
  [#207768](https://github.com/openclaw/openclaw/pull/207768).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes long Amazon Bedrock Claude sessions with adaptive thinking rejecting turns with a thinking-block signature error after history compaction, cache pruning, or a model switch.
  Bedrock now receives the same thinking-binding controls as direct Anthropic requests so stale thinking blocks are dropped without losing the rest of the session's reasoning.

  [#208704](https://github.com/openclaw/openclaw/pull/208704).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes automatic ClawRouter fallbacks after a rate limit failing when they request Ultrafast on a key that only permits Fast or Standard.
  Fallbacks now pick the fastest permitted speed without changing your saved preference, while explicit requests for a disallowed speed still report the key denial.

  [#208830](https://github.com/openclaw/openclaw/pull/208830).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes Qwen4-Max dropping selected thinking effort settings on Standard and Token Plan routes.
  Disabled thinking, explicit token budgets, and Qwen3.8 behavior remain unchanged.

  [`52448a3993`](https://github.com/openclaw/openclaw/commit/52448a3993082922c65094e865913639216acd1d).



##### Failover, limits, and diagnostics


- Fixes `openclaw models auth list` showing expired cooldown or disabled recovery warnings after the restriction period has already ended.
  [#176331](https://github.com/openclaw/openclaw/pull/176331).

  Thanks [@zhangguiping-xydt](https://github.com/zhangguiping-xydt).
- Fixes prompt-cache drop warnings on Chat Completions routes blaming `max_completion_tokens` when the prompt prefix is unchanged and only the output cap moved.
  [#191649](https://github.com/openclaw/openclaw/pull/191649).

  Thanks [@amittell](https://github.com/amittell).
- Gives session observer fallback models their full execution budget after a primary model times out instead of cutting off the final fallback early.
  [#191669](https://github.com/openclaw/openclaw/pull/191669).

  Thanks [@he-yufeng](https://github.com/he-yufeng).
- Updates `openclaw models status` and Doctor to report rejected or unavailable provider catalog discovery with retry guidance instead of staying silent.
  Doctor displays rejected discovery by default and unavailable discovery when run with `--severity-min info`.

  [#194951](https://github.com/openclaw/openclaw/pull/194951).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto).
- Stops OpenClaw from silently switching to another provider when a wildcard `modelPolicy.allow` excludes your primary model and no fallbacks are configured. The run now fails before any provider call and names the model and policy setting to update.
  Agents with explicit fallbacks configured keep their existing fallback behavior.

  [#198202](https://github.com/openclaw/openclaw/pull/198202).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Fixes two missing-model errors on the same saved account triggering an account-wide cooldown that blocked healthy fallback models.
  [#200946](https://github.com/openclaw/openclaw/pull/200946).

  Thanks [@VACInc](https://github.com/VACInc).
- Preserves provider guidance to lower maximum output tokens when a request exceeds available credits or key spending limits instead of showing generic billing text.
  [#201392](https://github.com/openclaw/openclaw/pull/201392).

  Thanks [@etzelm](https://github.com/etzelm).
- Avoids repeating provider plugin preparation during model fallback selection when configuration and the plugin registry have not changed.
  [#201632](https://github.com/openclaw/openclaw/pull/201632).

  Thanks [@steipete](https://github.com/steipete).
- Fixes turns recording a placeholder `$0` cost over a resolved model price and enables cost accounting for tiered OpenAI models running on Codex.
  [#201924](https://github.com/openclaw/openclaw/pull/201924).

  Thanks [@obviyus](https://github.com/obviyus).
- Restores billing-route change warnings when editing model configuration on PostgreSQL Gateways.
  [#202050](https://github.com/openclaw/openclaw/pull/202050).

  Thanks [@VACInc](https://github.com/VACInc).
- Keeps a single model's rate-limit cooldown from marking other healthy models on the same provider key unavailable after a shorter key block ends.
  [#203356](https://github.com/openclaw/openclaw/pull/203356).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes plugins getting blocked by a credential cooldown when retrying a one-shot model call after the connection drops before the provider responds.
  Rate limits, authentication errors, billing failures, and timeouts after a response begins keep their existing cooldown rules.

  [#205174](https://github.com/openclaw/openclaw/pull/205174).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Extends runaway whitespace tool-call detection beyond OpenAI Responses to every model provider so stalled tool calls stop quickly instead of streaming until the output limit.
  [#206754](https://github.com/openclaw/openclaw/pull/206754).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows configured fallback models to finish a reply when the primary model hits a billing error after a read-only `github_read` or `github_search` call.
  [#206858](https://github.com/openclaw/openclaw/pull/206858).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Chat Completions requests offered without tools flattening earlier tool calls into text placeholders that models could echo into final replies.
  [#206864](https://github.com/openclaw/openclaw/pull/206864).

  Thanks [@zsicheng0214](https://github.com/zsicheng0214).
- Applies repetitive-output protection to every model instead of only models guessed to be under 34B, stopping runaway loops on cloud and large models before they fill history.
  [#206896](https://github.com/openclaw/openclaw/pull/206896).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw agent` and subagent announcements replacing the provider's actual rate-limit reset window with a generic failure or short-break message.
  [#206945](https://github.com/openclaw/openclaw/pull/206945).

  Thanks [@obviyus](https://github.com/obviyus).
- Resolves utility models against the session owner's role policy so activity recaps stop repeatedly failing and retrying when a role disallows utility models.
  [#206962](https://github.com/openclaw/openclaw/pull/206962).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Codex fallback models failing forwarded inter-session turns after a primary embedded model hits a rate limit.
  [#206969](https://github.com/openclaw/openclaw/pull/206969).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Chat Completions requests sending an empty `tools` array when history contains tool calls, preventing HTTP 400 errors on providers such as DashScope and LiteLLM.
  [#206988](https://github.com/openclaw/openclaw/pull/206988).

  Thanks [@obviyus](https://github.com/obviyus).
- Records measured or explicitly unavailable context sizes across all bundled model stream transports, including Mistral, Google Interactions, and Radius, to prevent premature session compaction.
  [#207102](https://github.com/openclaw/openclaw/pull/207102).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops utility tasks such as activity recaps, titles, and transcript summaries from falling back to another model when the caller cancels its own stale attempt.
  [#207262](https://github.com/openclaw/openclaw/pull/207262).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes streamed answers immediately following a fenced code block inside reasoning tags staying hidden until the provider finishes the turn.
  [#208170](https://github.com/openclaw/openclaw/pull/208170).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes automatic Activity recaps using the agent's primary provider instead of the provider selected for the session when the utility model is set to Auto.
  [#208460](https://github.com/openclaw/openclaw/pull/208460).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes concurrent SQLite session-entry write conflicts triggering unnecessary model failover instead of staying on the selected model.
  [#208480](https://github.com/openclaw/openclaw/pull/208480).

  Thanks [@YK-03](https://github.com/YK-03).
- Fixes models losing sight of what they already wrote when you stop a reply mid-stream and ask them to continue, now passing the partial reply with an interruption marker on the next turn.
  [#208514](https://github.com/openclaw/openclaw/pull/208514).

  Thanks [@obviyus](https://github.com/obviyus).
- Continues a rate-limited turn on a configured backup model after tools finish, preserving completed tool results instead of ending the turn with a rate-limit error.
  Unsettled tool work still blocks handoff, and CLI or native harnesses that require a new prompt do not hand off.

  [#208714](https://github.com/openclaw/openclaw/pull/208714).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes interactive chat telling you to sign in again when a subscription account selects a model route that requires an API key, instead explaining what the route accepts and suggesting a route or account change.
  Identity-only sign-ins now explain directly that the account cannot run models and prompt you to choose another account.

  [#208739](https://github.com/openclaw/openclaw/pull/208739).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Shows the required and allowed token counts when a chat request exceeds a provider's token limit, suggesting another model or provider on an unanswered chat and `/reset` or `/new` when earlier turns exist.
  The tailored notice remains visible after reopening the chat.

  [#208868](https://github.com/openclaw/openclaw/pull/208868).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops runaway tool calls that stream endless whitespace after 1,024 characters instead of 4,096 and ends the turn immediately with a clear message instead of silently retrying in the background.
  Completed tool results from earlier in the turn are preserved so you or a parent task can decide whether to continue or switch models.

  [#208886](https://github.com/openclaw/openclaw/pull/208886).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes small-context chats telling you to retry or run `/compact` when a single message is too large to fit beside the system prompt, tools, and summary.
  OpenClaw now reports that the request itself must shrink or move to a larger context window.

  [#208918](https://github.com/openclaw/openclaw/pull/208918).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows a configured fallback model to finish a turn after a completed Code Mode cell when every host call was a verified read.
  Shell writes, unfinished cells, and plugin lookups without an audited replay classification still block fallback.

  [`618b0b274e`](https://github.com/openclaw/openclaw/commit/618b0b274ee0cc75f65aa7febb1655d03de9c105).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).
- Shows the provider's refusal message when a model refuses a request after tool actions have run instead of replacing it with a generic no-answer error.
  Still reminds you that some tool actions may have already executed so you can verify before retrying.

  [`7f0eb9a174`](https://github.com/openclaw/openclaw/commit/7f0eb9a1747b6a97e5aee127883029b01482bdee).

  Thanks [@VACInc](https://github.com/VACInc) and [@RomneyDa](https://github.com/RomneyDa).



##### Google Gemini and media providers


- Fixes `openclaw infer audio transcribe --model` and `openclaw infer video describe --model` ignoring the requested model and sending files to a different configured provider.
  [#190287](https://github.com/openclaw/openclaw/pull/190287).

  Thanks [@alkor2000](https://github.com/alkor2000).
- Fixes Vydra Kling motion-control requests sending the character image as both image and video, requiring one HTTPS character image and one distinct HTTPS motion video.
  [#192028](https://github.com/openclaw/openclaw/pull/192028).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Runway Veo video generation sending invalid five-second defaults by applying model-specific durations of 4, 6, or 8 seconds for Veo 3.1 and 8 seconds for legacy `veo3`.
  [#192429](https://github.com/openclaw/openclaw/pull/192429).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes non-Gemini OpenRouter image models ignoring the requested aspect ratio.
  [#200041](https://github.com/openclaw/openclaw/pull/200041).

  Thanks [@brettdaman](https://github.com/brettdaman).
- Adds Google's Nano Banana 2.1 (`google/gemini-nano-banana-2.1`) as the default Google image-generation model with support for up to 14 reference images, panoramic aspect ratios (`1:4`, `4:1`, `1:8`, `8:1`), and 1K, 2K, and 4K output resolutions.
  [#200468](https://github.com/openclaw/openclaw/pull/200468).

  Thanks [@markmcd](https://github.com/markmcd) and [@obviyus](https://github.com/obviyus).
- Shows the provider's HTTP status and error code in attachment failure markers and Gateway warnings when audio, image, or video analysis fails.
  [#200502](https://github.com/openclaw/openclaw/pull/200502).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Google video generation rejecting valid inline videos right at the configured byte limit when base64 responses include whitespace.
  [#201264](https://github.com/openclaw/openclaw/pull/201264).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Gemini 3 `NO_REPLY` responses appearing as literal "NO_REPLY" messages in direct chats and announced automations when the thought signature arrives on a separate empty part.
  [#203174](https://github.com/openclaw/openclaw/pull/203174).

  Thanks [@obviyus](https://github.com/obviyus).
- Answers the first `talk.catalog` request with its snapshot once ready instead of immediately returning an unavailable warming error on new chats.
  [#203283](https://github.com/openclaw/openclaw/pull/203283).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes chat image generation getting a session stuck in an endless retry loop on text-only models when no vision model is available to describe the generated image.
  [#203375](https://github.com/openclaw/openclaw/pull/203375).

  Thanks [@hartmark](https://github.com/hartmark).
- Wraps long saved provider IDs inside Talk settings buttons on phones instead of clipping them.
  [#203620](https://github.com/openclaw/openclaw/pull/203620).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes attached videos being omitted when sent to native-video Gemini models on packaged npm builds.
  [#204415](https://github.com/openclaw/openclaw/pull/204415).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Google Live voice sessions altering or dropping input audio samples when microphone audio arrives split across multiple capture frames.
  [#205242](https://github.com/openclaw/openclaw/pull/205242).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Gemini 2.5 sessions failing on replayed tool calls after Google's December 1 reroute to Gemini 3 models, and marks `google/gemini-2.5-pro` and `google/gemini-2.5-flash` as deprecated in `openclaw doctor` advisories without changing your config.
  Run `openclaw doctor` to see deprecation warnings for any configured Gemini 2.5 references.

  [#205301](https://github.com/openclaw/openclaw/pull/205301).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Google Live ending audio turns early or missing end-of-speech when silence arrives in short callbacks or uses the alternate G.711 mu-law zero encoding.
  [#205311](https://github.com/openclaw/openclaw/pull/205311).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Google Live voice playback dropping audio or playback marks when a spoken response is split across multiple PCM parts.
  [#205364](https://github.com/openclaw/openclaw/pull/205364).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes configured `agents.defaults.imageMaxDimensionPx` being ignored at the provider context handoff and CLI runner image loader, which previously fell back to 1200 px.
  [#205663](https://github.com/openclaw/openclaw/pull/205663).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Gemini sessions compacting prematurely by recording the provider's measured context size instead of falling back to local estimates.
  [#207041](https://github.com/openclaw/openclaw/pull/207041).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw infer image generate` leaving OpenAI HTTP requests open after Ctrl-C, now closing the client request immediately without modifying existing output files.
  [#208078](https://github.com/openclaw/openclaw/pull/208078).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw infer image generate` hanging on open HTTP requests after Ctrl-C across Google, fal, MiniMax, OpenRouter, Microsoft Foundry, Comfy, and Vydra, now closing the connection and preserving existing output files.
  [#208112](https://github.com/openclaw/openclaw/pull/208112).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Google Gemini tool calls failing with a prompt-history rewrite error before tool results can be returned to the model.
  [#208191](https://github.com/openclaw/openclaw/pull/208191).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes image generation and editing reporting requested sizes as ignored when OpenClaw maps them to a supported provider preset, now reporting requested and applied sizes under `normalization.size`.
  [#208436](https://github.com/openclaw/openclaw/pull/208436).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Runway Veo 3.1 and Veo 3.1 Fast image-to-video advertising unsupported square output and sending invalid ratios, now listing `16:9` and `9:16` and normalizing square hints to landscape.
  [#208582](https://github.com/openclaw/openclaw/pull/208582).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes OpenAI image generation with a ChatGPT sign-in failing to use configured fallback models when those fallbacks are named by alias instead of full model ID.
  Aliases are now resolved in your configured fallback order after an account-specific HTTP 400 error.

  [#209058](https://github.com/openclaw/openclaw/pull/209058).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes per-model Deepgram language detection and smart formatting options being ignored when the model entry and audio defaults use different casing styles.
  Model-level settings now override audio defaults regardless of camelCase or snake_case spelling.

  [#209176](https://github.com/openclaw/openclaw/pull/209176).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Restores Runway MP4 video editing using `runway/aleph2` after Runway retired `gen4_aleph` and `gen3a_turbo`, and advises using `runway/gen4.5` or `runway/gen4_turbo` for image animation instead of silently rerouting.
  Omit the aspect ratio to keep the original framing or pass a target ratio such as `1:1`.

  [#209438](https://github.com/openclaw/openclaw/pull/209438).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Gemini models explicitly assigned to the Gemini CLI disappearing from the available model list even when the native CLI login is ready.
  Automatic routing and provider-selected API accounts keep their existing availability rules.

  [#209531](https://github.com/openclaw/openclaw/pull/209531).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Shows clear chat notices for Google AI Ultra plan daily-limit and eligibility refusals with refresh timing or Gemini API key guidance, keeps a renamed Google account's display name when signing in again, and stops advertising unsupported Fast mode on Google AI Ultra plan routes.
  Also adds the `formatUserFacingError` provider plugin hook so provider plugins can supply clear chat error messages for recognized failures.

  [#210103](https://github.com/openclaw/openclaw/pull/210103).

  Thanks [@obviyus](https://github.com/obviyus) and [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes chat notices for Google accounts without an eligible Google AI Ultra plan showing a generic billing title instead of leading with the plan eligibility sentence.
  [#210141](https://github.com/openclaw/openclaw/pull/210141).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Gemini audio transcription ignoring configured language hints while preserving custom transcription context.
  [`0579ba7c55`](https://github.com/openclaw/openclaw/commit/0579ba7c556e159a79718c8b242db94ee200b37e).
- Fixes Talk voice consults failing when the active chat runs on Claude CLI or a locked native harness.
  [`22ee2797d2`](https://github.com/openclaw/openclaw/commit/22ee2797d28cc12712d63383329cc87f344e0228).

  Thanks [@jacobtomlinson](https://github.com/jacobtomlinson) and [@RomneyDa](https://github.com/RomneyDa).



##### Model catalog, picker, and recommendations


- Fixes live-listed models from providers such as Together and Tencent TokenHub falling back to generic 128k text-only defaults instead of using the hosted catalog's context window, output cap, modalities, and pricing.
  [#200403](https://github.com/openclaw/openclaw/pull/200403).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes catalog enrichment overwriting narrower reasoning-effort levels reported by a live provider account so the effort picker only offers supported levels.
  [#200446](https://github.com/openclaw/openclaw/pull/200446).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes forced model-catalog refreshes reusing an already-finished discovery run instead of starting a fresh discovery after cleanup.
  [#200864](https://github.com/openclaw/openclaw/pull/200864).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Adds GPT-6.2 Sol, GPT-6.2 Astra, and Qwen4 Max to OpenClaw's curated model recommendations ahead of their predecessors.
  [#200945](https://github.com/openclaw/openclaw/pull/200945).

  Thanks [@obviyus](https://github.com/obviyus).
- Replaces five superseded model versions (`gpt-6.1-sol`, `gpt-6-astra`, `qwen3.8-max`, `claude-sonnet-5`, and `deepseek-v4-flash`) in curated recommendations with their newer successors.
  [#200963](https://github.com/openclaw/openclaw/pull/200963).

  Thanks [@obviyus](https://github.com/obviyus).
- Automatically refreshes provider model listings older than 15 minutes in the background when opening the model picker so newly launched models appear without restarting the Gateway.
  [#200988](https://github.com/openclaw/openclaw/pull/200988).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes model authentication operations losing a newly captured credential snapshot when preparing a freshly created agent database during a concurrent config reload or logout.
  [#201229](https://github.com/openclaw/openclaw/pull/201229).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Removes superseded HY4 Preview from curated model recommendations ahead of its December 6, 2026 retirement, keeping HY4 in place.
  Existing configurations and manual model selection are unchanged.

  [#201604](https://github.com/openclaw/openclaw/pull/201604).

  Thanks [@obviyus](https://github.com/obviyus).
- Releases retired remote model catalogs, plugin generations, and pricing deadline timers after a catalog refresh completes.
  [#201748](https://github.com/openclaw/openclaw/pull/201748).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Shares the Gateway directory-watch helper with prepared model catalog workers instead of spawning separate resident watch helpers.
  [#201817](https://github.com/openclaw/openclaw/pull/201817).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Releases retired per-agent model catalog state on Bun when another agent from the same preparation batch stays active.
  [#201907](https://github.com/openclaw/openclaw/pull/201907).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Removes the superseded Kimi K3 from the global recommended models list while keeping Kimi K3.1 Pro.
  [#202207](https://github.com/openclaw/openclaw/pull/202207).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw models list` omitting hosted model details when no Gateway is running, so listed models now show published limits instead of guessed defaults.
  The provider's own account listing still controls which models appear.

  [#202490](https://github.com/openclaw/openclaw/pull/202490).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes changes to `models.catalogRefresh.url` or `models.catalogRefresh.enabled` waiting up to six hours on a running Gateway, now applying the updated catalog source immediately without disrupting active turns.
  [#202583](https://github.com/openclaw/openclaw/pull/202583).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `models.list` briefly showing models omitted by a provider's account listing during the Gateway's initial startup read.
  [#202618](https://github.com/openclaw/openclaw/pull/202618).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds Gemini 4 Neon to the curated recommended models list right after Gemini 4 Carbon for providers that serve it.
  [#202912](https://github.com/openclaw/openclaw/pull/202912).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops OpenClaw from silently defaulting unconfigured installs to OpenAI, replying with clear model-setup instructions until you choose a model in Settings, `/model`, or `openclaw models set`.
  Existing installs updating from 2026.11.6 or earlier keep working as `openclaw doctor --fix` records the model they were actually using.

  [#203271](https://github.com/openclaw/openclaw/pull/203271).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds OpenClaw and Codex harness choices directly to the primary and fallback model dropdowns in Settings when a model supports both.
  [#203358](https://github.com/openclaw/openclaw/pull/203358).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Ranks Gemini 4 Carbon and Gemini 4 Neon ahead of Gemini 4 Argon in the recommended model shortlist.
  [#203389](https://github.com/openclaw/openclaw/pull/203389).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes removing a provider account aborting an in-flight model-catalog refresh instead of publishing the refreshed model state.
  [#203419](https://github.com/openclaw/openclaw/pull/203419).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Prioritizes available recommended models when breaking search ties across providers in the session and command-palette model pickers.
  [#203574](https://github.com/openclaw/openclaw/pull/203574).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Uses the newly selected provider's configured runtime when switching a chat to a different provider instead of keeping the previous provider's runtime.
  [#203973](https://github.com/openclaw/openclaw/pull/203973).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows each provider plugin's declared label in Settings, the model picker, and chat error headings, and renames the bundled Google AI Studio API-key route to Gemini API key.
  Custom names configured under `models.providers.<id>.name` still take precedence.

  [#204230](https://github.com/openclaw/openclaw/pull/204230).

  Thanks [@obviyus](https://github.com/obviyus).
- Runs internal turns such as subagent completions, cross-session messages, and restart continuations on the session's inherited parent model instead of switching back to the agent default.
  Prevents unnecessary provider switches that discard the session's prompt cache.

  [#204896](https://github.com/openclaw/openclaw/pull/204896).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes model picker refreshes failing with `UNAVAILABLE` when a hosted catalog update arrives while the refresh is in flight.
  [#204913](https://github.com/openclaw/openclaw/pull/204913).

  Thanks [@jalehman](https://github.com/jalehman) and [@RomneyDa](https://github.com/RomneyDa).
- Records typed messages and runs attachment and admission checks using the model a session inherits from its parent instead of the agent default.
  Affected child sessions show a one-time model-changed notice on the next typed message.

  [#205023](https://github.com/openclaw/openclaw/pull/205023).

  Thanks [@jalehman](https://github.com/jalehman).
- Skips evaluating unrelated providers during provider-scoped full model inventory requests, returning the same models and diagnostics with less work.
  [#205222](https://github.com/openclaw/openclaw/pull/205222).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Claude CLI models described only in the hosted catalog showing a synthetic 128k context window in `openclaw models list` and the model picker.
  [#205380](https://github.com/openclaw/openclaw/pull/205380).

  Thanks [@xilopaint](https://github.com/xilopaint).
- Fixes one configured provider missing an `api` field causing the entire `models.json` catalog to fail loading for all other valid providers.
  [#206390](https://github.com/openclaw/openclaw/pull/206390).

  Thanks [@obviyus](https://github.com/obviyus).
- Applies exponential retry backoff when background model catalog renewals repeatedly fail, reducing unnecessary provider requests and CPU use.
  [#206415](https://github.com/openclaw/openclaw/pull/206415).

  Thanks [@obviyus](https://github.com/obviyus) and [@DonnieFi](https://github.com/DonnieFi).
- Fixes `decision_evaluate` rejecting configured custom model IDs (such as `typesafe/decision`) that are absent from the prepared catalog before checking the provider's decision capabilities.
  [#206455](https://github.com/openclaw/openclaw/pull/206455).

  Thanks [@MertBasar0](https://github.com/MertBasar0).
- Fixes initial model discovery failing after restoring an agent SQLite database when a saved catalog contains JSON comments or trailing commas.
  [#206650](https://github.com/openclaw/openclaw/pull/206650).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Caches Codex model-catalog discovery across turns within its cache window instead of refetching `/models` three times per turn, avoiding multi-second delays behind corporate proxies, firewalls, or offline environments.
  [#206994](https://github.com/openclaw/openclaw/pull/206994).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes cached Codex model-catalog lookups serving a previous account's models for up to five minutes when an externally managed Codex app-server switches accounts.
  [#207089](https://github.com/openclaw/openclaw/pull/207089).

  Thanks [@obviyus](https://github.com/obviyus).
- Shares account-level model access facts across managed worktrees and secondary workspaces so turns and subagent reports no longer fail access-program checks that pass in the main workspace.
  [#207277](https://github.com/openclaw/openclaw/pull/207277).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds `/default` as a built-in slash shorthand to reset a session back to its configured default model, even when no model aliases are configured.
  Any skill or command named `default` still takes precedence, and similar words or URLs ending in `/default` stay untouched.

  [#208653](https://github.com/openclaw/openclaw/pull/208653).

  Thanks [@VACInc](https://github.com/VACInc).
- Releases superseded remote model catalog snapshots in memory when newer catalog updates arrive.
  [`58e850fab3`](https://github.com/openclaw/openclaw/commit/58e850fab39ce26309e5d149db0053c631331efe).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).



##### OpenAI, GPT-6.2, and Codex


- Fixes ChatGPT and Codex OAuth profiles staying blocked until the weekly reset when included usage is exhausted even though purchased credits remain.
  Accounts with no credits, depleted workspace credits, or a reached overage cap still block until reset.

  [#154631](https://github.com/openclaw/openclaw/pull/154631).

  Thanks [@coletebou](https://github.com/coletebou).
- Fixes silent Codex turns with confirmed running background commands failing with a missing tool-result error and leaving the session stuck.
  [#196062](https://github.com/openclaw/openclaw/pull/196062).

  Thanks [@aatreya](https://github.com/aatreya).
- Fixes denying audited OpenClaw memory plugin tools such as Memory Core `intent` from also disabling unrelated native Codex hosted apps like GitHub.
  [#197030](https://github.com/openclaw/openclaw/pull/197030).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes native Codex model catalog lookups failing with repeated retries through OpenClaw's inference relay.
  [#197768](https://github.com/openclaw/openclaw/pull/197768).

  Thanks [@bdjben](https://github.com/bdjben).
- Fixes models that list `none` in `compat.supportedReasoningEfforts` being rejected on native Codex routes.
  [#198387](https://github.com/openclaw/openclaw/pull/198387).

  Thanks [@dankarization](https://github.com/dankarization).
- Keeps replies running when a native model catalog lookup times out instead of aborting the turn before the selected model or fallbacks can run.
  [#199039](https://github.com/openclaw/openclaw/pull/199039).

  Thanks [@MoerAI](https://github.com/MoerAI).
- Stops Codex conversations from repeating hosted connector discovery on every message when a configured plugin app is unavailable, caching the negative result for up to one minute while keeping installs and manual refreshes immediate.
  [#199120](https://github.com/openclaw/openclaw/pull/199120).

  Thanks [@jjjhenriksen](https://github.com/jjjhenriksen).
- Fixes `view_image`, inbound image pre-analysis, and `openclaw infer image describe` failing with a missing API key error when OpenAI is connected only through ChatGPT OAuth.
  [#199299](https://github.com/openclaw/openclaw/pull/199299).

  Thanks [@etzelm](https://github.com/etzelm) and [@VACInc](https://github.com/VACInc).
- Fixes Codex quota fallback failing to preserve the hook-enriched user prompt when falling back from native to embedded execution.
  [#200363](https://github.com/openclaw/openclaw/pull/200363).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Keeps the opening instruction when fitting an oversized current request within the Codex runtime's per-turn text limit.
  [#200690](https://github.com/openclaw/openclaw/pull/200690).

  Thanks [@obviyus](https://github.com/obviyus).
- Reduces local CPU and memory overhead on each turn after compaction in long OpenAI Responses conversations.
  [#200715](https://github.com/openclaw/openclaw/pull/200715).

  Thanks [@steipete](https://github.com/steipete).
- Attaches oversized current requests as a file when running through Codex instead of dropping the middle of the prompt.
  [#200735](https://github.com/openclaw/openclaw/pull/200735).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds support for GPT-6.2 Astra and GPT-6.2 Sol across OpenAI subscription, API-key, and ClawRouter routes with image input, Responses tools, reasoning levels, and current context and service-tier cost accounting.
  [#200766](https://github.com/openclaw/openclaw/pull/200766).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Updates the bundled Codex runtime to 0.169.0 so native Codex discovery can see newer ChatGPT models such as GPT-6.2 Sol and GPT-6.2 Astra and handle uploaded audio-file references.
  [#200784](https://github.com/openclaw/openclaw/pull/200784).

  Thanks [@VACInc](https://github.com/VACInc) and [@bdjben](https://github.com/bdjben).
- Fixes OpenClaw omitting prompt images for GPT-6.2 Sol and GPT-6.2 Astra routed through ClawRouter when the router catalog omits input types.
  [#200878](https://github.com/openclaw/openclaw/pull/200878).

  Thanks [@whoisaldo](https://github.com/whoisaldo).
- Preserves actionable native executable launch errors when starting bundled Codex on Node 24 instead of reporting a generic app-server failure.
  [#200900](https://github.com/openclaw/openclaw/pull/200900).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Reduces CPU and memory allocation while streaming long Codex answers by avoiding repeated full-text candidate copies.
  [#200950](https://github.com/openclaw/openclaw/pull/200950).

  Thanks [@steipete](https://github.com/steipete).
- Fixes streamed replies from Codex agents dropping whitespace-only chunks such as line breaks and ending with a stream error.
  [#201102](https://github.com/openclaw/openclaw/pull/201102).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Automatically surfaces newly launched ChatGPT subscription models in the model picker within six hours of a supporting Codex release, without waiting for an OpenClaw update.
  If a Codex-harness turn needs a newer global Codex CLI, OpenClaw now shows the exact upgrade command and offers a Start a new session button in Control UI to run it on the OpenClaw harness.

  [#201130](https://github.com/openclaw/openclaw/pull/201130).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes resumed Codex conversations failing with an active-writer conflict when a catalog or binding request and a model turn prepare Git settings differently.
  [#201474](https://github.com/openclaw/openclaw/pull/201474).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes ChatGPT model discovery failing to list newer models or making unnecessary registry requests when npm is unavailable.
  [#201493](https://github.com/openclaw/openclaw/pull/201493).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Codex subagent spawns failing on case-insensitive filesystems such as macOS when an agent's directory name includes capital letters.
  [#201520](https://github.com/openclaw/openclaw/pull/201520).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows saved conversations on a remote Codex app-server to recover after a failed turn once Codex unloads the failed runtime, and explains when another subscriber is keeping the thread loaded.
  Check the previous turn's effects before retrying because recovery does not automatically resend your message.

  [#201621](https://github.com/openclaw/openclaw/pull/201621).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes Codex setup and repair verification rejecting the official standalone installer's `codex -> bin/codex` symlink.
  [#201657](https://github.com/openclaw/openclaw/pull/201657).

  Thanks [@DonnieFi](https://github.com/DonnieFi).
- Fixes `openai/gpt-6-luna` failing with "does not support chat" when used through a ChatGPT or Codex subscription route.
  [#201746](https://github.com/openclaw/openclaw/pull/201746).

  Thanks [@MertBasar0](https://github.com/MertBasar0).
- Waits up to two minutes for a remote Codex turn that is still running after a Gateway restart before continuing, instead of immediately failing with a thread conflict error.
  If the remote turn is still running after two minutes, the reply explains that the work is still running and asks you to send a new message once it finishes.

  [#201761](https://github.com/openclaw/openclaw/pull/201761).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Stops an unconfigured, signed-out Gateway from starting Codex at boot just to warm the built-in fallback model.
  [#201915](https://github.com/openclaw/openclaw/pull/201915).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Displays multiple OpenAI accounts side by side in Settings under Models, Provider access, and OpenAI with separate quota-window and Credits rows, hover plan details, and drag or arrow-key priority ordering.
  [#202324](https://github.com/openclaw/openclaw/pull/202324).

  Thanks [@jesse-merhi](https://github.com/jesse-merhi).
- Uses the numeric OpenClaw release version for ChatGPT subscription model discovery without blocking on an npm registry lookup.
  [#202380](https://github.com/openclaw/openclaw/pull/202380).

  Thanks [@obviyus](https://github.com/obviyus) and [@daniel-lxs](https://github.com/daniel-lxs).
- Sends the numeric OpenClaw release version in the ChatGPT Responses `version` header so prerelease and dev builds pass backend model gates consistently with model discovery.
  [#202427](https://github.com/openclaw/openclaw/pull/202427).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes signing into a second ChatGPT workspace under the same email overwriting the first connected workspace, allowing Personal and Business workspaces to stay connected together.
  If an earlier sign-in already overwrote a workspace, sign into that workspace again. From the CLI, you can also specify a distinct `--profile-id`.

  [#202626](https://github.com/openclaw/openclaw/pull/202626).

  Thanks [@TheAngryPit](https://github.com/TheAngryPit) and [@sallyom](https://github.com/sallyom).
- Fixes ChatGPT Responses models that do not cache top-level instructions reprocessing the entire system prompt uncached on every turn, moving it into leading developer input so provider prefix caching applies.
  [#202720](https://github.com/openclaw/openclaw/pull/202720).

  Thanks [@Avi974](https://github.com/Avi974) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes Codex fallback models failing with an immutable prompt projection error after an earlier embedded model attempt fails.
  The Codex fallback now reuses the frozen prompt text recorded by the earlier attempt so the model receives the same text stored in the transcript.

  [#204005](https://github.com/openclaw/openclaw/pull/204005).

  Thanks [@stealthybear](https://github.com/stealthybear).
- Fixes setup verification rejecting a successful inference check when an agent uses an implicitly selected Codex runtime without an explicit runtime pin.
  [#204296](https://github.com/openclaw/openclaw/pull/204296).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Runs unconfigured OpenAI cyber models under Daybreak Red by default in channel chats, automations, CLI runs, and subagents instead of failing at Standard.
  Explicit access-program settings, saved session choices, and operator role limits still apply.

  [#204325](https://github.com/openclaw/openclaw/pull/204325).

  Thanks [@steipete](https://github.com/steipete).
- Offers only the OpenAI speed tiers your API key advertises for the selected model, hiding unsupported options like Ultrafast on GPT-6 Cyber and stopping per-turn retry penalties.
  [#204392](https://github.com/openclaw/openclaw/pull/204392).

  Thanks [@steipete](https://github.com/steipete).
- Triggers immediate model fallback when a Codex workspace runs out of credits instead of retrying the same model until retries are exhausted.
  [#205321](https://github.com/openclaw/openclaw/pull/205321).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops adding legacy GPT-5 behavior and tone prompt instructions to GPT-6 models, including Astra and Sol.
  [#205787](https://github.com/openclaw/openclaw/pull/205787).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Fixes reused Codex workers sharing a delivery ID across tasks so parent agents reliably receive later answers.
  [#206014](https://github.com/openclaw/openclaw/pull/206014).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Prevents late completion notices from an earlier task on a reused Codex worker from completing or overwriting a newer task.
  [#206080](https://github.com/openclaw/openclaw/pull/206080).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes Codex reporting a misleading relay-unavailable error when a resumed worker belongs to a different parent thread, instead explaining that parent ownership could not be verified and blocking input to that worker.
  [#206114](https://github.com/openclaw/openclaw/pull/206114).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes the Gateway staying marked active and refusing idle handoff after a resumed Codex worker finishes a turn submitted following a cold restart.
  [#206137](https://github.com/openclaw/openclaw/pull/206137).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Strips per-call `timeoutMs` and `timeoutSeconds` overrides after the Codex watchdog applies them so closed-schema tools like `workboard_complete` no longer fail validation after pre-call gates pass.
  [#206400](https://github.com/openclaw/openclaw/pull/206400).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes long Codex chats remaining permanently stuck after exceeding the 32 MiB local inference relay limit by letting the next message continue with bounded history.
  [#206475](https://github.com/openclaw/openclaw/pull/206475).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps skill-library and widget tool definitions consistent when resuming a saved Codex chat after a Gateway restart so the chat stays on its original parent thread, though existing chats need one eligible human turn after updating to record these settings and default parents still cannot send new input to earlier native children after a cold resume.
  [#206821](https://github.com/openclaw/openclaw/pull/206821).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Honors thinking set to off on bounded Codex API-key turns so utility completions like activity recaps stop spending their output token cap on hidden reasoning.
  [#206881](https://github.com/openclaw/openclaw/pull/206881).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds built-in OpenClaw runtime catalog and sampling support for `openai/gpt-6.1-terra` so it works immediately without prior model discovery.
  [#207047](https://github.com/openclaw/openclaw/pull/207047).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes OpenAI Responses reporting standard-rate costs instead of priority rates when the provider returns `service_tier` as `fast`.
  [#207078](https://github.com/openclaw/openclaw/pull/207078).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops detached child processes when forcibly shutting down the Codex app-server under heavy Linux CPU load or after a failed startup.
  [#207578](https://github.com/openclaw/openclaw/pull/207578).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes queued follow-up turns falling back to an API-key-only route instead of staying on the configured Codex subscription route.
  [#208294](https://github.com/openclaw/openclaw/pull/208294).

  Thanks [@brandon-julio-t](https://github.com/brandon-julio-t).
- Deduplicates identical silent background-command outputs when waking a fresh Codex thread so the thread avoids repeated output replays while keeping distinct command results and ordering intact.
  [#208299](https://github.com/openclaw/openclaw/pull/208299).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Codex attaching extra inspection photos it opened to check its work after sending the image chosen for a conversation.
  [#208365](https://github.com/openclaw/openclaw/pull/208365).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes unrelated approval writes invalidating valid Codex Allow Always approvals on paired devices and failing turns before dispatch, while still prompting again if the session moves.
  [#208451](https://github.com/openclaw/openclaw/pull/208451).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes OpenAI Daybreak chats being refused whenever any unrelated provider's model list fails to refresh.
  Access checks now look at failures for the selected provider only, so another unreachable provider or bad key no longer blocks entitled Daybreak turns.

  [#208883](https://github.com/openclaw/openclaw/pull/208883).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes fresh Codex agents on macOS failing to initialize when a launcher such as `/usr/bin/env` briefly returns an inspection error during startup.
  Retries native process argument inspection within the startup deadline after verifying the live child identity.

  [`1b0f978670`](https://github.com/openclaw/openclaw/commit/1b0f97867049ce96c9382d53a9a9af3ec11e5b97).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).
- Stops GPT-Live voice sessions from inventing progress claims or spoken acknowledgments before client-owned host calls return a real result.
  Delegated calls wait for the host control result before reporting status.

  [`2646e63d37`](https://github.com/openclaw/openclaw/commit/2646e63d3791222bcf3c7bc65bf96f6ffd9aa7f8).

  Thanks [@jacobtomlinson](https://github.com/jacobtomlinson) and [@RomneyDa](https://github.com/RomneyDa).
- Requires a live parent-local inference relay before dispatching protected Codex continuations so stale instructions cannot slip through after native compaction.
  Rejected dispatches preserve active native work, while ordinary idle turns keep their existing behavior.

  [`90b03464cb`](https://github.com/openclaw/openclaw/commit/90b03464cb570fecf1100d99a3fee20bfe5c70eb).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Prompt caching and context compaction


- Fixes Sign in with ChatGPT requests omitting session affinity headers so conversations now reuse the provider's prompt cache after the first turn.
  [#197588](https://github.com/openclaw/openclaw/pull/197588).

  Thanks [@sukhdeepjohar](https://github.com/sukhdeepjohar).
- Fixes steering messages on custom OpenAI Responses routes shifting runtime context ahead of earlier tool calls and breaking the provider's prompt cache.
  [#198736](https://github.com/openclaw/openclaw/pull/198736).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes predicted context overflows rewriting earlier cached tool results and breaking warm prompt caches, compacting the conversation instead.
  [#199530](https://github.com/openclaw/openclaw/pull/199530).

  Thanks [@obviyus](https://github.com/obviyus) and [@steipete](https://github.com/steipete).
- Stops turns from failing on soft context-pressure thresholds when the request still fits the model window, scheduling compaction only at safe boundaries.
  [#200714](https://github.com/openclaw/openclaw/pull/200714).

  Thanks [@obviyus](https://github.com/obviyus) and [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes system prompts on `gpt-6.2-astra` and `gpt-6.2-sol` being billed as uncached input on every turn by sending them in a cacheable input position instead of the uncached Responses `instructions` field.
  [#201094](https://github.com/openclaw/openclaw/pull/201094).

  Thanks [@obviyus](https://github.com/obviyus) and [@steipete](https://github.com/steipete).
- Fixes long chats losing their provider prompt cache after an older compaction scrolls out of the hydrated transcript window, and excludes redundant system-prompt update messages from compaction summaries.
  [#201655](https://github.com/openclaw/openclaw/pull/201655).

  Thanks [@obviyus](https://github.com/obviyus).
- Freezes a session's prompt-series tool definitions at its first request and enforces per-turn tool restrictions at execution time so prompt caches stay warm across cron runs, guests, and MCP changes.
  [#201710](https://github.com/openclaw/openclaw/pull/201710).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops projected prompt updates from merging into the next user message after a silent turn on providers without mid-conversation system messages, preserving prompt cache hits.
  [#201843](https://github.com/openclaw/openclaw/pull/201843).

  Thanks [@obviyus](https://github.com/obviyus).
- Lets slow auto-compaction runs use their configured `agents.defaults.compaction.timeoutSeconds` budget instead of being cut off as stalled after six minutes.
  [#201928](https://github.com/openclaw/openclaw/pull/201928).

  Thanks [@chessing234](https://github.com/chessing234).
- Fixes worker-node sessions losing prompt cache hits after mid-session instruction changes by pinning the initial system prompt and appending updates to the turn.
  [#202568](https://github.com/openclaw/openclaw/pull/202568).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops the embedded agent runner from sliding the model-context history window between compactions, preserving prompt-cache prefixes and OpenAI Responses continuations.
  [#203536](https://github.com/openclaw/openclaw/pull/203536).

  Thanks [@obviyus](https://github.com/obviyus).
- Aligns plugin agent harnesses including Codex app-server, Agents API, and Muse so session history only shortens at compaction instead of sliding between turns.
  [#203559](https://github.com/openclaw/openclaw/pull/203559).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps background runs such as skill reviews, memory flushes, `/btw` questions, and compaction summaries from resetting a conversation's OpenAI Responses continuation chain.
  [#203568](https://github.com/openclaw/openclaw/pull/203568).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows tool-free background session forks to keep the session's hosted `web_search` tool declaration so they reuse the cached prompt prefix while still blocking tool execution.
  [#203601](https://github.com/openclaw/openclaw/pull/203601).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves attached document text from steered messages in session transcripts so later runs retain the document context and keep the prompt-cache prefix intact.
  [#203627](https://github.com/openclaw/openclaw/pull/203627).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps provider-hosted web search in the tool list for background review forks so reviews reuse the parent session's warm prompt cache instead of paying for a full uncached prompt.
  [#203919](https://github.com/openclaw/openclaw/pull/203919).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps settled-turn summary requests within their per-token byte budget so screenshot-heavy interrupted turns replace oversized images with short notices instead of overflowing.
  [#204028](https://github.com/openclaw/openclaw/pull/204028).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds warm prompt-cache compaction across every built-in model route so automatic compaction reuses the session's cached prompt prefix instead of paying for a full uncached summary request.
  Falls back to the bounded client compactor automatically if a warm summary is empty, ends early, or attempts a tool call.

  [#204111](https://github.com/openclaw/openclaw/pull/204111).

  Thanks [@obviyus](https://github.com/obviyus).
- Aligns client maintenance and request-boundary automatic compaction so warm summary requests keep headroom instead of running out of space on 200k windows.
  [#204180](https://github.com/openclaw/openclaw/pull/204180).

  Thanks [@obviyus](https://github.com/obviyus).
- Updates automatic compaction to trigger consistently at 85% of the context window across client, request-boundary, Anthropic server, and OpenAI Responses routes.
  Explicit `anthropicCompactThreshold` and `responsesCompactThreshold` overrides and small-window reserve limits remain unchanged.

  [#204210](https://github.com/openclaw/openclaw/pull/204210).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds automatic read-only prompt-cache prewarms for idle sessions on supported Anthropic Messages and OpenAI Responses routes so returning to a long chat avoids paying a full cache rewrite.
  Prewarms run detached without writing to conversation history or generating output, and skip requests that would change the cached prefix.

  [#204219](https://github.com/openclaw/openclaw/pull/204219).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps the user's own message verbatim in conversation history after mid-turn compaction instead of replacing it with a hidden continuation turn.
  This also preserves the provider prompt cache across the following turn.

  [#204313](https://github.com/openclaw/openclaw/pull/204313).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes manual `/compact` failing with an auth-profile mismatch on child sessions by using the model inherited from the parent session.
  [#204755](https://github.com/openclaw/openclaw/pull/204755).

  Thanks [@jalehman](https://github.com/jalehman).
- Prevents automatic compaction from re-triggering on every turn in tight context windows by fitting summaries to half the available post-compaction budget.
  [#204758](https://github.com/openclaw/openclaw/pull/204758).

  Thanks [@obviyus](https://github.com/obviyus).
- Reuses the turn's cached prompt prefix on OpenAI Responses and Anthropic Messages during end-of-turn recovery requests after `NO_REPLY` tool turns while keeping tool calls disabled.
  [#207052](https://github.com/openclaw/openclaw/pull/207052).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps `claude-cli` system prompts aligned with the conversation's recorded channel during inter-session messages and subagent completions so Claude stops rewriting the full prompt cache on turn switches.
  [#207426](https://github.com/openclaw/openclaw/pull/207426).

  Thanks [@stealthybear](https://github.com/stealthybear).
- Fixes running `/compact` as the first action in a forked Claude CLI chat compacting the parent conversation's native transcript instead of isolating compaction to the fork.
  [#208192](https://github.com/openclaw/openclaw/pull/208192).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes turn-specific exec session hints invalidating the warm prompt cache when system prompts rebuild during channel or inter-session turns.
  [#208337](https://github.com/openclaw/openclaw/pull/208337).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes running `/compact` before sending a message in a Claude CLI chat forked onto a different account using the parent's credential, now explaining that you must send a message in the fork first.
  For a cross-account Claude fork, send a message in the fork before running `/compact`.

  [#208415](https://github.com/openclaw/openclaw/pull/208415).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes forking a Claude CLI chat after consecutive `/compact` commands retaining a compacted-away message UUID that caused the fork's first `/compact` to fail.
  [#208535](https://github.com/openclaw/openclaw/pull/208535).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes a failed first `/compact` on a forked Claude Code chat saving the invalid session ID from the error and breaking subsequent retries.
  [#208548](https://github.com/openclaw/openclaw/pull/208548).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes automatic warm compaction summaries being rejected by the local token precheck and falling back to slower, uncached cold compaction.
  Warm summaries now price against the turn's measured provider usage instead of overestimating dense tool output.

  [#208893](https://github.com/openclaw/openclaw/pull/208893).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes channel chats on Claude CLI rewriting their full prompt cache whenever the Model Aliases section drops out of the system prompt.
  Channel turns now reuse their prepared model snapshot consistently so the system prompt stays stable across turns.

  [#209486](https://github.com/openclaw/openclaw/pull/209486).

  Thanks [@stealthybear](https://github.com/stealthybear).



##### Provider sign-in and authentication


- Improves model-route authentication errors to explain the required credential class and API adapter, and fixes token-sharing OAuth being misclassified on API-key routes.
  [#197737](https://github.com/openclaw/openclaw/pull/197737).

  Thanks [@DanCanadian](https://github.com/DanCanadian).
- Fixes `/auth` provider sign-in inside `openclaw tui --local` failing on the TUI's own state lock and refreshes active session credentials immediately so the next message uses the new login.
  [#200605](https://github.com/openclaw/openclaw/pull/200605).

  Thanks [@ArcueidMP](https://github.com/ArcueidMP).
- Fixes `openclaw models auth login` printing multi-line device-code instructions as a single run-together paragraph with literal `\n` characters when the local Gateway handles login.
  [#200884](https://github.com/openclaw/openclaw/pull/200884).

  Thanks [@deepujain](https://github.com/deepujain).
- Keeps existing configured model rows and `thinkingLevelMap` settings unchanged when you sign in to a provider again with `openclaw models auth login`.
  [#201742](https://github.com/openclaw/openclaw/pull/201742).

  Thanks [@MertBasar0](https://github.com/MertBasar0).
- Updates `openclaw models auth` command help to state that the sole configured agent is used by default and `--agent` is required when multiple agents are configured.
  [#202083](https://github.com/openclaw/openclaw/pull/202083).

  Thanks [@Linux2010](https://github.com/Linux2010).
- Adds browser device-code sign-in for OpenCode Console and OpenCode Go in Settings and the CLI so you can connect accounts without copying an API key.
  Sign in separately for OpenCode Console and OpenCode Go through Settings > Models > Add account or `openclaw models auth login`.

  [#202949](https://github.com/openclaw/openclaw/pull/202949).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes OpenCode Console and OpenCode Go browser sign-ins showing an empty model list by authenticating live catalog discovery with the saved OAuth credential.
  [#202976](https://github.com/openclaw/openclaw/pull/202976).

  Thanks [@obviyus](https://github.com/obviyus).
- Selects and verifies a default primary model after credential-only browser sign-ins when an agent has no model configured yet, and keeps the "Set up a model" prompt visible until one is chosen.
  [#203118](https://github.com/openclaw/openclaw/pull/203118).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds a Sign in entry point directly on enabled provider plugin settings pages and lets you start a new chat with a chosen model right after guided sign-in without changing your default.
  [#203379](https://github.com/openclaw/openclaw/pull/203379).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Unifies provider sign-in failure handling across the Control UI, chat `/login`, and CLI with plain-language causes, visible paste fields, inline retry for recoverable mistakes, and a Start sign-in again action for terminal failures.
  [#203394](https://github.com/openclaw/openclaw/pull/203394).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops the browser sign-in dialog from re-displaying an already approved device code while OpenClaw saves credentials and checks the model.
  [#203455](https://github.com/openclaw/openclaw/pull/203455).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves an active provider sign-in dialog when you leave the Control UI tab, lose the socket connection, or reload the tab on mobile or desktop.
  [#203478](https://github.com/openclaw/openclaw/pull/203478).

  Thanks [@obviyus](https://github.com/obviyus).
- Simplifies post-sign-in model check failures such as rate limits into one clear sentence in the Control UI dialog.
  [#203499](https://github.com/openclaw/openclaw/pull/203499).

  Thanks [@obviyus](https://github.com/obviyus).
- Lets browser-based model provider sign-in complete cleanly after a Gateway disconnect or page reload instead of stalling on a request error.
  [#203900](https://github.com/openclaw/openclaw/pull/203900).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Uses a model listed by the provider account during Test access instead of probing an unlisted manifest model, and reports No model when discovery finds no usable candidate.
  [#204071](https://github.com/openclaw/openclaw/pull/204071).

  Thanks [@TheAngryPit](https://github.com/TheAngryPit).
- Fixes nested offline local model runs trying to contact a local Gateway to resolve SecretRef API keys while the enclosing command already holds the state database exclusively.
  [#205838](https://github.com/openclaw/openclaw/pull/205838).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes non-chat model runs (such as HTTP, worker turns, and simple completions) failing until Gateway restart if an OAuth credential refresh rebuild was superseded, recovering automatically on the next turn.
  [#206782](https://github.com/openclaw/openclaw/pull/206782).

  Thanks [@VACInc](https://github.com/VACInc).
- Shows the exact route and credential mismatch guidance in chat when a model route requires a different credential type instead of asking you to sign in again.
  [#206797](https://github.com/openclaw/openclaw/pull/206797).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes sessions pinned to an OAuth-discovered model failing with a model-not-found error until restart when a model-runtime rebuild overlaps an in-progress OAuth token refresh.
  [#206806](https://github.com/openclaw/openclaw/pull/206806).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes scheduled model catalog refreshes repeatedly warning that OpenAI is unavailable by renewing expiring ChatGPT sign-in tokens in the background.
  [#208576](https://github.com/openclaw/openclaw/pull/208576).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes pinned OpenAI audio transcription profiles silently falling back to `OPENAI_API_KEY` on a rate limit instead of reporting the pinned profile's error.
  Unpinned API-key rotation and separately configured fallback models keep their existing behavior.

  [#209108](https://github.com/openclaw/openclaw/pull/209108).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Adds Google AI Ultra plan sign-in for Gemini models for eligible Google AI Ultra subscribers alongside Gemini API keys on one Google card, adds **Sign out on this device** and **Disconnect account** for browser-signed-in accounts, lets you rename saved model accounts on the Models page, and lists browser sign-in providers first when adding a provider.
  Disconnect account also asks the provider to revoke OpenClaw's access when the provider plugin supports it, and published account model listings are reused across picker rows.

  [#210025](https://github.com/openclaw/openclaw/pull/210025).

  Thanks [@obviyus](https://github.com/obviyus), [@TheAngryPit](https://github.com/TheAngryPit), and [@daniel-lxs](https://github.com/daniel-lxs).




#### Automations and Scheduling

A redesigned Automations workspace with natural-language schedules alongside stronger delivery reliability, webhooks, background runs, and restart recovery.



##### Automations workspace and editor


- Redesigns the Automations page in the Control UI to show an automation's saved prompt and Activity history first, moving settings behind Edit with an expandable Advanced section.
  [#200808](https://github.com/openclaw/openclaw/pull/200808).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates automation schedule editing in the Control UI to read as an interactive sentence such as Daily on weekdays at 9 AM, while keeping Custom cron and time zone fields available.
  [#200817](https://github.com/openclaw/openclaw/pull/200817).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Automatically names new automations created in the Control UI from their prompt so you no longer have to invent a title before saving.
  [#201184](https://github.com/openclaw/openclaw/pull/201184).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Replaces the plain-text agent ID field in the automation editor with a visual agent picker showing avatars and names.
  [#201213](https://github.com/openclaw/openclaw/pull/201213).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Simplifies the automation editor's schedule tray into a single evenly spaced line and removes the redundant schedule summary text.
  [#201214](https://github.com/openclaw/openclaw/pull/201214).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Updates the automation editor to use the same searchable model picker and reasoning effort slider as the chat composer instead of raw model references and free-text reasoning inputs.
  [#201218](https://github.com/openclaw/openclaw/pull/201218).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Organizes automation Advanced settings into clear cards (General, Task, Timing, Conditions, Results, and Failure alerts) with plain-language labels and help text.
  [#201219](https://github.com/openclaw/openclaw/pull/201219).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the **Inspect run** link in isolated automation chat announcements opening an empty missing session instead of the recorded run.
  [#201899](https://github.com/openclaw/openclaw/pull/201899).

  Thanks [@omerough](https://github.com/omerough).
- Adds compact automation cards in chat when an agent or template saves one or more automations, with direct links to each job's settings and an on/off switch.
  [#202126](https://github.com/openclaw/openclaw/pull/202126).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Separates configured schedule timing from live run status in the automation editor, placing distinct one-shot run status under the automation instead of beside the date.
  [#202260](https://github.com/openclaw/openclaw/pull/202260).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows automation cards in chat only after the scheduler confirms a save, updating them during the active turn for Code Mode saves instead of displaying uncreated plans or failed attempts.
  [#202271](https://github.com/openclaw/openclaw/pull/202271).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Marks deleted automations as Removed on their original chat card without offering a Retry button, while keeping Retry for temporary loading failures.
  [#203276](https://github.com/openclaw/openclaw/pull/203276).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes the first chat message sent after a Control UI reconnect losing automation management access.
  [#204669](https://github.com/openclaw/openclaw/pull/204669).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes renaming or cloning a one-shot automation in Control UI rescheduling its run time if the browser's time zone changed while the editor was open.
  [#205540](https://github.com/openclaw/openclaw/pull/205540).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Lets operators re-enable a transferred completed one-shot automation on a new schedule without hitting repeated cron-store-changed errors.
  [#207568](https://github.com/openclaw/openclaw/pull/207568).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps an already-started cron turn running when its job is edited instead of aborting the turn or stopping a self-repairing job.
  [#207947](https://github.com/openclaw/openclaw/pull/207947).

  Thanks [@obviyus](https://github.com/obviyus).



##### Channel, session, and template automations


- Keeps native reminder scheduling tools visible in crowded Code Mode sessions so agents do not spawn extra CLI processes just to schedule reminders.
  [#187392](https://github.com/openclaw/openclaw/pull/187392).

  Thanks [@fonchaves](https://github.com/fonchaves).
- Fixes isolated cron agent runs failing before calling the model when `tools.allow` is configured as an empty list.
  [#197590](https://github.com/openclaw/openclaw/pull/197590).

  Thanks [@wr-web](https://github.com/wr-web).
- Fixes messages sent by a scheduled run to a busy Claude CLI session failing with an expired source-authority error once the sender run finishes.
  [#199343](https://github.com/openclaw/openclaw/pull/199343).

  Thanks [@etzelm](https://github.com/etzelm) and [@VACInc](https://github.com/VACInc).
- Fixes chat-created automations stopping and recurring watchers being permanently disabled when their originating chat is edited, reset, or compacted while the automation runs.
  [#200396](https://github.com/openclaw/openclaw/pull/200396).

  Thanks [@obviyus](https://github.com/obviyus).
- Assigns child sessions and scheduled jobs created from a shared conversation to the verified person who asked rather than the agent or original conversation opener.
  [#200952](https://github.com/openclaw/openclaw/pull/200952).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes automations created from Telegram private chats failing with an unavailable-account error by preserving their Telegram account and owner context. Existing jobs saved before this update need a one-time reauthorization from their original Telegram conversation.
  [#201008](https://github.com/openclaw/openclaw/pull/201008).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes users with write access being blocked from scheduling recurring jobs after taking over a Control UI chat that an agent originally started.
  [#201015](https://github.com/openclaw/openclaw/pull/201015).

  Thanks [@VACInc](https://github.com/VACInc).
- Extends host-verified requester tracking for scheduled automations to all messaging channels and fixes Discord automations using the verified ingress account.
  [#201159](https://github.com/openclaw/openclaw/pull/201159).

  Thanks [@obviyus](https://github.com/obviyus).
- Verifies automation owner profiles before running scheduled tasks and pauses legacy runs with `openclaw doctor --fix` recovery guidance when the recorded owner profile is missing.
  [#201287](https://github.com/openclaw/openclaw/pull/201287).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski) and [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps configured agent skills and managed worktree skills available when scheduled automations run in a saved workspace or worktree.
  [#201747](https://github.com/openclaw/openclaw/pull/201747).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes session-targeted cron replies being injected into model context twice, so the model sees its automation reply once while chat still displays it once.
  [#201838](https://github.com/openclaw/openclaw/pull/201838).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps automations created behind a trusted proxy running after proxy admission settings change instead of auto-disabling them with an authentication-owner error.
  [#202018](https://github.com/openclaw/openclaw/pull/202018).

  Thanks [@jalehman](https://github.com/jalehman).
- Schedules new Template automations in the adding device's time zone instead of the Template's declared time zone, falling back to the Template's zone when no valid client time zone is provided.
  [#202175](https://github.com/openclaw/openclaw/pull/202175).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Automatically restarts a stopped Docker sandbox container before running the next cron script or condition check instead of failing repeatedly.
  [#202472](https://github.com/openclaw/openclaw/pull/202472).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes scheduled sessions whose primary channel is Telegram losing access to Slack read actions and token selection in the message tool.
  [#202793](https://github.com/openclaw/openclaw/pull/202793).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes one-shot cron jobs staying stuck until timeout after their spawned child agent has already finished and returned its answer.
  [#204621](https://github.com/openclaw/openclaw/pull/204621).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes automations approved with Always allow prompting for approval again after an upgrade because runtime scratch directory variables changed the stored binding.
  [#206456](https://github.com/openclaw/openclaw/pull/206456).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Improves authentication error messages for scheduled Claude CLI jobs by telling you to run `claude /login` on the Gateway host as the OS user running the Gateway before retrying.
  [#206699](https://github.com/openclaw/openclaw/pull/206699).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Lets `openclaw doctor --fix` repair upgraded legacy system-event automations with an eligible stored account without converting them, while new main-session reminders follow the chat's current account automatically.
  Operators can also run the account-edit command shown in the refusal without converting the reminder into an agent turn.

  [#207275](https://github.com/openclaw/openclaw/pull/207275).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Saves the selected inference account when creating a main-session prompt or converting a main-session reminder into an isolated prompt so the scheduled job runs without refusal.
  [#207776](https://github.com/openclaw/openclaw/pull/207776).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes older automations created without recorded conversation metadata failing on every memory and Knowledge tool call due to a missing memory audience.
  [#208143](https://github.com/openclaw/openclaw/pull/208143).

  Thanks [@obviyus](https://github.com/obviyus).



##### Delivery, alerts, and run history


- Surfaces scheduled jobs blocked on a missing creator channel and guides operators through re-saving the job to restore channel authority.
  [#178677](https://github.com/openclaw/openclaw/pull/178677).

  Thanks [@amittell](https://github.com/amittell).
- Fixes failure alerts for owner-targeted automations going to the last active chat or failing on Telegram instead of reaching the owner.
  [#189953](https://github.com/openclaw/openclaw/pull/189953).

  Thanks [@Satoshi-Kusumoto](https://github.com/Satoshi-Kusumoto).
- Stops expected automation deferrals outside active hours or while busy from posting did-not-start failure notices into the owner conversation.
  [#194276](https://github.com/openclaw/openclaw/pull/194276).

  Thanks [@wr-web](https://github.com/wr-web).
- Fixes route-less automations reporting successful delivery when a channel-native-only result was not added to the creating WebChat conversation, marking it Not delivered instead.
  [#198871](https://github.com/openclaw/openclaw/pull/198871).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Reduces CPU and memory use when reading large automation run histories.
  [#201929](https://github.com/openclaw/openclaw/pull/201929).

  Thanks [@steipete](https://github.com/steipete).
- Stops automations from posting a bare `Tool Call failed` warning when they record the same result twice, and names the actual tool in Tool Search failure notices.
  [#202142](https://github.com/openclaw/openclaw/pull/202142).

  Thanks [@jalehman](https://github.com/jalehman).
- Logs the channel, account, and exact reason when an owner's chat turn lacks verified management authority for other automations instead of failing silently with `cron job not found`.
  [#202363](https://github.com/openclaw/openclaw/pull/202363).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes dismissed automation failures reappearing in the Inbox across browsers, devices, full local storage, concurrent tabs, or after pausing and re-enabling the automation by storing dismissals with your Gateway account.
  [#202689](https://github.com/openclaw/openclaw/pull/202689).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Records a failed, not-delivered outcome in cron history and posts a failure notice in the target session when a cron follow-up is withheld after its delivery owner retires.
  [#202997](https://github.com/openclaw/openclaw/pull/202997).

  Thanks [@steipete](https://github.com/steipete).
- Extends withheld cron follow-up reporting so revoked continuations without full automation metadata also record a failed history outcome and session failure notice.
  [#203029](https://github.com/openclaw/openclaw/pull/203029).

  Thanks [@steipete](https://github.com/steipete).
- Fixes failure notices for chat-created automations without an external channel trying to send through an unrelated channel instead of delivering back into the originating chat.
  [#203056](https://github.com/openclaw/openclaw/pull/203056).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps automation run outcomes, timestamps, and history filters readable and properly aligned on phones.
  [#203278](https://github.com/openclaw/openclaw/pull/203278).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps isolated automations silent when a model closes its reasoning block with `</think>` before returning `NO_REPLY` instead of announcing the reasoning text.
  [#203432](https://github.com/openclaw/openclaw/pull/203432).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves the missing-inference-account refusal reason and repair instructions in automation results and direct failure alerts instead of reporting an unknown cause.
  [#205873](https://github.com/openclaw/openclaw/pull/205873).

  Thanks [@obviyus](https://github.com/obviyus) and [@Marvinthebored](https://github.com/Marvinthebored).
- Keeps scheduled jobs that require a report every run from silently suppressing output on unchanged days while leaving conditional alerts quiet unless triggered.
  [#207044](https://github.com/openclaw/openclaw/pull/207044).

  Thanks [@DonnieFi](https://github.com/DonnieFi).
- Delivers cron auto-disabled and failure notices directly to the owner conversation even when that conversation's model cannot run.
  [#207186](https://github.com/openclaw/openclaw/pull/207186).

  Thanks [@obviyus](https://github.com/obviyus).
- Posts cron job notices directly to the owner conversation and its channel without waiting on a model turn while keeping the follow-up repair turn input hidden from chat.
  [#207226](https://github.com/openclaw/openclaw/pull/207226).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes deleted automations sending one more model request for an in-flight repair notice when the automation is removed while reading run history.
  [#208036](https://github.com/openclaw/openclaw/pull/208036).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes one-time condition watchers disabling themselves after their command succeeds even when required webhook delivery fails, now keeping the watcher armed with its prior state.
  [#208193](https://github.com/openclaw/openclaw/pull/208193).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Informs agents running in scheduled jobs with delivery set to `none` that their final reply is not sent to anyone and to use the message tool when available to reach a person.
  [#208246](https://github.com/openclaw/openclaw/pull/208246).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes conversation-owned automations failing to send a plain failure alert when provider quota exhaustion also causes the owner repair turn to fail.
  [#208344](https://github.com/openclaw/openclaw/pull/208344).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows when a waiting one-shot automation will next retry and why in `openclaw automations list` and `openclaw automations show` instead of displaying it as overdue and idle.
  The configured schedule time remains visible alongside the next retry attempt.

  [#209117](https://github.com/openclaw/openclaw/pull/209117).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Adds a clear error explanation and retry option in the Web UI when automation run history fails to load.
  [`c9e351e52a`](https://github.com/openclaw/openclaw/commit/c9e351e52a64eb21c6a3b46808d7c549288c63dc).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski) and [@RomneyDa](https://github.com/RomneyDa).



##### Goals, background runs, and subagents


- Prevents active chat goals from stalling after a late native child result or handled worker error interrupts the next goal turn.
  Pause, Stop, and queued human messages still take priority over goal continuation.

  [#193024](https://github.com/openclaw/openclaw/pull/193024).

  Thanks [@GoatInAHat](https://github.com/GoatInAHat).
- Fixes editing Gateway configuration cancelling already-running subagent and background completion turns, applying config edits to the next turn instead.
  Explicit Stop, cancellation, revoked authority, agent deletion, and session permission or tool-override changes still stop running turns immediately.

  [#200516](https://github.com/openclaw/openclaw/pull/200516).

  Thanks [@obviyus](https://github.com/obviyus) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes starting or resuming Goals in conversations running on built-in OpenClaw cloud workers.
  [#201051](https://github.com/openclaw/openclaw/pull/201051).

  Thanks [@galiniliev](https://github.com/galiniliev).
- Sends background automation and subagent results to the model as clearly labelled input rather than its own prior replies, preventing models from continuing the pattern with invented reports.
  Existing sessions that already contain background results take one prompt-cache miss on the first request after upgrading; chat display and stored history do not change.

  [#203649](https://github.com/openclaw/openclaw/pull/203649).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes scheduled automations completing in a conversation with an active Goal from triggering a failed extra Goal turn with expired automation permissions.
  [#203702](https://github.com/openclaw/openclaw/pull/203702).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Preserves in-flight subagent completion results and their ownership across Gateway restarts instead of routing them through human-chat recovery or cancelling them.
  [#203839](https://github.com/openclaw/openclaw/pull/203839).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Shows undelivered or expired subagent notices as child results instead of red failed-reply badges under unrelated later turns.
  [#204089](https://github.com/openclaw/openclaw/pull/204089).

  Thanks [@obviyus](https://github.com/obviyus).
- Ensures finished background commands reach the agent before an active Goal advances and preserves pending command results across Gateway restarts.
  [#204265](https://github.com/openclaw/openclaw/pull/204265).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes active Goals stalling after a background command's completion turn until you send another message.
  [#204327](https://github.com/openclaw/openclaw/pull/204327).

  Thanks [@obviyus](https://github.com/obviyus).
- Completes durable background `exec` commands as soon as the root command exits rather than waiting indefinitely for detached helper processes to finish.
  Applies to both macOS launchd wrappers and Linux systemd units, while Stop and timeout still terminate the full process group.

  [#205097](https://github.com/openclaw/openclaw/pull/205097).

  Thanks [@obviyus](https://github.com/obviyus).
- Reports durable command output and exit status promptly even while other chats are running short background commands.
  [#207707](https://github.com/openclaw/openclaw/pull/207707).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes a parent goal losing its automatic continuation turn when a paused worker resumes under a new run ID after waiting on a background command.
  [#208197](https://github.com/openclaw/openclaw/pull/208197).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes Codex HTTP 403 credential-placeholder proxy refusals telling you to sign in again or resume a paused goal, instead telling you to verify completed actions and start a new chat without the placeholder text.
  Interrupted goals still keep their resume hint, and previously saved goal notes are not rewritten.

  [#209364](https://github.com/openclaw/openclaw/pull/209364).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).



##### Scheduled run reliability and recovery


- Fixes silent isolated cron jobs failing or posting raw child JSON results after collecting all spawned collector subagents and ending with `NO_REPLY`.
  [#164949](https://github.com/openclaw/openclaw/pull/164949).

  Thanks [@jayzhou2309](https://github.com/jayzhou2309).
- Fixes scheduled runs being marked as failed after an earlier read or fetch error even when the model recovered and finished its work.
  Prevents false error streaks, unnecessary repair alerts, and auto-disabled one-shot jobs.

  [#180922](https://github.com/openclaw/openclaw/pull/180922).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds dynamic automation concurrency beyond the default eight simultaneous runs, scaling up by one job per queue drain up to 16 when at least 1 GiB of memory is free.
  [#197394](https://github.com/openclaw/openclaw/pull/197394).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Adds provider-aware backoff for scaled automation runs so rate limits or overload pause extra jobs for the affected provider without slowing other providers or script jobs.
  [#197395](https://github.com/openclaw/openclaw/pull/197395).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes opening another chat while an automation is checking for updates interrupting the check and turning the automation off.
  Automations that were already switched off by this issue need to be re-enabled manually.

  [#200314](https://github.com/openclaw/openclaw/pull/200314).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Keeps carried-over scheduled jobs running after upgrades instead of reporting that their account was replaced, and lets `openclaw doctor --fix` repair jobs broken by an earlier upgrade when the saved credential still matches.
  [#200653](https://github.com/openclaw/openclaw/pull/200653).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@VACInc](https://github.com/VACInc).
- Fixes scheduled runs, heartbeats, and hooks stopping with an incomplete-reply error after a single malformed tool call instead of getting the same one-step continuation as interactive chats.
  [#201117](https://github.com/openclaw/openclaw/pull/201117).

  Thanks [@ericcurtin](https://github.com/ericcurtin).
- Fixes scheduled reports refusing to post to their configured Discord thread when session history repeats the thread ID.
  If a retry genuinely needs a fresh owner message, the cron tool now tells the agent that a configured channel owner can reply in chat.

  [#201356](https://github.com/openclaw/openclaw/pull/201356).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes running scheduled jobs aborting with a timeout error when the owner's role, profile, device, or access policy changes mid-run.
  Scheduled runs now keep their admitted authority until they finish, while explicit cancellation and job removal still stop them.

  [#201377](https://github.com/openclaw/openclaw/pull/201377).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes renaming or deleting a session group or editing session sharing causing running automations and background turns in unrelated sessions to fail.
  [#201434](https://github.com/openclaw/openclaw/pull/201434).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes scheduled runs being recorded as failed and triggering failure alerts when the model calls a missing tool name first but recovers with valid tool calls and finishes cleanly.
  [#201638](https://github.com/openclaw/openclaw/pull/201638).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps interrupted scheduled automations owned by the cron scheduler across Gateway restarts instead of sending false operator recovery failure notices in chat.
  [#201757](https://github.com/openclaw/openclaw/pull/201757).

  Thanks [@steipete](https://github.com/steipete).
- Keeps recurring automations enabled across script errors, waits for trigger exec commands instead of backgrounding them, evaluates triggers during manual runs, and sends owned-job failure notices back to the owner conversation.
  [#203106](https://github.com/openclaw/openclaw/pull/203106).

  Thanks [@obviyus](https://github.com/obviyus).
- Recovers Linux stream automations through normal backoff after their command anchor crashes by reaping detached descendant processes safely before restarting.
  [#203149](https://github.com/openclaw/openclaw/pull/203149).

  Thanks [@DonnieFi](https://github.com/DonnieFi).
- Allows scheduled jobs to recover from another native-worker failure even while previously accepted jobs are still running.
  [#203253](https://github.com/openclaw/openclaw/pull/203253).

  Thanks [@vincentkoc](https://github.com/vincentkoc) and [@RomneyDa](https://github.com/RomneyDa).
- Rejects unsupported cross-conversation workspace targets when saving or enabling an automation instead of letting every scheduled run fail later.
  [#203408](https://github.com/openclaw/openclaw/pull/203408).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Stops scheduled cron and hook runs from starting when access admission fails instead of running with partial fallback scope, and tells you to recreate the automation from a chat that still has access.
  The recorded run failure includes the admission cause.

  [#205297](https://github.com/openclaw/openclaw/pull/205297).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows recorded blockers in automation run history and sidebar notices instead of labeling blocked runs as completed, and flags unsupported reasoning levels in the automation editor.
  Newly incompatible model and reasoning combinations are prevented from saving when the catalog supplies authoritative choices, while existing saved pairs stay editable.

  [#205763](https://github.com/openclaw/openclaw/pull/205763).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes scheduled tasks reporting success when a local model prints a tool call as plain text instead of actually executing it.
  [#206441](https://github.com/openclaw/openclaw/pull/206441).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes scheduled tasks on CLI backends failing with a missing recorded creator channel error when their named account still exists.
  [#207080](https://github.com/openclaw/openclaw/pull/207080).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Recurring scheduled automations now wait until the provider's stated rate-limit reset before running again instead of retrying every slot or hour, so you receive one failure alert per limit window instead of repeated alerts.
  One-shot jobs are unchanged, and jobs stay enabled rather than pausing automatically.

  [#207091](https://github.com/openclaw/openclaw/pull/207091).

  Thanks [@obviyus](https://github.com/obviyus).
- Lets recurring automations start a fresh session when background work from an earlier run still holds the previous session instead of failing with a store-scope error.
  [#207148](https://github.com/openclaw/openclaw/pull/207148).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes recurring automations running immediately after a Gateway restart across a missed slot instead of honoring the longer cooldown scheduled after a provider rate limit.
  [#208072](https://github.com/openclaw/openclaw/pull/208072).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes command automations whose condition finishes after active hours end still launching their payload instead of skipping it outside the active window.
  [#208269](https://github.com/openclaw/openclaw/pull/208269).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `automations run --wait` timing out when a manual one-shot run is skipped outside active hours, now returning the skipped status and reason immediately and recording the run ID.
  [#208453](https://github.com/openclaw/openclaw/pull/208453).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes pending one-shot automations due before their active hours missing narrow active windows when retries scheduled the next attempt after the window closed.
  [#208552](https://github.com/openclaw/openclaw/pull/208552).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes manually stopping, resetting, or deleting a running isolated cron job recording it as a Gateway restart, immediately retrying it, or counting it toward auto-disable.
  [#208572](https://github.com/openclaw/openclaw/pull/208572).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes clicking Run now while another chat is busy causing an idle-only reminder's 30-second manual retry backoff to delay its upcoming scheduled run.
  Skipped immediate runs still appear in run history without shifting the scheduled occurrence.

  [#209061](https://github.com/openclaw/openclaw/pull/209061).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Makes rate-limited one-shot automations wait until at least the provider's reported reset time before retrying, surviving Gateway restarts, though already-disabled jobs must still be re-enabled manually.
  Failure notifications remain eligible during extended waits instead of being held until the reset window passes.

  [#209107](https://github.com/openclaw/openclaw/pull/209107).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes pausing and resuming a rate-limited one-shot automation losing its scheduled retry or pointing back at an attempt that already ran, though retries already lost on older builds are not reconstructed.
  An early manual Run now leaves the pending retry intact, while a late manual success consumes the occurrence.

  [#209215](https://github.com/openclaw/openclaw/pull/209215).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes a Gateway stop during a manual Run now disabling a one-shot automation and discarding its separate scheduled retry, though jobs disabled by older builds remain disabled until re-enabled.
  The interrupted manual run is still recorded as failed while the scheduled retry stays enabled.

  [#209234](https://github.com/openclaw/openclaw/pull/209234).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes pausing and resuming a named-conversation one-shot automation dropping its scheduled follow-up check, though deadlines already lost on older builds are not restored.
  Resuming the same schedule restores the original follow-up deadline and still respects `deleteAfterRun` once the follow-up finishes.

  [#209426](https://github.com/openclaw/openclaw/pull/209426).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes an interrupted scheduled run in an ordinary chat being reclaimed as a human operator turn after a Gateway restart instead of staying with cron.
  Concurrent operator turns and runs that accepted a human reply still resume normally.

  [#209477](https://github.com/openclaw/openclaw/pull/209477).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes scheduled runs waiting on a new backend after a spawned child completes, letting the existing cron handoff settle results cleanly without replaying the parent turn.
  [`b060239e79`](https://github.com/openclaw/openclaw/commit/b060239e7970a59af6d9c2ae5b5a252181bb3aa0).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes scheduled automations failing after their recorded model account is deleted when configured API keys are still available.
  You can also update a job with a fresh model and profile selection or inspect accounts with `openclaw gateway call models.authStatus`.

  [`c2e2758b04`](https://github.com/openclaw/openclaw/commit/c2e2758b0482a2a1180513c7ca08eccb10ea5b0b).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Webhooks, hooks, and event triggers


- Stops webhook automations from posting a finished event containing skip text when a run is skipped before it starts.
  [#200032](https://github.com/openclaw/openclaw/pull/200032).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Raises the default custom hook request body limit from 256 KiB to 1 MiB and logs the path and limit when an authenticated hook body is rejected.
  [#200514](https://github.com/openclaw/openclaw/pull/200514).

  Thanks [@garrytan](https://github.com/garrytan) and [@obviyus](https://github.com/obviyus).
- Fixes the first authenticated `/hooks/agent` request for a fresh agent returning HTTP 500 when an earlier read had observed an empty session database.
  [#201103](https://github.com/openclaw/openclaw/pull/201103).

  Thanks [@VACInc](https://github.com/VACInc).
- Stops automations with Skip empty scratch enabled from recording failed runs and posting `did not start` notices when the checklist is intentionally empty.
  [#202390](https://github.com/openclaw/openclaw/pull/202390).

  Thanks [@obviyus](https://github.com/obviyus).
- Makes the default Proactive check opt-in on fresh installs so new setups do not spend model allowance in the background until you enable it.
  Existing installations keep their current setting. To enable it on a new install, run `openclaw automations list --all` and `openclaw automations enable <job-id>`.

  [#202671](https://github.com/openclaw/openclaw/pull/202671).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Fixes automation condition scripts failing to parse command output when a command leaves a background child process running by keeping `aggregated` output clean and moving OpenClaw process notices to `warningText`.
  Direct agent `exec` tool results and `/bash` replies still show the notice above the command output.

  [#202852](https://github.com/openclaw/openclaw/pull/202852).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Sends the configured finished error webhook when a Gateway restart interrupts a running script automation.
  Delivery is attempted within a five-second graceful shutdown window without rerunning the script; operator cancellations remain silent.

  [#204201](https://github.com/openclaw/openclaw/pull/204201).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes webhook mapping templates rendering empty values when referencing mixed-case request header names such as `{{headers.X-GitHub-Event}}`.
  [#205241](https://github.com/openclaw/openclaw/pull/205241).

  Thanks [@erywim](https://github.com/erywim).
- Fixes persistent `/hooks/agent` runs with `deliver: false` recording the final reply twice in the conversation transcript.
  [#206294](https://github.com/openclaw/openclaw/pull/206294).

  Thanks [@Leon-SK668](https://github.com/Leon-SK668).
- Fixes MCP Events automations rejecting valid deliveries with HTTP 400 when servers follow the accepted SEP-3415 spec and send a distinct `webhook-id` per delivery.
  [#206614](https://github.com/openclaw/openclaw/pull/206614).

  Thanks [@leggetter](https://github.com/leggetter).
- Fixes scheduled cron triggers failing with `ReferenceError` when calling an MCP server added to a running Gateway via `openclaw config set` without restarting.
  [#206730](https://github.com/openclaw/openclaw/pull/206730).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes recurring script automations saving their checkpoint even when required webhook delivery fails, keeping previous state intact so the next run can produce the undelivered report again.
  [#208403](https://github.com/openclaw/openclaw/pull/208403).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).




#### Browser and Computer Use

Improvements to the embedded Browser panel, managed browser startup and snapshots, and remote desktop or portal connections.



##### Browser panel and navigation


- Keeps remote and `attachOnly` browser tabs usable over slow tunnels or proxies when a short CDP health probe times out while the open Playwright session is still healthy.
  [#160516](https://github.com/openclaw/openclaw/pull/160516).

  Thanks [@Mathieu2301](https://github.com/Mathieu2301).
- Keeps your system dark or light color scheme intact when OpenClaw attaches to Chrome or Dia tabs through the browser extension relay.
  [#193911](https://github.com/openclaw/openclaw/pull/193911).

  Thanks [@jorge-monalee](https://github.com/jorge-monalee).
- Stops browser page text reads from returning text from a new page when a tab navigates or reloads while the read is waiting.
  [#196659](https://github.com/openclaw/openclaw/pull/196659).

  Thanks [@martins-oss](https://github.com/martins-oss).
- Adds read-only paired-node browser candidates to profile discovery so agents can check existing authorized routes before asking you to log in or grant host permissions.
  Profile discovery reports unavailable or disabled node discovery separately from an empty list and never silently replays actions on another route.

  [#200327](https://github.com/openclaw/openclaw/pull/200327).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes starting a managed browser stalling the Gateway main thread on busy filesystems by moving profile creation, renames, and syncs off the main thread.
  [#200503](https://github.com/openclaw/openclaw/pull/200503).

  Thanks [@steipete](https://github.com/steipete).
- Gives the sidebar browser address row more breathing room below the tab strip and removes the redundant URL hover tooltip.
  [#200843](https://github.com/openclaw/openclaw/pull/200843).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Stops `openclaw doctor --fix --non-interactive` from enabling and allowlisting the browser plugin when `browser.extensionRelay.allowLegacyAuth` is set to false without enabling browser control.
  If you relied on that setting alone to turn on browser control, also set `browser.enabled` to true.

  [#203137](https://github.com/openclaw/openclaw/pull/203137).

  Thanks [@DonnieFi](https://github.com/DonnieFi).
- Lets Escape cancel an in-progress address bar edit on phones and portrait tablets without closing the Browser sheet.
  [#203742](https://github.com/openclaw/openclaw/pull/203742).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Adds horizontal spacing around the standalone Browser unavailable notice on phones so the full keyboard focus outline stays visible around Back.
  [#203792](https://github.com/openclaw/openclaw/pull/203792).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps Show details beside the Browser error banner message when space allows and adds clearance for the focus outline when it wraps.
  [#203940](https://github.com/openclaw/openclaw/pull/203940).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes browser tool downloads failing as canceled when a WSL2 Gateway attaches to Windows Chrome over loopback CDP.
  OpenClaw now translates the download directory with `wslpath -w` for Windows Chrome while keeping the WSL path for Playwright.

  [#204396](https://github.com/openclaw/openclaw/pull/204396).

  Thanks [@labishbardiya](https://github.com/labishbardiya).
- Fixes `efficient` browser snapshots and `navigate` results missing interactive controls on deeply nested pages by not counting unnamed wrapper elements toward the depth limit.
  [#204912](https://github.com/openclaw/openclaw/pull/204912).

  Thanks [@stealthybear](https://github.com/stealthybear).
- Fixes the Gateway hanging on shutdown until killed when a crashed browser tab leaves a profile operation stuck.
  [#206905](https://github.com/openclaw/openclaw/pull/206905).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes new headed managed browser profiles on macOS hanging on a login keychain prompt when the screen is locked or unattended by using the mock keychain automatically.
  Existing headed profiles keep using the login keychain so saved cookies remain readable.

  [#208814](https://github.com/openclaw/openclaw/pull/208814).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the Codex harness cutting off `browser` calls with an explicit `timeoutMs` before the browser can return its own kept tab or timeout error.
  The dynamic-tool watchdog now adds 30 seconds of headroom above `timeoutMs` while keeping the 90-second default and 600-second cap.

  [#209204](https://github.com/openclaw/openclaw/pull/209204).

  Thanks [@brandon-julio-t](https://github.com/brandon-julio-t).
- Shows the retry delay from HTTP 429 responses when a browser service throttles an action, or advises waiting for a session to become free when no delay is provided.
  OpenClaw does not automatically repeat throttled browser actions.

  [`5fe253eebd`](https://github.com/openclaw/openclaw/commit/5fe253eebd46b2e6bab45344487a60e3d64a2ba7).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes browser extension relay cleanup racing with shared physical session teardown while preserving real detach failures.
  [`8ddf785525`](https://github.com/openclaw/openclaw/commit/8ddf78552509860073cd1173fa26668f20d7f52b).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes the Browser panel showing stale previews and outdated page addresses.
  [`bacc898599`](https://github.com/openclaw/openclaw/commit/bacc898599ad88455f4bf428c4b7f1eab81212ad).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Remote desktop and portal connections


- Fixes Host Desktop readiness probes closing password-protected VNC connections before authentication finishes, which caused TigerVNC to blacklist loopback connections.
  [#193487](https://github.com/openclaw/openclaw/pull/193487).

  Thanks [@SebTardif](https://github.com/SebTardif).
- Fixes Control UI Desktop and Portal streams disconnecting on paired Macs during large screen updates by splitting stream reads into 64 KiB chunks.
  [#202313](https://github.com/openclaw/openclaw/pull/202313).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes canceling a backpressured RFB desktop connection replacing the original cancellation error with a generic closed-socket error.
  [#202846](https://github.com/openclaw/openclaw/pull/202846).

  Thanks [@steipete](https://github.com/steipete).
- Adds a way to dismiss native Chrome passkey prompts directly from the remote Browser panel using the Stop control, clicking the page, or pressing Escape without reloading and losing form input.
  [#208407](https://github.com/openclaw/openclaw/pull/208407).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Screenshots and media capture


- Fixes live meeting audio capture shutting down shortly after the join request responds when using managed browser audio capture.
  [#191059](https://github.com/openclaw/openclaw/pull/191059).

  Thanks [@valkyriweb](https://github.com/valkyriweb).
- Fixes screenshots of background tabs in managed headless browsers timing out and leaving the tab stuck for later captures.
  Headed browsers keep their current active tab without stealing focus.

  [#201626](https://github.com/openclaw/openclaw/pull/201626).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes background tab screenshots timing out and wedging the capture queue in headed Chrome while keeping tool tabs in the background and your active tab focused.
  [#202878](https://github.com/openclaw/openclaw/pull/202878).

  Thanks [@obviyus](https://github.com/obviyus).




#### Plugins and Integrations

Updates to the Codex harness, Workboard, Google Meet, GitHub, Session Share, MCP servers, and the plugin lifecycle and SDK.



##### Codex harness and ACP integrations


- Fixes Codex settled-turn recovery rejecting sessions that contain a caption-less media-only user message.
  [#185186](https://github.com/openclaw/openclaw/pull/185186).

  Thanks [@kaguranananana](https://github.com/kaguranananana).
- Fixes a finished Codex native subagent's result being dropped when a sibling subagent is still running under a yielded parent.
  [#190999](https://github.com/openclaw/openclaw/pull/190999).

  Thanks [@gouyu-hou](https://github.com/gouyu-hou).
- Fixes Codex API-key quota errors being misreported as subscription exhaustion, preserving Codex's quota explanation and reset-time guidance.
  [#192165](https://github.com/openclaw/openclaw/pull/192165).

  Thanks [@TheRealUnknownSoldier](https://github.com/TheRealUnknownSoldier) and [@VACInc](https://github.com/VACInc).
- Fixes Codex turns failing when a bundled plugin MCP server shares a name with an enabled user-configured MCP server.
  [#194831](https://github.com/openclaw/openclaw/pull/194831).

  Thanks [@lonexreb](https://github.com/lonexreb).
- Fixes Codex session handoffs stalling for the full startup budget on a retired writer process and closing healthy shared clients.
  Handoffs now report a clear timeout after ten seconds so you can retry shortly or continue in a new chat.

  [#196172](https://github.com/openclaw/openclaw/pull/196172).

  Thanks [@montrellcruse](https://github.com/montrellcruse).
- Fixes remote Codex app-server hook callbacks failing inside proxy-only sandboxes by honoring `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` and `NO_PROXY` in the hook process environment.
  [#201112](https://github.com/openclaw/openclaw/pull/201112).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Fixes `openclaw acp` prompts with `_meta: { deliver: true }` hanging without streaming text or finishing when the session routes replies to an external channel.
  [#202048](https://github.com/openclaw/openclaw/pull/202048).

  Thanks [@ElanHasson](https://github.com/ElanHasson).
- Adds `--base <branch>`, `--commit <sha>`, and free-text instruction targets to `/codex review` alongside uncommitted-change reviews.
  Codex resolves branches and commits in the attached thread's checkout.

  [#202114](https://github.com/openclaw/openclaw/pull/202114).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes ACP clients receiving truncated replies when a prompt is queued behind other work on the same session.
  [#202658](https://github.com/openclaw/openclaw/pull/202658).

  Thanks [@obviyus](https://github.com/obviyus).
- Restores the `AgentHarnessRuntimeUpdateRequiredError` plugin SDK export so already-installed `@openclaw/codex` plugins keep starting turns after a host upgrade.
  [#206235](https://github.com/openclaw/openclaw/pull/206235).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Delivers a pending Stop from an editor ACP bridge after the bridge reconnects so the original Gateway turn stops instead of continuing in the background, provided the bridge process stays open.
  Closing the bridge process still drops an undelivered Stop because commands are not persisted across restarts.

  [#208662](https://github.com/openclaw/openclaw/pull/208662).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes editor ACP prompts that also deliver to a channel hanging after a mid-turn reconnect instead of recovering the saved reply or returning a clear failure after the five-second recheck.
  The editor recovers the original reply once without resending the prompt to the channel.

  [#208693](https://github.com/openclaw/openclaw/pull/208693).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Warns when Bubblewrap blocks Codex shell commands or file edits on Ubuntu 24.04 and teaches interactive `openclaw doctor` to diagnose affected sessions and offer a default-No AppArmor repair.
  Unattended Doctor runs never modify host policy automatically, and declining the prompt prints the manual steps instead.

  [#209017](https://github.com/openclaw/openclaw/pull/209017).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Codex worker startup hanging when pending resources have not settled yet.
  [`6b97e7ff34`](https://github.com/openclaw/openclaw/commit/6b97e7ff34665f786f0b5caa291279f8008599d9).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes resumed Codex sessions failing to display older legacy agent messages.
  [`9ab70f2aea`](https://github.com/openclaw/openclaw/commit/9ab70f2aeadda068eb3d8be973fc1a2c37a37f27).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Updates the bundled Codex app-server to 0.172.0 and keeps external GCP accounts out of ChatGPT connector migration.
  [`e7ef3b8032`](https://github.com/openclaw/openclaw/commit/e7ef3b803256c9f18f60da474c373014aebd3d82).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### GitHub and Session Share


- Lets credited PR authors, coauthors, and committers with a linked GitHub account import and continue work on a publisher-authored PR from a different conversation.
  [#200236](https://github.com/openclaw/openclaw/pull/200236).

  Thanks [@VACInc](https://github.com/VACInc).
- Reduces temporary disk writes when refreshing a GitHub publication workspace base.
  [#200748](https://github.com/openclaw/openclaw/pull/200748).

  Thanks [@steipete](https://github.com/steipete).
- Shortens sandbox pauses when retrying a GitHub PR workspace refresh by verifying partially staged files while the guest continues running.
  [#200902](https://github.com/openclaw/openclaw/pull/200902).

  Thanks [@steipete](https://github.com/steipete).
- Reduces main-thread CPU and memory allocation when preparing existing GitHub pull request workspaces.
  [#200965](https://github.com/openclaw/openclaw/pull/200965).

  Thanks [@steipete](https://github.com/steipete).
- Adds opt-in Session Share publication grants so source operators can share selected session groups with specifically approved reader devices over a Gateway connection.
  Gateway publication is off by default and requires granting exact device IDs along with session groups and a canonical person.

  [#201074](https://github.com/openclaw/openclaw/pull/201074).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Adds outbound WSS Session Share catalog connections so receivers that cannot accept inbound source-node connections can read published Gateway sessions alongside paired nodes.
  Requires preprovisioning a dedicated non-primary identity and a singleton publication-read token.

  [#201075](https://github.com/openclaw/openclaw/pull/201075).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes managed GitHub `exec` failing on packaged Windows installs because the credential reader started without the Gateway's native dependency redirect.
  [#201712](https://github.com/openclaw/openclaw/pull/201712).

  Thanks [@bkudiess](https://github.com/bkudiess) and [@Copilot](https://github.com/Copilot).
- Lets agents and subagents with write scope publish committed work from managed worktrees they created instead of failing with `missing scope: operator.admin`.
  [#201883](https://github.com/openclaw/openclaw/pull/201883).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Updates `gateway.sessionControl.publicationReadEnabled` so toggling it off blocks new connections and read requests without revoking already-admitted reads or forcing a reconnect when re-enabled.
  [#202636](https://github.com/openclaw/openclaw/pull/202636).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Adds an opt-in restricted signed-device writer transport (`gateway.sessionControl.publicationWriteEnabled`, off by default) to support Session Share steering without granting broad chat or admin access.
  [#202654](https://github.com/openclaw/openclaw/pull/202654).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes follow-up `github_publish` runs from a pull request's own publication checkout opening a duplicate pull request instead of updating the existing one.
  [#202982](https://github.com/openclaw/openclaw/pull/202982).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Recovers a GitHub publication interrupted by a Gateway restart on the next eligible `github_publish` call in the same session instead of leaving the session stuck on unconfirmed publication errors.
  [#202994](https://github.com/openclaw/openclaw/pull/202994).

  Thanks [@steipete](https://github.com/steipete).
- Reduces retained memory in the GitHub reader plugin by releasing raw API response bodies once documents finish rendering when no further overview section reuse is possible.
  [#203158](https://github.com/openclaw/openclaw/pull/203158).

  Thanks [@steipete](https://github.com/steipete).
- Allows guests with write access to ask an agent to file a GitHub issue in their conversation's registered public repository without needing a worktree or sandbox GitHub credentials.
  [#203369](https://github.com/openclaw/openclaw/pull/203369).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Uses the connected GitHub CLI account shown in Settings for GitHub link previews, the side reader, and `github_read` or `github_search` instead of falling back to rate-limited anonymous requests.
  [#203952](https://github.com/openclaw/openclaw/pull/203952).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Keeps the last refresh error visible in Session Share while a retry is in flight instead of showing an empty loading state.
  [#204021](https://github.com/openclaw/openclaw/pull/204021).

  Thanks [@obviyus](https://github.com/obviyus).
- Marks native local sessions separately from imported and federated conversations in session catalogs so integrations like Beam know which sessions are eligible for automatic export.
  Existing catalog clients can continue selecting any session explicitly.

  [#204558](https://github.com/openclaw/openclaw/pull/204558).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes session subscribers missing GitHub publication notices until reloading chat history, now streaming each notice live as a `session.message` event.
  [#208274](https://github.com/openclaw/openclaw/pull/208274).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes GitHub publication failing before submission when system Git attributes are disabled, while still rejecting repository and global clean filters.
  [#208586](https://github.com/openclaw/openclaw/pull/208586).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes failed Git publication pushes showing generic permission or branch-rule advice when a remote hook rejected the push, instead giving clear guidance for missing release notes, protected branches, or unknown hook rejections.
  Raw hook output is still omitted from shared receipts and chat notices to avoid leaking untrusted text.

  [#209052](https://github.com/openclaw/openclaw/pull/209052).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Google Meet and Knowledge ingestion


- Fixes `openclaw googlemeet calendar-events --today` including next-day meetings when daylight saving time skips midnight.
  [#205220](https://github.com/openclaw/openclaw/pull/205220).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Meeting Bot dropping or distorting audio samples across chunk boundaries during transcription and realtime voice sessions.
  [#205286](https://github.com/openclaw/openclaw/pull/205286).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Google Meet ranking all-day calendar events in UTC instead of the calendar's own time zone when choosing the active room.
  [#205339](https://github.com/openclaw/openclaw/pull/205339).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes empty or unintelligible voice captures staying stuck waiting for a transcript or publishing unsupported meeting summaries and action items.
  [#205816](https://github.com/openclaw/openclaw/pull/205816).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes meeting notes and exports merging distinct Discord speakers who share a display name or splitting one speaker who changes nicknames mid-meeting.
  [#205860](https://github.com/openclaw/openclaw/pull/205860).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Google Meet silently ignoring mistyped join modes or transports and creating a room before reporting the invalid flag.
  [#205955](https://github.com/openclaw/openclaw/pull/205955).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes meeting sessions across Google Meet, Teams, Zoom, and Slack Huddles losing the requesting chat when audio starts after waiting-room admission or another room's join fails.
  [#205958](https://github.com/openclaw/openclaw/pull/205958).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes meeting status continuing to report active microphone routing or attaching to a replacement tab at the same URL after leaving a browser call.
  [#205971](https://github.com/openclaw/openclaw/pull/205971).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Waits for the current transcript policy during first use in Google Meet, Teams, Zoom, and Slack Huddles plugins and allows later calls to retry after an initial policy failure.
  Once a meeting is running, you can still check its status or leave even if a transcript drain is slow or fails.

  [#206001](https://github.com/openclaw/openclaw/pull/206001).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Knowledge scribes failing to read Slack on a schedule when configured from a remote Control UI.
  Scribe automations now write under administrator authority and upgrade turn-created automations safely only when an administrator chooses to.

  [`0ce4a9fa2c`](https://github.com/openclaw/openclaw/commit/0ce4a9fa2c24fbe93546bdd432af2ed6723448e4).
- Fixes Granola meeting imports stalling when a pending meeting has been deleted by recording it as gone and continuing.
  [`8781924782`](https://github.com/openclaw/openclaw/commit/8781924782f02cf2fd31480ed4fa541874a84ba5).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### MCP servers and tool catalogs


- Compiles MCP tool output validators on first call instead of at catalog load, reducing per-session memory use on large MCP servers.
  [#199346](https://github.com/openclaw/openclaw/pull/199346).

  Thanks [@lonexreb](https://github.com/lonexreb).
- Lets owners connect OAuth MCP servers directly from a direct chat or with `openclaw mcp login` and `openclaw mcp logout` while the Gateway stays running, returning a single-use sign-in link with no restart required.
  Shared sign-in links can only be started by the owner in a direct chat that has not handled untrusted content and are never posted in group chats.

  [#200538](https://github.com/openclaw/openclaw/pull/200538).

  Thanks [@obviyus](https://github.com/obviyus).
- Lets you run `openclaw mcp add`, `set`, `unset`, `configure`, and `tools` while the Gateway is running so saved MCP server changes apply without a restart, and clears stale OAuth credentials automatically when an OAuth server is replaced or removed.
  Commands that probe a non-OAuth server still require stopping the Gateway or passing `--no-probe`.

  [#200582](https://github.com/openclaw/openclaw/pull/200582).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds an optional `allowLocalMcpTool` Gateway policy callback so operators can keep approved MCP tools running directly on the worker while still routing sensitive tools through Gateway approval.
  [#201081](https://github.com/openclaw/openclaw/pull/201081).

  Thanks [@stevenlee-oai](https://github.com/stevenlee-oai).
- Keeps new chats, subagents, and Code Mode from stalling on previously discovered MCP servers by reusing the last known tool catalog while refreshing it in the background.
  [#202902](https://github.com/openclaw/openclaw/pull/202902).

  Thanks [@steipete](https://github.com/steipete).
- Restores Stop cancellation for MCP loopback tool calls started from CLI-backed turns such as Claude CLI.
  [#203551](https://github.com/openclaw/openclaw/pull/203551).

  Thanks [@obviyus](https://github.com/obviyus).
- Closes idle stdio MCP server processes when their session is archived or pruned from its last store.
  [#205117](https://github.com/openclaw/openclaw/pull/205117).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops bundled Codex runs from reporting MCP tools intentionally excluded through `tools.allow` or `tools.deny` as missing-tool blockers.
  [#205473](https://github.com/openclaw/openclaw/pull/205473).

  Thanks [@ai-zen-future](https://github.com/ai-zen-future).
- Improves offline `openclaw mcp login` failures when OAuth client registration is rejected by naming the server, HTTP status, and OAuth error code and advising you to check the provider's client registration settings.
  [#206910](https://github.com/openclaw/openclaw/pull/206910).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes OpenClaw rejecting plain MCP confirmation prompts that contain paragraph breaks before the user can allow or decline the tool call.
  [#208189](https://github.com/openclaw/openclaw/pull/208189).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Other plugins and cloud integrations


- Fixes `openclaw crabbox run` launching native commands from the home directory instead of the local project directory that owns the lease.
  [#195004](https://github.com/openclaw/openclaw/pull/195004).

  Thanks [@saariuslystoned](https://github.com/saariuslystoned).
- Lets plugins publish custom Prometheus metric families on the Gateway's existing authenticated scrape endpoint when opted in via `plugins.entries.<id>.allowMetrics` set to `true`.
  Plugin metrics stay off by default per plugin until explicitly enabled in configuration.

  [#198455](https://github.com/openclaw/openclaw/pull/198455).

  Thanks [@etzelm](https://github.com/etzelm) and [@VACInc](https://github.com/VACInc).
- Fixes Tavily `baseUrl` overrides pointing to private or internal hosts being blocked on `tavily_search` and `tavily_extract` calls.
  [#198550](https://github.com/openclaw/openclaw/pull/198550).

  Thanks [@n1hility](https://github.com/n1hility) and [@sallyom](https://github.com/sallyom).
- Adds an official GBrain plugin that connects OpenClaw to GBrain in one click from the Control UI or `openclaw plugins install`, automatically configuring MCP, minting bearer credentials, and including a Docker Compose overlay.
  Requires Bun 1.4.4 or newer on the host (Linux also needs `unzip`), or use the included Docker Compose overlay whose GBrain image bundles Bun.

  [#200625](https://github.com/openclaw/openclaw/pull/200625).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw path` failing to detect frontmatter, address items, or place edits on the right line in Markdown files with lone carriage-return line endings.
  [#200783](https://github.com/openclaw/openclaw/pull/200783).

  Thanks [@LinzeShi](https://github.com/LinzeShi).
- Logs specific policy skip reasons (`tool_policy`, `sandbox`, or `exec_host_node`) when an Advisor review is skipped instead of reporting a generic `fork_failed` error.
  [#200898](https://github.com/openclaw/openclaw/pull/200898).

  Thanks [@steipete](https://github.com/steipete).
- Installs the GBrain release binary automatically on Apple Silicon Macs and x86-64 Linux when Bun is not installed, making one-click plugin setup the only step.
  [#200987](https://github.com/openclaw/openclaw/pull/200987).

  Thanks [@obviyus](https://github.com/obviyus).
- Updates Azure Sandbox workers on updated node hosts to honor the Sandbox's own memory boundary instead of the Gateway host reserve, and adds native Azure worker size tiers from XS through 3XL in the machine picker.
  Node-host supervisors need to be updated to use the new memory boundary.

  [#201024](https://github.com/openclaw/openclaw/pull/201024).

  Thanks [@galiniliev](https://github.com/galiniliev).
- Prevents Prometheus queue, model-list, and cron-list metrics from dropping observations under label churn by bounding queue lanes and list labels.
  Update Prometheus queries that select `client_kind` on list metrics or `refresh` and `prepared_only` on model metrics, and expect custom queue prefixes to report as `unknown`.

  [#201703](https://github.com/openclaw/openclaw/pull/201703).

  Thanks [@steipete](https://github.com/steipete).
- Adds a per-node `boundedReplies: true` option for paired Linux nodes so large workspace reads use binary streams and directory listings paginate cleanly through size-limited WebSocket proxies.
  Off by default; requires matching Gateway and Linux node builds that support binary `file.fetch`.

  [#202419](https://github.com/openclaw/openclaw/pull/202419).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Updates the optional Tokenjuice plugin to 0.11.2 so long failed shell commands keep middle diagnostics and exit status in sync between compacted text and structured output.
  [#203100](https://github.com/openclaw/openclaw/pull/203100).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `feishu_drive` folder creation failing when no parent `folder_token` is supplied by resolving the authenticated Drive root folder.
  [#203234](https://github.com/openclaw/openclaw/pull/203234).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps Beam automatic mirrors bound to each eligible source's original public ID, agent, and home instead of mirroring federated or ambiguous sessions automatically.
  Imported, unclassified, and ambiguous sessions require explicit selection.

  [#204568](https://github.com/openclaw/openclaw/pull/204568).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Reserves Beam snapshot handoff release for the original verified publisher while still allowing shared Gateway credentials to publish staff snapshots with display attribution.
  Restricted Visitors can still read and continue their own publications while their grant remains active.

  [#204570](https://github.com/openclaw/openclaw/pull/204570).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Returns an unsupported-filter tool result when an agent passes date or country filters to SearXNG instead of silently running an unfiltered search.
  [#207711](https://github.com/openclaw/openclaw/pull/207711).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves SearXNG's `publishedDate` field as `published` in `web_search` results so agents can evaluate result recency.
  [#207712](https://github.com/openclaw/openclaw/pull/207712).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes the bundled GBrain plugin and its automatic setup, API-key, and local-port handling; use generic MCP connections to connect to an external GBrain service instead.
  This does not uninstall an external GBrain service or delete user data, and Knowledge remains available.

  [#207924](https://github.com/openclaw/openclaw/pull/207924).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes external host file edits being lost during OpenShell mirrored commands, preserving host saves in place and reporting a recovery file path when a sandbox modifies the same file differently.
  [#208233](https://github.com/openclaw/openclaw/pull/208233).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes OpenShell mirror copy-back discarding files saved on the host inside `.openclaw/sandbox-skills` or nested agent workspaces while a command finishes.
  Host-owned directories stay at their original paths throughout copy-back, and ambiguous path conflicts report both paths.

  [#208701](https://github.com/openclaw/openclaw/pull/208701).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes interrupted OpenShell mirror copy-back leaving temporary recovery directories in normal Git status or syncing them back into the sandbox on later commands.
  User files starting with `.openclaw-mirror-` still sync normally, and after a crash you should inspect the host recovery files before removing them.

  [#209123](https://github.com/openclaw/openclaw/pull/209123).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes OpenShell mirror mode silently deleting a host file when a sandbox command replaces it with a symlink.
  The host keeps its original file and copy-back reports the conflicting path instead of following the symlink.

  [#209397](https://github.com/openclaw/openclaw/pull/209397).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps original shell command output available when Tokenjuice fails during result compaction.
  [`1ae9e56cbd`](https://github.com/openclaw/openclaw/commit/1ae9e56cbde8d6357b3cd6146f1ee4c8e2faaa54).

  Thanks [@vincentkoc](https://github.com/vincentkoc) and [@RomneyDa](https://github.com/RomneyDa).
- Restores the OpenShell workspace activation check so disabling or denying the File Transfer plugin is consistently enforced before binding an agent workspace.
  [`69d1e6ff38`](https://github.com/openclaw/openclaw/commit/69d1e6ff38d76a605714df38b188995ac93e2e75).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Plugin SDK and hooks


- Adds the fail-closed `before_model_request` plugin hook so plugins can inspect, redact, or quarantine the exact final provider request payload before it leaves the Gateway.
  Runs on both embedded model transports and CLI-backed runtimes such as `claude-cli`. If a handler throws or times out, the request is blocked.

  [#193550](https://github.com/openclaw/openclaw/pull/193550).

  Thanks [@VACInc](https://github.com/VACInc).
- Adds read-only `ctx.turnTainted` to seven agent lifecycle hooks so memory and logging plugins can tell when a turn read network-sourced tool results.
  [#197964](https://github.com/openclaw/openclaw/pull/197964).

  Thanks [@etzelm](https://github.com/etzelm) and [@VACInc](https://github.com/VACInc).
- Adds live `composer.draft` and `composer.setDraft` access to Control UI composer plugin actions so plugins can read and update the active pane's draft without replacing the entire composer.
  [#200467](https://github.com/openclaw/openclaw/pull/200467).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds a `run-failure-feedback` plugin slot beside failed replies in the Control UI so reporting plugins can offer custom feedback actions while preserving the default Report a bug link as fallback.
  [#200496](https://github.com/openclaw/openclaw/pull/200496).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Allows plugin-forked turns (`runForkedTurn`) to run core `read`, `ls`, and owner-only `exec` tools when already permitted by the chat's tool policy without prompting for approval, and blocks manifests from claiming non-plugin core tool IDs.
  [#200636](https://github.com/openclaw/openclaw/pull/200636).

  Thanks [@obviyus](https://github.com/obviyus).
- Adds the verified paired device ID to plugin agent-hook and tool-requester contexts so hooks can identify which paired operator device sent a turn.
  [#200664](https://github.com/openclaw/openclaw/pull/200664).

  Thanks [@garrytan](https://github.com/garrytan) and [@obviyus](https://github.com/obviyus).
- Clarifies dated plugin SDK migration notices in the CLI and Control UI so past dates recommend checking for a plugin update instead of saying the API keeps working until a date that has already passed.
  [#200932](https://github.com/openclaw/openclaw/pull/200932).

  Thanks [@hehuang139](https://github.com/hehuang139).
- Adds compact toolbar buttons and host-rendered composer task cards for plugins so draft helpers can show live progress, offer Use or Dismiss draft proposals with Undo, and handle retries in place.
  Plugins can render an icon action beside the attachment menu and use `composer.startTask` or `composer.propose` without shifting the composer layout.

  [#201695](https://github.com/openclaw/openclaw/pull/201695).

  Thanks [@obviyus](https://github.com/obviyus).
- Retires idle plugin capture brokers after 60 seconds once active claims close while still reusing the broker for back-to-back captures.
  [#201837](https://github.com/openclaw/openclaw/pull/201837).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Lets plugin composer actions inspect the current draft to disable themselves when empty and optionally replace the draft immediately with single-step Undo.
  If dictation, a pending goal, or IME composition locks the editor, the result falls back to the proposal card until the editor is writable.

  [#201898](https://github.com/openclaw/openclaw/pull/201898).

  Thanks [@obviyus](https://github.com/obviyus).
- Lets plugin composer tasks send their proposed message immediately with `send: true` and reattach to running work when you leave and return to a chat.
  [#202243](https://github.com/openclaw/openclaw/pull/202243).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows legacy memory plugins such as `memory-core` and `memory-lancedb` to serve as memory backends and adds an optional `store` method to `MemoryProviderHandle` so memory-fusion slot owners can route writes.
  [#202838](https://github.com/openclaw/openclaw/pull/202838).

  Thanks [@VACInc](https://github.com/VACInc).
- Removes duplicate page headings on phones across bundled plugin pages and shows the registered page name in native embed Back headers.
  [#203634](https://github.com/openclaw/openclaw/pull/203634).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Allows users with `operator.sessions.write` to run session-scoped plugin helper forks on their own chats without requiring general `operator.write` access.
  Forks that request `exec` still require the anchored turn to belong to the owner.

  [#204411](https://github.com/openclaw/openclaw/pull/204411).

  Thanks [@etzelm](https://github.com/etzelm).
- Exposes verified caller scopes, personal profile identity, display attribution, and role access policy through a versioned plugin SDK entry point for HTTP routes and Gateway RPCs.
  Plugin RPCs invoked from an HTTP route inherit that exact HTTP caller until the handler settles.

  [#204563](https://github.com/openclaw/openclaw/pull/204563).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes your message reaching the model without its text on the first turn after a model or provider change in chats using a history-owning context engine such as Lossless.
  [#204887](https://github.com/openclaw/openclaw/pull/204887).

  Thanks [@jalehman](https://github.com/jalehman).
- Keeps the active context engine plugin such as Lossless Claw running after a transient subagent spawn or cleanup hook error instead of quarantining it until Gateway restart.
  [#204983](https://github.com/openclaw/openclaw/pull/204983).

  Thanks [@jalehman](https://github.com/jalehman).
- Keeps live plugin side questions as a separate user message after the parent conversation on OpenAI-compatible Chat Completions providers instead of merging them into the last user message.
  [#205060](https://github.com/openclaw/openclaw/pull/205060).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Rejects `oc-path` `+key` insertions that collide with existing single-quoted or double-quoted YAML frontmatter keys instead of writing duplicate entries.
  [#207677](https://github.com/openclaw/openclaw/pull/207677).

  Thanks [@LinzeShi](https://github.com/LinzeShi).



##### Plugin lifecycle, installation, and reloads


- Fixes saving one plugin's configuration being held up while an unrelated plugin's native model catalog lookup or auth check is slow or hung.
  [#199659](https://github.com/openclaw/openclaw/pull/199659).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Gateway event-loop stalls during plugin source preparation on filesystems waiting for transaction commits.
  [#200320](https://github.com/openclaw/openclaw/pull/200320).

  Thanks [@steipete](https://github.com/steipete).
- Fixes plugin reload recovery stalling the Gateway event loop while preparing and copying its recovery source.
  [#200374](https://github.com/openclaw/openclaw/pull/200374).

  Thanks [@steipete](https://github.com/steipete).
- Fixes chat requests to install Git or third-party npm plugins being rejected before approval so owners can review sources and capabilities and approve installation directly from chat without enabling `/plugins`.
  [#200392](https://github.com/openclaw/openclaw/pull/200392).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes installing or enabling hidden plugins such as `openclaw-id-access` reporting the plugin as missing when its Labs feature flag is disabled.
  [#200406](https://github.com/openclaw/openclaw/pull/200406).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes Crabbox plugin replacement completing while a previous heartbeat process is still shutting down.
  [#200466](https://github.com/openclaw/openclaw/pull/200466).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes plugin source recovery retaining retired plugin instances and registries in memory after disposal.
  [#200571](https://github.com/openclaw/openclaw/pull/200571).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Stops `openclaw plugins update` from needlessly reinstalling verified ClawHub plugins that have not changed.
  [#200834](https://github.com/openclaw/openclaw/pull/200834).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Lets third-party plugins request read-only conversation access through the install and enable capability review so approving the review grants it without a separate manual config edit or restart.
  [#200961](https://github.com/openclaw/openclaw/pull/200961).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes cold PostgreSQL Gateways failing to start when preparing valid plugin-backed secrets, including web-tool-only configurations.
  [#201063](https://github.com/openclaw/openclaw/pull/201063).

  Thanks [@Staruy](https://github.com/Staruy).
- Adds per-tool switches in Settings > Plugins so administrators can block or re-enable individual plugin tools globally without disabling the whole plugin.
  Broader global blocks stay visible and cannot be lifted from an individual tool row, and viewers without config-write access keep the read-only list.

  [#201453](https://github.com/openclaw/openclaw/pull/201453).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes plugin recovery retaining completed callers' plugin instances and registries in memory after their requests finish.
  [#201500](https://github.com/openclaw/openclaw/pull/201500).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Adds `ctx.execRequestOwners` to plugin hook contexts on background `exec` completion turns so plugins can tell which turn started the command.
  [#201503](https://github.com/openclaw/openclaw/pull/201503).

  Thanks [@garrytan](https://github.com/garrytan) and [@obviyus](https://github.com/obviyus).
- Fixes channel plugins being able to forward an internal reply-expectation option that allowed a required-result turn to finish silently with `NO_REPLY`.
  [#201512](https://github.com/openclaw/openclaw/pull/201512).

  Thanks [@holgergruenhagen](https://github.com/holgergruenhagen), [@vincentkoc](https://github.com/vincentkoc), and [@RomneyDa](https://github.com/RomneyDa).
- Fixes the Install button on official plugin recommendation cards in chat so it installs the plugin inline without navigating away from the conversation.
  Community plugin cards, skill cards, and install-policy warnings continue to open their detail or acknowledgment flow.

  [#201637](https://github.com/openclaw/openclaw/pull/201637).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes plugin and hook pack updates failing with an integrity-drift error when updating from mutable version-like npm tags.
  Exact versions retain their existing integrity checks.

  [#201678](https://github.com/openclaw/openclaw/pull/201678).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Talk getting stuck on "Talk catalog is warming" and on-demand plugin loads failing with a worker error on PostgreSQL Gateways.
  [#201976](https://github.com/openclaw/openclaw/pull/201976).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes background plugin runs such as Skill Workshop reviews and Advisor failing with `Unknown model: openclaw/delivery-mirror` right after the agent sends a channel reply.
  [#202308](https://github.com/openclaw/openclaw/pull/202308).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes active CLI-backed agent runs such as Claude CLI losing all OpenClaw tools with JSON-RPC `Internal error` whenever any plugin is reloaded or reinstalled mid-turn.
  [#202446](https://github.com/openclaw/openclaw/pull/202446).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes Windows plugins that declare `openclaw` as a peer dependency failing to load with `missing-openclaw-peer-link` when the OpenClaw install path uses different letter casing.
  [#203147](https://github.com/openclaw/openclaw/pull/203147).

  Thanks [@steipete](https://github.com/steipete) and [@SunnyShu0925](https://github.com/SunnyShu0925).
- Fixes `openclaw plugins update` failing an entire update batch when a plugin with a pending migration ships no Doctor artifact.
  Plugins that do ship a broken Doctor artifact still stop the update until repaired.

  [#204129](https://github.com/openclaw/openclaw/pull/204129).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway memory retention during plugin loading by releasing full plugin source text after capturing its import and asset references.
  [#206166](https://github.com/openclaw/openclaw/pull/206166).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Reduces Gateway memory usage by retiring idle JavaScript workers after preparing bundled state operations instead of keeping them alive until plugin shutdown.
  An in-place edit to an already loaded bundled export still requires a Gateway restart.

  [#206172](https://github.com/openclaw/openclaw/pull/206172).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes unbounded memory growth on long-running Gateways by releasing write-tracking entries once plugin state writes finish, including per-conversation Deep Research namespaces.
  [#206196](https://github.com/openclaw/openclaw/pull/206196).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw plugins reload` failing after a plugin preparation worker exits so you can reload installed plugins without restarting the Gateway.
  [#206687](https://github.com/openclaw/openclaw/pull/206687).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Uses the runtime activation and sandbox resolvers for `/tools` browser notices, OpenShell File Transfer restrictions, and Doctor Codex sandbox network checks so per-entry and per-agent settings take effect accurately.
  [#207238](https://github.com/openclaw/openclaw/pull/207238).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes previously approved plugins being refused for lack of consent during core updates even when the compatible replacement requests no new capabilities.
  [#208080](https://github.com/openclaw/openclaw/pull/208080).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps previously installed `@openclaw/slack` 2026.11.11 and 2026.11.12 plugins running and replying if a Slack plugin package download fails during a core update.
  [#208316](https://github.com/openclaw/openclaw/pull/208316).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes plugin install-record repairs dropping the configured workspace directory and leaving the plugin registry marked stale on repeat Gateway startups.
  [#208387](https://github.com/openclaw/openclaw/pull/208387).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps Git-installed plugins working after a managed OpenClaw update by refreshing host links while preserving each checkout and commit. On an already-affected profile, run `openclaw doctor --fix` from the current release and restart the Gateway.
  Refreshing host links updates only the active profile's plugin links without discarding pinned commits.

  [`08076fd573`](https://github.com/openclaw/openclaw/commit/08076fd57342b3ff5a99ac89fc376f864c84680b).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes repaired plugins requiring a full Gateway restart before they can be reloaded.
  [`3429f2627f`](https://github.com/openclaw/openclaw/commit/3429f2627fb0b906c98aa7bc729bdb71f5d8122a).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Fixes native plugin admission failing to recover when a captured plugin contains a dangling host symlink.
  [`68f8ecc909`](https://github.com/openclaw/openclaw/commit/68f8ecc909edf72646bd39d8b8022844c01defac).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Recognizes valid Git plugin installation provenance as `third-party-git` instead of misreporting it as `provenance-invalid`.
  Pinning a commit still identifies only the chosen revision and does not grant official-plugin authority.

  [`a67ed00e31`](https://github.com/openclaw/openclaw/commit/a67ed00e31e18c2dcdaa166116f377d39df89932).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).



##### Workboard and Team Reports


- Fixes opening ClickClack discussion rooms failing when the Gateway stores agent sessions in PostgreSQL.
  [#189977](https://github.com/openclaw/openclaw/pull/189977).

  Thanks [@etzelm](https://github.com/etzelm).
- Removes the redundant `claims` parameter from `workboard_complete` and stops lifecycle sync from writing duplicate observation records.
  [#198706](https://github.com/openclaw/openclaw/pull/198706).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Adds a searchable picker for existing Workboard labels across card forms, inline editing, and bulk updates while still letting you add new labels and preserving labels with commas.
  [#199295](https://github.com/openclaw/openclaw/pull/199295).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes quiet Auto Review calls running longer than 15 minutes from being aborted by the reply watchdog before the parent run's budget expires.
  [#200743](https://github.com/openclaw/openclaw/pull/200743).

  Thanks [@steipete](https://github.com/steipete).
- Uses a single reviewer-process timeout in Auto Review and preserves the original helper or reviewer error when result delivery fails.
  [#201897](https://github.com/openclaw/openclaw/pull/201897).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps linked session names and statuses readable on Workboard cards on phones by moving Stop session and Open session below when space is tight.
  [#203305](https://github.com/openclaw/openclaw/pull/203305).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows clean member initials in Team Reports when a profile photo fails to load instead of drawing a broken-image icon over the letters.
  [#203310](https://github.com/openclaw/openclaw/pull/203310).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Restores the Open in a new window icon to its full size in Team Reports.
  [#203313](https://github.com/openclaw/openclaw/pull/203313).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Places Fallback column radio buttons directly beside their labels when editing a Workboard Sessions board.
  [#203316](https://github.com/openclaw/openclaw/pull/203316).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Bounds the entire `autoreview` tool call, including Git capture and report delivery, to its `timeoutSeconds` budget so blocked sandbox Git reads cannot hang indefinitely.
  [#203433](https://github.com/openclaw/openclaw/pull/203433).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Places Back to citation beside the cited source in Deep Research and returns you to the exact reference in the report even when a source is cited multiple times.
  [#203749](https://github.com/openclaw/openclaw/pull/203749).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Removes routine PR-loading warning banners on Workboard Sessions boards, applies the agent filter server-side before paging, and moves session pagination into a compact footer.
  Warnings now appear only for actual session-fact outages or GitHub rate limits.

  [#205114](https://github.com/openclaw/openclaw/pull/205114).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes pasting Sessions board names, column labels, or descriptions with leading spaces silently dropping trailing characters instead of validating after trimming.
  [#205707](https://github.com/openclaw/openclaw/pull/205707).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes pasting a long Workboard card comment with leading spaces silently cutting off the end of the text in the card editor and Activity drawer.
  [#205711](https://github.com/openclaw/openclaw/pull/205711).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Workboard cards whose worker run failed staying claimed for 30 minutes and blocking dispatch when moved back to `ready`.
  [#205729](https://github.com/openclaw/openclaw/pull/205729).

  Thanks [@HEOJUNFO](https://github.com/HEOJUNFO).
- Fixes renaming a Sessions board in Workboard overwriting another person's concurrent column edits when your own column values did not actually change.
  [#206292](https://github.com/openclaw/openclaw/pull/206292).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Moves dragged session tiles and updates Workboard column counts immediately on drop with a moving indicator, reverting with an error if the Gateway rejects the move.
  [#207787](https://github.com/openclaw/openclaw/pull/207787).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).




#### Security and Privacy

Stricter request and run authorization, clearer approval flows, OpenClaw ID role controls, and tighter redaction and isolation safeguards.



##### Approvals and execution safeguards


- Fixes plugin-ID tool allowlists admitting node tools or cron-captured tools whose claimed plugin ownership was not verified at materialization.
  [#196907](https://github.com/openclaw/openclaw/pull/196907).

  Thanks [@drobison00](https://github.com/drobison00).
- Fixes approving a new browser from another owner device failing if the owner browser's Gateway connection briefly drops during approval.
  [#200842](https://github.com/openclaw/openclaw/pull/200842).

  Thanks [@VACInc](https://github.com/VACInc).
- Checks exec approval run authority once when an approval request starts so granted approvals are not refused or dropped while in-flight work finishes.
  [#201812](https://github.com/openclaw/openclaw/pull/201812).

  Thanks [@obviyus](https://github.com/obviyus).
- Checks node dispatch run authority once at caller entry so an already-started node command is not refused if the calling run closes mid-flight.
  [#201887](https://github.com/openclaw/openclaw/pull/201887).

  Thanks [@obviyus](https://github.com/obviyus).
- Checks forwarded node approvals once at sanitization so an accepted command is not refused mid-preparation if its retained binding changes.
  [#201947](https://github.com/openclaw/openclaw/pull/201947).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops started node plugin approvals from being cancelled or turned into null decisions mid-flight by redundant re-checks.
  [#201968](https://github.com/openclaw/openclaw/pull/201968).

  Thanks [@obviyus](https://github.com/obviyus).
- Checks system-agent approval authority once at request start so human-approved config or plugin changes are still applied if the requesting run finishes first.
  [#201998](https://github.com/openclaw/openclaw/pull/201998).

  Thanks [@obviyus](https://github.com/obviyus).
- Logs a warning with the approval ID, channel, and error when a fallback `/approve` notice fails to deliver to the requesting chat.
  [#202072](https://github.com/openclaw/openclaw/pull/202072).

  Thanks [@obviyus](https://github.com/obviyus).
- Requires explicit owner approval before responding in Tlon group DMs instead of trusting unauthenticated sender claims against the 1-to-1 DM allowlist.
  After upgrading, owners need to enable existing Tlon group DM clubs once before the agent responds automatically there, or configure per-message approval or explicit club allow and deny rules.

  [#202775](https://github.com/openclaw/openclaw/pull/202775).

  Thanks [@joshavant](https://github.com/joshavant).
- Rejects hidden shell startup variables such as `BASH_ENV` and `ENV` passed through `env -S` or `--split-string` during command execution and approval checks.
  [#203934](https://github.com/openclaw/openclaw/pull/203934).

  Thanks [@pgondhi987](https://github.com/pgondhi987).
- Fixes exec script approvals misidentifying the target file when a `zsh` command uses `-O` or `+O` switches, and requires explicit approval for `fish` invocations with options.
  [#204554](https://github.com/openclaw/openclaw/pull/204554).

  Thanks [@pgondhi987](https://github.com/pgondhi987).



##### Network, hooks, and service hardening


- Binds Twilio realtime audio WebSockets strictly to the signature-verified `CallSid` from the webhook request and rejects webhooks with missing or blank call identities.
  [#136506](https://github.com/openclaw/openclaw/pull/136506).

  Thanks [@drobison00](https://github.com/drobison00).
- Keeps requests to self-hosted web tool endpoints on their configured hostname across every redirect hop instead of following redirects to other hosts with private-network access.
  If your self-hosted endpoint relies on redirecting to another hostname, configure that destination hostname directly because cross-host redirects are now rejected.

  [#196847](https://github.com/openclaw/openclaw/pull/196847).

  Thanks [@drobison00](https://github.com/drobison00).
- Hardens dedicated Codex app-server hook callbacks against symlink redirection of per-turn credential files, rejects replayed tool-hook callbacks, logs every remote callback, and fails closed when a slow hook start approaches timeout.
  [#200835](https://github.com/openclaw/openclaw/pull/200835).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Adds optional `appServer.tlsPeerCertificate` PEM pinning for Codex WebSocket app-servers so OpenClaw verifies the admitted server certificate before sending bearer credentials.
  Operators using this pin must update `appServer.tlsPeerCertificate` when admitting a replacement app-server certificate.

  [#201499](https://github.com/openclaw/openclaw/pull/201499).

  Thanks [@Kimiyu-186](https://github.com/Kimiyu-186).
- Validates stored PostgreSQL vector index dimensions during schema verification so malformed values are rejected cleanly instead of reaching generated SQL.
  [#202762](https://github.com/openclaw/openclaw/pull/202762).

  Thanks [@etzelm](https://github.com/etzelm).
- Rejects special-use non-global IPv6 destinations consistently in outbound URL checks while keeping global unicast and existing opt-in ranges working.
  [#204027](https://github.com/openclaw/openclaw/pull/204027).

  Thanks [@pgondhi987](https://github.com/pgondhi987).
- Prevents root CLI commands on global npm installs from forwarding into release launchers owned or writable by another account, falling back to the installed package CLI with an ownership explanation on stderr.
  For systemd services owned by another account, follow the updating guide to use service-owner selectors or replace the package as an administrator and restart the service.

  [#206026](https://github.com/openclaw/openclaw/pull/206026).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes IMAP email triggers accepting crafted `From` headers where the allowlisted address differs from the DKIM/DMARC-authenticated mailbox, rejecting mismatched or multi-mailbox headers.
  [#206758](https://github.com/openclaw/openclaw/pull/206758).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Updates `music-metadata` and `nodemailer` to bound MP4 and EBML media parsing and harden inbound email address parsing.
  [`562e3f4797`](https://github.com/openclaw/openclaw/commit/562e3f4797e47edcd74d0fbf36b9a228c18f926f).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Updates `@azure/msal-node` to 7.1.1 for affected Microsoft Teams and Azure Identity consumers to address GHSA-xcx6-jx8p-x3h5 without forcing unaffected 3.x and 4.x consumers across major versions.
  [`c0b1a23c1f`](https://github.com/openclaw/openclaw/commit/c0b1a23c1fe1aee3786dc99f389275f588f654f5).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Hardens the bundled Discord embedded-app SDK's Zod parser to reject oversized collections early.
  [`e7cce091b9`](https://github.com/openclaw/openclaw/commit/e7cce091b9d2dbb668a3fd1ef720e6d1faec8938).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### OpenClaw ID, roles, and device access


- Adds opt-in guest session access so creators and administrators can invite guests into specific conversations via selected mentions without exposing unrelated sessions.
  Enable this with `gateway.roles.definitions.<role>.sessions.others` set to `"invited"`. Plain text mentions, replays, and later Inbox delivery cannot grant access, and invited readers need session membership to open attachments.

  [#184515](https://github.com/openclaw/openclaw/pull/184515).

  Thanks [@vincentkoc](https://github.com/vincentkoc) and [@jalehman](https://github.com/jalehman).
- Lets OpenClaw ID members whose role includes `operator.admin` perform Gateway administrator actions while keeping owner-device operations owner-only.
  OpenClaw ID is a Labs feature and off by default. Any GitHub publication queued before upgrading from an older linked profile without auth or member records will be refused and must be requested again.

  [#197782](https://github.com/openclaw/openclaw/pull/197782).

  Thanks [@jalehman](https://github.com/jalehman).
- Adds `gateway.auth.trustedProxy.narrowToDeviceGrant` so paired CLI and TUI devices behind a trusted proxy connect with the intersection of their requested scopes and approved grant instead of triggering scope-upgrade requests.
  Defaults to `false` and applies only to non-browser connections with an existing device grant.

  [#199699](https://github.com/openclaw/openclaw/pull/199699).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Lets OpenClaw ID members who lose their approved browser request approval for a new browser from the owner using a six-digit verification code, keeping their existing account and role without a new invite.
  [#200088](https://github.com/openclaw/openclaw/pull/200088).

  Thanks [@jalehman](https://github.com/jalehman).
- Lets OpenClaw ID members save a recovery kit to add a new browser to their own account if they lose access to all approved browsers, notifying the owner immediately with a quick Remove option and retained recovery history.
  [#200145](https://github.com/openclaw/openclaw/pull/200145).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes retained in-process sends continuing after their originating device has been revoked, refusing and reporting the revoked work instead of delivering it.
  [#200353](https://github.com/openclaw/openclaw/pull/200353).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Adds opt-in Cloudflare Access JWT verification for trusted-proxy Gateways under `gateway.auth.trustedProxy.cloudflareAccessJwt` so requests require a signed Access assertion.
  Off by default. Requires RSA keys of at least 2048 bits, fails closed if keys cannot refresh after 24 hours, and disables enterprise browser delegation while enabled.

  [#200376](https://github.com/openclaw/openclaw/pull/200376).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes turning on OpenClaw ID leaving its Access management page hidden when a `plugins.allow` allowlist is configured.
  Enabling OpenClaw ID from Labs, the CLI, or setup now adds `openclaw-id-access` to the allowlist unless you explicitly denied or disabled it, in which case OpenClaw warns why the Access page stays off.

  [#201556](https://github.com/openclaw/openclaw/pull/201556).

  Thanks [@jalehman](https://github.com/jalehman).
- Unifies OpenClaw ID member permissions under Gateway profile roles so admins and owners can suspend members or change their roles from People or `users.setRole`.
  Existing member roles are imported once to each profile on upgrade when no explicit profile role is set, and @mention invitations now check the member's real role.

  [#201610](https://github.com/openclaw/openclaw/pull/201610).

  Thanks [@jalehman](https://github.com/jalehman).
- Records committed user role assignments in Gateway change history (`openclaw.changes.list` and **Recent changes**), showing the affected profile, previous and new roles, actor, and time.
  [#202080](https://github.com/openclaw/openclaw/pull/202080).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes raising an OpenClaw ID member's role leaving their already paired browser stuck at the previous role until re-paired, so browsers receive the upgraded access on reconnect.
  [#202184](https://github.com/openclaw/openclaw/pull/202184).

  Thanks [@jalehman](https://github.com/jalehman).
- Blocks granting or inviting people to sandbox-required roles such as `guest` until the Gateway's sandbox can start, disabling those roles on the Access page with a plain-language notice explaining what is missing.
  [#202230](https://github.com/openclaw/openclaw/pull/202230).

  Thanks [@jalehman](https://github.com/jalehman).
- Lets administrators look up an existing profile's assigned and effective roles and assign or clear a configured role directly from chat without switching to the CLI.
  [#202315](https://github.com/openclaw/openclaw/pull/202315).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes retained continuations for trusted-proxy operators running after their device was revoked, refusing them when the continuation starts.
  [#202318](https://github.com/openclaw/openclaw/pull/202318).

  Thanks [@obviyus](https://github.com/obviyus).
- Lets already-started operator runs finish instead of cancelling mid-flight on role or device changes, while continuing to re-check authority whenever queued, retried, or replayed work starts.
  [#202442](https://github.com/openclaw/openclaw/pull/202442).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows admins to share specific registered private projects with restricted roles such as guests or collaborators via role `projects` allowlists, and adds admin-only `projects.rename`.
  Changes take effect on the next request without disconnecting active users or stopping running sessions.

  [#203470](https://github.com/openclaw/openclaw/pull/203470).

  Thanks [@jalehman](https://github.com/jalehman).
- Applies Gateway credential lockout limits to loopback assistant media reads that authenticate with a URL credential.
  Same-origin previews use a separate loopback budget from other URL reads, while bearer headers and scoped media tickets keep working as before.

  [#204154](https://github.com/openclaw/openclaw/pull/204154).

  Thanks [@mmaps](https://github.com/mmaps).
- Fixes background command completions failing to wake Tailscale Serve Control UI chats after a Gateway restart when no paired browser key is stored.
  [#204388](https://github.com/openclaw/openclaw/pull/204388).

  Thanks [@obviyus](https://github.com/obviyus).
- Honors explicit `operator.sessions.write` caps during trusted-proxy Control UI device auto-approval so guests keep access to their own sessions.
  [#204802](https://github.com/openclaw/openclaw/pull/204802).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Prevents one person starting many OpenClaw ID device sign-ins from evicting another person's pending sign-in code.
  [`5d0260d2be`](https://github.com/openclaw/openclaw/commit/5d0260d2be032b1b61128ea6f4c3a8e870cf4524).

  Thanks [@etzelm](https://github.com/etzelm), [@joshavant](https://github.com/joshavant), and [@RomneyDa](https://github.com/RomneyDa).



##### Request admission and run authorization


- Fixes interrupted turns in shared sessions resuming after a Gateway restart without their original requester's permissions or incorrectly under the session owner.
  [#200394](https://github.com/openclaw/openclaw/pull/200394).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Reserves restart input provenance on the `agent` RPC for backend callers so non-backend clients cannot label their own inputs as restart recovery.
  [#201804](https://github.com/openclaw/openclaw/pull/201804).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Restricts internal `agent` RPC handoff controls to server-verified local or in-process backend callers instead of trusting a client-declared backend mode.
  [#201845](https://github.com/openclaw/openclaw/pull/201845).

  Thanks [@freeqaz](https://github.com/freeqaz).
- Returns the actual outcome of an already-started in-process Gateway tool call instead of discarding it if the caller run ends or the Gateway reloads before completion.
  [#202036](https://github.com/openclaw/openclaw/pull/202036).

  Thanks [@obviyus](https://github.com/obviyus).
- Hardens automatic pnpm launcher repair to rewrite only launchers owned by the current account, strip set-ID bits from replacements, and handle shims in symlinked bin directories.
  [#203447](https://github.com/openclaw/openclaw/pull/203447).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Restricts unattributed parent chats woken after a Gateway restart to deliver a subagent result to normal write access instead of admin.
  [#203466](https://github.com/openclaw/openclaw/pull/203466).

  Thanks [@obviyus](https://github.com/obviyus).
- Refuses a queued Gateway follow-up if the requester lost write access before the follow-up started.
  [#203468](https://github.com/openclaw/openclaw/pull/203468).

  Thanks [@obviyus](https://github.com/obviyus).
- Restores the original requester's current authorized access when a Gateway restart wakes a parent chat to deliver a subagent result, fixing failed deliveries for device-token sessions.
  [#203479](https://github.com/openclaw/openclaw/pull/203479).

  Thanks [@obviyus](https://github.com/obviyus).
- Requires every queued, scheduled, replayed, or resumed saved-requester start to still hold the creation grant it needed when scheduled, preventing demoted read-only users from starting write, admin, or cron work.
  [#203521](https://github.com/openclaw/openclaw/pull/203521).

  Thanks [@obviyus](https://github.com/obviyus).
- Checks runtime and HTTP session authority once when a request starts so active streams, tool invocations, and model selections finish cleanly while revocations apply to subsequent requests.
  [#203847](https://github.com/openclaw/openclaw/pull/203847).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops admitted Gateway server-method requests from failing partway through when roles, scopes, credentials, or configuration change mid-request.
  [#203991](https://github.com/openclaw/openclaw/pull/203991).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops admitted worker-environment runs from failing mid-run on permission or config changes and clarifies Stop and run-end refusal messages.
  [#203992](https://github.com/openclaw/openclaw/pull/203992).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes mid-run permission re-checks across agent runs and sessions and rewords Stop and run-close messages so they no longer claim authority changed.
  [#203999](https://github.com/openclaw/openclaw/pull/203999).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes remaining mid-request authority re-checks across approvals, provider sign-in, Web Push, skill library, profile administration, and session sharing so admitted requests finish cleanly.
  [#204024](https://github.com/openclaw/openclaw/pull/204024).

  Thanks [@obviyus](https://github.com/obviyus).
- Checks channel command-owner authority once at command start so running commands finish instead of failing partway through when owner settings change.
  [#204031](https://github.com/openclaw/openclaw/pull/204031).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes mid-run authority re-checks across state, plugins, skills, and GitHub publication and clarifies run-end and restart-recovery refusal messages.
  [#204037](https://github.com/openclaw/openclaw/pull/204037).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes mid-run channel operator re-checks in Discord and Telegram native commands and clarifies run-end refusal messages.
  [#204048](https://github.com/openclaw/openclaw/pull/204048).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes mid-run operator authority re-checks inside the reply runner so active replies continue to completion while Stop still cancels them.
  [#204069](https://github.com/openclaw/openclaw/pull/204069).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes mid-request authority re-checks across bundled plugins and update or MCP sign-in flows while keeping Stop and data fences intact.
  [#204077](https://github.com/openclaw/openclaw/pull/204077).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes mid-run operator re-checks across agent tools, sandbox containers, and CLI commands so admitted runs complete without mid-flight authority failures.
  [#204093](https://github.com/openclaw/openclaw/pull/204093).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes remaining mid-run operator re-checks in auto-reply dispatch and session events while preserving Stop cancellation and data fences.
  [#204105](https://github.com/openclaw/openclaw/pull/204105).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops started Gateway, plugin, MCP App, skill library, worker reclaim, and channel read requests from failing mid-flight when permissions or config change after admission.
  Authority is checked once when work starts, while Stop, disconnect, and data fences remain enforced.

  [#204134](https://github.com/openclaw/openclaw/pull/204134).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops active agent runs from failing mid-run during model fallback, exec launch, queued compaction, or collector startup when operator permissions or config change after admission.
  Start-time admission, Stop, run-close, and data fences remain active.

  [#204155](https://github.com/openclaw/openclaw/pull/204155).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes remaining mid-request authority re-checks in Gateway, ACP, session, and node-host paths so started work is not interrupted by later permission or config edits.
  Stop, disconnect, and data fences remain in place with clearer messages explaining what ended.

  [#204191](https://github.com/openclaw/openclaw/pull/204191).

  Thanks [@obviyus](https://github.com/obviyus).
- Removes the remaining mid-run operator authority re-checks and model-policy revocation hooks so admitted runs finish without mid-flight permission refusals.
  Stop signals and data fences continue to work as before.

  [#204249](https://github.com/openclaw/openclaw/pull/204249).

  Thanks [@obviyus](https://github.com/obviyus).
- Enforces operator role model policies across progress narration, the session observer, conversation titles, and activity recaps so restricted roles cannot bypass policy or trigger false warnings and retries.
  [#207070](https://github.com/openclaw/openclaw/pull/207070).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes non-admin members on a shared session being able to stop scheduled, channel, hook, or goal runs they did not start, limiting Stop to administrators, the run starter, or the session creator.
  Refused native and bare-operation stop requests also no longer falsely announce that a run stopped.

  [#208792](https://github.com/openclaw/openclaw/pull/208792).

  Thanks [@obviyus](https://github.com/obviyus).



##### Secrets, credentials, and redaction


- Fixes JSON and JSONL trajectory exports writing malformed JSON or redacting unrelated sibling fields when tool arguments contain token-like text or URL query parameters.
  [#187082](https://github.com/openclaw/openclaw/pull/187082).

  Thanks [@alkor2000](https://github.com/alkor2000).
- Fixes provider-key secrets migrations removing another agent or account's only credential when the plan did not select a replacement for it.
  Already-scrubbed credentials are not reconstructed automatically. Restore the affected account's credential or map its own SecretRef explicitly.

  [#198880](https://github.com/openclaw/openclaw/pull/198880).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes Doctor's SQLite migration failure reports exposing Windows home directory paths and usernames when `USERPROFILE` is set without `HOME`.
  [#200457](https://github.com/openclaw/openclaw/pull/200457).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `skills.update` silently overwriting a skill's SecretRef or environment-variable API key with plaintext in `openclaw.json`, returning the same protective error as the Skills page.
  [#200539](https://github.com/openclaw/openclaw/pull/200539).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw configure`, `openclaw onboard --classic`, `openclaw agents add`, and chat channel setup saving newly entered channel tokens as plaintext in `openclaw.json` instead of the protected secret store.
  Existing tokens saved by earlier releases are left untouched until you enter or change them.

  [#201428](https://github.com/openclaw/openclaw/pull/201428).

  Thanks [@anmol0b](https://github.com/anmol0b) and [@sallyom](https://github.com/sallyom).
- Fixes Code Mode cancelling pending human-approval secret requests when a turn finishes its initial cell timeout and showing them as skipped.
  [#206403](https://github.com/openclaw/openclaw/pull/206403).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes nested secret egress proxies dropping inherited system and custom CA certificates and failing HTTPS requests with `UNABLE_TO_VERIFY_LEAF_SIGNATURE`.
  [#206439](https://github.com/openclaw/openclaw/pull/206439).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Restricts public update failure reports to fixed sentences and allowlisted codes so third-party npm output, emails, private scoped package names, and custom version strings are never published.
  Full npm output remains available locally in `openclaw update status --json`.

  [#207249](https://github.com/openclaw/openclaw/pull/207249).

  Thanks [@obviyus](https://github.com/obviyus).
- Masks short request credentials from sensitive headers in opt-in HTTP debug captures and standalone proxy previews, including repeated header values, content-type metadata, and echoed bodies.
  [#208551](https://github.com/openclaw/openclaw/pull/208551).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).



##### Session privacy and workspace isolation


- Stops OpenClaw from downloading Signal view-once photos and videos or passing them into agent context, showing `[signal view-once media not shown]` instead.
  [#196841](https://github.com/openclaw/openclaw/pull/196841).

  Thanks [@drobison00](https://github.com/drobison00).
- Fixes removed or unpaired Discord direct-message senders still being able to message the agent and run commands through an existing session binding.
  [#196848](https://github.com/openclaw/openclaw/pull/196848).

  Thanks [@drobison00](https://github.com/drobison00).
- Stops background command completion wakes and lost-process notices from being indexed into session transcript memory so command output tails containing secrets are not stored in search indexes.
  [#201062](https://github.com/openclaw/openclaw/pull/201062).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes session recall returning transcript matches from a conversation whose owner made it private or removed the caller's access while the search was running.
  [#201502](https://github.com/openclaw/openclaw/pull/201502).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops invited session collaborators from loosening a session's permission mode or approving shell commands raised by another participant's turns.
  Invited collaborators can still tighten permission modes and resolve approvals raised by their own turns; session creators, admins, and team roles keep their existing behavior.

  [#201615](https://github.com/openclaw/openclaw/pull/201615).

  Thanks [@jalehman](https://github.com/jalehman).
- Blocks untrusted workspace `.env` files from setting `AZURE_OPENAI_RESOURCE_NAME` and validates Azure OpenAI resource names as a single DNS label to prevent host redirection.
  [#202031](https://github.com/openclaw/openclaw/pull/202031).

  Thanks [@mmaps](https://github.com/mmaps).
- Requires explicit host opt-in (`gateway.sessionControl.publicationReadEnabled: true`) for Session Share readers and permanently retires prior reader admissions when access is disabled.
  Operators using Session Share readers must enable `gateway.sessionControl.publicationReadEnabled: true` alongside existing source opt-in and device grants.

  [#202299](https://github.com/openclaw/openclaw/pull/202299).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops retained background sessions from modifying host files after their agent session database has been replaced.
  [#202644](https://github.com/openclaw/openclaw/pull/202644).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Enforces the active session permission mode and workspace root on every Gateway tool call for all callers, closing a gap where owner Claude CLI chats could read files outside the session workspace.
  [#202941](https://github.com/openclaw/openclaw/pull/202941).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes the Knowledge conversation-learning scribe being able to read transcripts from other agents when broader session visibility is configured, scoping its session reads to the owning agent.
  [#205665](https://github.com/openclaw/openclaw/pull/205665).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes in-flight session file, diff, branch, subscription, MCP app, and canvas reads failing mid-request if a viewer's role or invitation changes after the read was admitted.
  Subsequent reads still enforce the updated access rules, and session resets, archives, or visibility changes still stop active reads.

  [#206792](https://github.com/openclaw/openclaw/pull/206792).

  Thanks [@obviyus](https://github.com/obviyus).
- Tool outputs that exceed the model budget now use one consistent size bound across embedded, Codex app-server, Agents API, and Copilot routes, keeping untrusted-content wrappers closed or dropping frames that do not fit, while the two MCP serving paths remain unbounded. On Codex and Agents API routes, truncated results report the omitted size without a readable file path because those runtimes cannot open Gateway temp files.
  Embedded and Copilot routes save the full output to an owner-only file and include its path when space allows.

  [#207101](https://github.com/openclaw/openclaw/pull/207101).

  Thanks [@obviyus](https://github.com/obviyus).
- Clears completed structured Tool Search invocation state as soon as each call finishes or fails so reused call IDs cannot mislabel local results as network content.
  [#207417](https://github.com/openclaw/openclaw/pull/207417).

  Thanks [@steipete](https://github.com/steipete).
- Prevents scheduled jobs, broadcasts, and isolated event runs from posting through another agent's Telegram bot into chats or topics not bound to the running agent, while honoring exact peer and topic precedence over group wildcards.
  [#208400](https://github.com/openclaw/openclaw/pull/208400).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).




#### Other QOL Improvements

Faster Gateway and session performance, quicker managed worktrees and sandboxes, and smoother Code Mode and subagent workflows.



##### CLI, TUI, and diagnostics


- Fixes `openclaw tui` and `openclaw gateway call` refusing to connect through `gateway.remote.edgeAuth` without a shared Gateway token or password.
  [#199693](https://github.com/openclaw/openclaw/pull/199693).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw gateway call` and `openclaw tui` requesting broader operator scopes than a session-only device grant allows, letting paired guests list, read, and create their own sessions.
  [#199698](https://github.com/openclaw/openclaw/pull/199698).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Includes the stall reason and up to five pending tool calls with elapsed times in watchdog lane errors and automation history when a stalled reply is stopped.
  [#200601](https://github.com/openclaw/openclaw/pull/200601).

  Thanks [@steipete](https://github.com/steipete).
- Preserves pending tool names, call IDs, elapsed times, and Code Mode bridge waits in watchdog stop diagnostics instead of logging an empty list after abort.
  [#200874](https://github.com/openclaw/openclaw/pull/200874).

  Thanks [@steipete](https://github.com/steipete).
- Skips duplicate plugin-metadata discovery during early proxy setup for built-in CLI commands such as `openclaw infer model run --local`.
  Configured proxy routing and normal command admission are unchanged.

  [#205107](https://github.com/openclaw/openclaw/pull/205107).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Improves `openclaw infer audio transcribe` errors to name the missing file, report the active size limit, or reference `tools.media.audio.enabled` when transcription is disabled instead of returning a generic empty-transcript error.
  [#206710](https://github.com/openclaw/openclaw/pull/206710).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Prints the model's acknowledgment, a waiting status, and the final subagent reply when `openclaw agent` yields to subagents instead of exiting silently.
  If the wait times out or you press Ctrl-C, the CLI names the session where the result will appear while leaving the subagents running.

  [#207491](https://github.com/openclaw/openclaw/pull/207491).

  Thanks [@obviyus](https://github.com/obviyus).
- Shows the host's exact staged operation description before approval in Ask OpenClaw chat and reports only the real host outcome after confirmation instead of speculative completion text.
  [#208335](https://github.com/openclaw/openclaw/pull/208335).

  Thanks [@obviyus](https://github.com/obviyus).
- Allows `/new default` to clear a pinned session model and start on the configured default, and preserves line breaks and indentation in multi-line prompts passed to `/new <model>`.
  [#208491](https://github.com/openclaw/openclaw/pull/208491).

  Thanks [@VACInc](https://github.com/VACInc).
- Removes the 10-minute CLI timeout cap on `openclaw agent` Gateway runs and `openclaw agent exec` so both Gateway and `--local` routes share the configured `agents.defaults.timeoutSeconds` deadline.
  [#208522](https://github.com/openclaw/openclaw/pull/208522).

  Thanks [@obviyus](https://github.com/obviyus).
- Includes the resolved fallback shell in local embedded and compaction prompts on headless Linux sessions with no shell environment hints, reducing failed shell syntax assumptions.
  Sandboxed, node-targeted, and remote-workspace prompts do not infer a shell from the Gateway host.

  [#209106](https://github.com/openclaw/openclaw/pull/209106).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Finishes realtime voice dictation as soon as the transcription provider drains its final transcript instead of waiting through the full five-second timeout, cutting end-of-dictation delay to roughly 200 ms on fast providers.
  Providers that stay open or do not signal completion keep the existing five-second safety timeout.

  [#209537](https://github.com/openclaw/openclaw/pull/209537).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).



##### Code Mode and tool ergonomics


- Fixes `ask_user` questions inside Code Mode cells being cancelled when the turn ends after the short cell wait window.
  [#197108](https://github.com/openclaw/openclaw/pull/197108).

  Thanks [@harjothkhara](https://github.com/harjothkhara).
- Fixes compact tool input hints dropping required arguments behind an ellipsis when a tool schema is wider than 300 characters.
  [#200064](https://github.com/openclaw/openclaw/pull/200064).

  Thanks [@jalehman](https://github.com/jalehman).
- Includes pending Code Mode bridge operations and their deadlines in reply watchdog stall diagnostics.
  [#200839](https://github.com/openclaw/openclaw/pull/200839).

  Thanks [@steipete](https://github.com/steipete).
- Moves Readability HTML extraction for web fetches into a background worker so large pages do not stall unrelated Gateway work.
  [#200925](https://github.com/openclaw/openclaw/pull/200925).

  Thanks [@steipete](https://github.com/steipete).
- Updates agent capability checks when a tool is hidden by a profile such as `messaging` to name the config setting and explain how to add the needed tool back.
  [#200936](https://github.com/openclaw/openclaw/pull/200936).

  Thanks [@etzelm](https://github.com/etzelm).
- Lets you steer a chat while a Code Mode shell command is running so your message reaches the next model decision without stopping or restarting the command.
  [#200998](https://github.com/openclaw/openclaw/pull/200998).

  Thanks [@VACInc](https://github.com/VACInc).
- Gives agents exact schema-inspection steps on tool validation failures and preserves whole leading records with a single readable recovery notice when multi-block results are truncated.
  [#201795](https://github.com/openclaw/openclaw/pull/201795).

  Thanks [@jacobtomlinson](https://github.com/jacobtomlinson).
- Rewrites several Gateway refusal notices for ended turns, used or closed approvals, and refused queued requests in plain language with a clear next step, and prevents late approval prompts after you click Stop.
  [#202402](https://github.com/openclaw/openclaw/pull/202402).

  Thanks [@obviyus](https://github.com/obviyus).
- Logs rejected Code Mode bridge calls as "Code Mode bridge request failed" instead of "Code Mode execution failed" so caught bridge errors are not mistaken for failed runs.
  [#203101](https://github.com/openclaw/openclaw/pull/203101).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves both the start and end of oversized tool outputs across core, MCP, and plugin tools while saving the full text to a private file the agent can read on demand.
  [#206880](https://github.com/openclaw/openclaw/pull/206880).

  Thanks [@obviyus](https://github.com/obviyus).



##### Gateway and session performance


- Lets new messages preempt slow background context-engine maintenance instead of waiting for deferred post-turn maintenance calls to finish.
  [#176964](https://github.com/openclaw/openclaw/pull/176964).

  Thanks [@Marvinthebored](https://github.com/Marvinthebored).
- Reduces `chat.history` latency under concurrent reads on PostgreSQL-backed Gateways by expanding history read worker capacity.
  [#190129](https://github.com/openclaw/openclaw/pull/190129).

  Thanks [@etzelm](https://github.com/etzelm).
- Reduces agent removal latency on PostgreSQL-backed Gateways by avoiding unnecessary write transactions during deletion authority checks.
  [#191463](https://github.com/openclaw/openclaw/pull/191463).

  Thanks [@ceckert](https://github.com/ceckert).
- Allows agents calling `sessions_history` to request up to 64,000 characters of visible message text via `maxChars` within the existing 80 KiB response budget.
  Omitting `maxChars` keeps the 4,000-character default.

  [#197807](https://github.com/openclaw/openclaw/pull/197807).

  Thanks [@TheAngryPit](https://github.com/TheAngryPit), [@daniel-lxs](https://github.com/daniel-lxs), and [@VACInc](https://github.com/VACInc).
- Reduces temporary memory and CPU usage when reading a small line range from a large UTF-8 file.
  [#200725](https://github.com/openclaw/openclaw/pull/200725).

  Thanks [@steipete](https://github.com/steipete).
- Reduces CPU and memory allocation when preparing long conversations for model attempts and compaction.
  [#200888](https://github.com/openclaw/openclaw/pull/200888).

  Thanks [@steipete](https://github.com/steipete).
- Reduces per-chunk CPU and memory allocation while streaming model replies.
  [#200889](https://github.com/openclaw/openclaw/pull/200889).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway CPU usage during concurrent streaming bursts by avoiding repeated full session-list invalidation scans.
  [#200899](https://github.com/openclaw/openclaw/pull/200899).

  Thanks [@steipete](https://github.com/steipete).
- Reduces CPU and memory churn during isolated title, summary, and side-question completions by avoiding full model-catalog copies.
  [#200966](https://github.com/openclaw/openclaw/pull/200966).

  Thanks [@steipete](https://github.com/steipete).
- Reduces host CPU usage during bursts of shared-state database reads.
  [#200979](https://github.com/openclaw/openclaw/pull/200979).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway CPU and allocation work during streaming sessions when multiple viewers with different permissions watch the same activity.
  [#201420](https://github.com/openclaw/openclaw/pull/201420).

  Thanks [@steipete](https://github.com/steipete).
- Lets queued foreground chat writes and session patches run ahead of background archive-pruning page cleanup passes.
  [#201445](https://github.com/openclaw/openclaw/pull/201445).

  Thanks [@steipete](https://github.com/steipete).
- Reduces main-thread CPU and temporary allocations when admitting shared-state reads for large session lists.
  [#201486](https://github.com/openclaw/openclaw/pull/201486).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway main-thread CPU work when refreshing large session lists by avoiding redundant metadata comparisons and row walks.
  [#201591](https://github.com/openclaw/openclaw/pull/201591).

  Thanks [@steipete](https://github.com/steipete).
- Keeps subagent spawn admission fast in large registries by checking indexed parent child memberships instead of copying every retained run.
  [#201602](https://github.com/openclaw/openclaw/pull/201602).

  Thanks [@steipete](https://github.com/steipete).
- Avoids redundant session-history worker cleanup requests and path lookups when all selected databases are already retained.
  [#201624](https://github.com/openclaw/openclaw/pull/201624).

  Thanks [@steipete](https://github.com/steipete).
- Reduces repeated filtering, freezing, and runtime-resolution work when refreshing session rows.
  [#201758](https://github.com/openclaw/openclaw/pull/201758).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway main-thread serialization work when capturing streamed chat progress for reconnect replay.
  [#201900](https://github.com/openclaw/openclaw/pull/201900).

  Thanks [@steipete](https://github.com/steipete).
- Reduces CPU and memory allocation when opening or paging long chat histories by preparing only messages within the page byte budget.
  [#201910](https://github.com/openclaw/openclaw/pull/201910).

  Thanks [@steipete](https://github.com/steipete).
- Reuses system-prompt token estimates between context assembly and foreground budgeting to cut repeated CPU work before agent replies.
  [#201950](https://github.com/openclaw/openclaw/pull/201950).

  Thanks [@steipete](https://github.com/steipete).
- Reduces memory allocations when saving subagent progress updates in the Gateway.
  [#201967](https://github.com/openclaw/openclaw/pull/201967).

  Thanks [@steipete](https://github.com/steipete).
- Skips decoding old tool results before the retained compaction window when preparing replies in long compacted conversations.
  [#201972](https://github.com/openclaw/openclaw/pull/201972).

  Thanks [@steipete](https://github.com/steipete) and [@ensignwesley](https://github.com/ensignwesley).
- Reduces CPU and allocation work when model-restricted operators open or refresh chat history.
  [#201983](https://github.com/openclaw/openclaw/pull/201983).

  Thanks [@steipete](https://github.com/steipete).
- Uses the session-key index when refreshing session facts and reading keyed transcript receipts to avoid scanning unrelated resident chats.
  [#202061](https://github.com/openclaw/openclaw/pull/202061).

  Thanks [@steipete](https://github.com/steipete).
- Reduces CPU and allocation work when classifying sandboxed session workspaces for session lists.
  [#202063](https://github.com/openclaw/openclaw/pull/202063).

  Thanks [@steipete](https://github.com/steipete).
- Reduces main-thread CPU work when admitting large shared-state reads across sessions, subagents, and workspaces.
  [#202099](https://github.com/openclaw/openclaw/pull/202099).

  Thanks [@steipete](https://github.com/steipete).
- Reduces CPU and memory allocations when refreshing changed session rows.
  [#202117](https://github.com/openclaw/openclaw/pull/202117).

  Thanks [@steipete](https://github.com/steipete).
- Reduces main-thread stalls and memory copying when reloading long chat histories.
  [#202136](https://github.com/openclaw/openclaw/pull/202136).

  Thanks [@steipete](https://github.com/steipete).
- Bounds database reads when opening large chats so fetching a small history page does not walk unrelated older transcript payloads.
  [#202234](https://github.com/openclaw/openclaw/pull/202234).

  Thanks [@steipete](https://github.com/steipete).
- Reduces main-thread CPU and memory allocations when freezing refreshed session rows.
  [#202337](https://github.com/openclaw/openclaw/pull/202337).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway stalls during conversation compaction rewrites by reusing immutable history instead of copying unchanged messages.
  [#202547](https://github.com/openclaw/openclaw/pull/202547).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway main-thread blocking when starting and releasing Linux agent commands by caching cgroup placement and avoiding redundant environment copies.
  Service cgroup delegation is now discovered once per process, so restart the Gateway after changing delegation settings.

  [#202703](https://github.com/openclaw/openclaw/pull/202703).

  Thanks [@steipete](https://github.com/steipete).
- Reduces retained memory across concurrent agent runs by sharing identical system prompt text through the bounded prompt pool instead of holding separate copies per attempt.
  [#202989](https://github.com/openclaw/openclaw/pull/202989).

  Thanks [@steipete](https://github.com/steipete).
- Reduces main-thread stalls during provider endpoint compaction on long conversations by reading unchanged transcript history without deep-copying every message.
  [#203037](https://github.com/openclaw/openclaw/pull/203037).

  Thanks [@steipete](https://github.com/steipete).
- Reduces memory allocations when preparing subagent turn context by merging durable and live registry metadata before restoring final payloads.
  [#203039](https://github.com/openclaw/openclaw/pull/203039).

  Thanks [@steipete](https://github.com/steipete).
- Reduces CPU and memory use when preparing model context for long conversations by skipping redundant deep inspection of already-sealed transcript messages.
  [#203040](https://github.com/openclaw/openclaw/pull/203040).

  Thanks [@steipete](https://github.com/steipete).
- Avoids scanning every managed worktree on disk before unbound agent turns by indexing canonical worktree paths during matching.
  [#203057](https://github.com/openclaw/openclaw/pull/203057).

  Thanks [@steipete](https://github.com/steipete).
- Batches rapid directory-watch notifications into one worker message per burst to reduce Gateway main-thread CPU overhead.
  [#203080](https://github.com/openclaw/openclaw/pull/203080).

  Thanks [@steipete](https://github.com/steipete).
- Reduces Gateway main-thread work when refreshing session rows during bursts of session changes.
  [#204274](https://github.com/openclaw/openclaw/pull/204274).

  Thanks [@steipete](https://github.com/steipete).
- Improves Gateway responsiveness when multiple clients poll session history during concurrent archived-session reads by avoiding unnecessary archive trim scans.
  [#208305](https://github.com/openclaw/openclaw/pull/208305).

  Thanks [@steipete](https://github.com/steipete).
- Improves post-restart failure notices in chat to warn you to check earlier actions and running workers before retrying a request so completed tool actions are not repeated accidentally.
  [#208406](https://github.com/openclaw/openclaw/pull/208406).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Keeps repetition checks linear during long native reasoning streams instead of rescanning accumulated thinking text.
  [`e27b6df29f`](https://github.com/openclaw/openclaw/commit/e27b6df29fc52299514c78f4a94c59ceaad977db).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Managed worktrees and sandboxes


- Adds diagnostic reason fields explaining why a managed or sandbox worktree template refresh fell back to a cold rebuild.
  [#193214](https://github.com/openclaw/openclaw/pull/193214).

  Thanks [@steipete](https://github.com/steipete).
- Breaks out managed-workspace base-refresh sandbox pause durations into four named phases (`operation.gitState`, `operation.pristine`, `operation.snapshot`, and `operation.commit`) for clearer diagnostics.
  [#200531](https://github.com/openclaw/openclaw/pull/200531).

  Thanks [@steipete](https://github.com/steipete).
- Updates the error shown when continuing a chat whose managed worktree was removed so it tells you to restore it in Settings > Worktrees or start a new session.
  [#200691](https://github.com/openclaw/openclaw/pull/200691).

  Thanks [@steipete](https://github.com/steipete).
- Reduces filesystem stalls after sandboxed commands in large local workspaces by saving immutable Git checkpoints instead of creating and deleting disposable filesystem snapshots.
  [#200787](https://github.com/openclaw/openclaw/pull/200787).

  Thanks [@steipete](https://github.com/steipete).
- Shortens pauses after workspace-changing sandbox commands by preparing changed Git blobs while the guest keeps running.
  [#200828](https://github.com/openclaw/openclaw/pull/200828).

  Thanks [@steipete](https://github.com/steipete).
- Adds cloned versus copied file counts and reflink fallback reasons to managed-worktree provisioning diagnostics.
  [#200845](https://github.com/openclaw/openclaw/pull/200845).

  Thanks [@steipete](https://github.com/steipete).
- Adds a specific failure reason and last apply phase to local workspace reconciliation failure logs.
  [#200917](https://github.com/openclaw/openclaw/pull/200917).

  Thanks [@steipete](https://github.com/steipete).
- Reduces sandbox creation, reuse, and pause or resume delays on busy container engines by eliminating redundant inspect commands.
  [#200941](https://github.com/openclaw/openclaw/pull/200941).

  Thanks [@steipete](https://github.com/steipete).
- Adds native template clone counts and Linux write-byte accounting to managed-worktree preparation logs.
  [#200962](https://github.com/openclaw/openclaw/pull/200962).

  Thanks [@steipete](https://github.com/steipete).
- Reduces SQLite writes and keeps sandbox guests running during large workspace refresh preparation.
  [#200984](https://github.com/openclaw/openclaw/pull/200984).

  Thanks [@steipete](https://github.com/steipete).
- Resumes local managed sandboxes as soon as workspace changes settle into the host worktree instead of keeping the guest paused through Git staging and verification.
  [#201156](https://github.com/openclaw/openclaw/pull/201156).

  Thanks [@steipete](https://github.com/steipete).
- Adds a shared template identity field to worktree preparation and dependency-builder logs so operators can match refreshes to their template cache entry.
  [#201364](https://github.com/openclaw/openclaw/pull/201364).

  Thanks [@steipete](https://github.com/steipete).
- Shortens sandbox freezes during pull request repository imports by running canonical workspace verification while the sandbox remains active.
  [#201410](https://github.com/openclaw/openclaw/pull/201410).

  Thanks [@steipete](https://github.com/steipete).
- Avoids rebuilding the entire sandbox source template from scratch when only a lockfile changes, reusing copy-on-write generation refreshes instead.
  [#201546](https://github.com/openclaw/openclaw/pull/201546).

  Thanks [@steipete](https://github.com/steipete).
- Reuses up to four retained managed worktree template generations when sessions alternate between recent base commits instead of refreshing from scratch each time.
  [#201597](https://github.com/openclaw/openclaw/pull/201597).

  Thanks [@steipete](https://github.com/steipete).
- Prewarms recently used managed repositories during idle time after the default branch advances so the next session opens faster.
  [#202383](https://github.com/openclaw/openclaw/pull/202383).

  Thanks [@steipete](https://github.com/steipete).
- Prewarms sandbox dependency templates alongside source templates during idle time after a repository's default branch advances so the first sandbox send does not start cold.
  [#202464](https://github.com/openclaw/openclaw/pull/202464).

  Thanks [@steipete](https://github.com/steipete).
- Reduces workspace reconciliation time and memory overhead when starting repeated sandbox turns with unchanged files.
  [#202469](https://github.com/openclaw/openclaw/pull/202469).

  Thanks [@steipete](https://github.com/steipete).
- Avoids a redundant full-workspace scan and checkpoint on the first send in a new managed sandbox.
  [#202803](https://github.com/openclaw/openclaw/pull/202803).

  Thanks [@steipete](https://github.com/steipete).
- Skips rereading unchanged source files the first time a session reuses a template-cloned Btrfs sandbox workspace.
  [#203112](https://github.com/openclaw/openclaw/pull/203112).

  Thanks [@steipete](https://github.com/steipete).



##### Subagents, sessions, and templates


- Exposes saved-dashboard presence on `sessions_list` so agents can filter visible sessions by whether they have a saved dashboard without reading dashboard contents.
  [#182027](https://github.com/openclaw/openclaw/pull/182027).

  Thanks [@steipete](https://github.com/steipete) and [@vincentkoc](https://github.com/vincentkoc).
- Adds `resolvedRuntime`, `resolvedAuth`, and `resolvedAuthProfile` fields to subagent spawn receipts so orchestrators can see the child's active runtime and credential immediately.
  [#191324](https://github.com/openclaw/openclaw/pull/191324).

  Thanks [@etzelm](https://github.com/etzelm).
- Fixes a blocked Template Add leaving behind a partial agent that prevented Retry from completing setup.
  [#198803](https://github.com/openclaw/openclaw/pull/198803).

  Thanks [@anmol0b](https://github.com/anmol0b).
- Adds optional `agent.model` preferred-model support when adding a Template, applying the suggested `provider/model` only when it is available and permitted on the host.
  [#199988](https://github.com/openclaw/openclaw/pull/199988).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes failed offline Template Add rollbacks leaving behind the newly created agent and workspace due to missing delete authorization.
  [#200300](https://github.com/openclaw/openclaw/pull/200300).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Adds `openclaw templates release <agent-id>` so you can detach earlier Template-managed agents that refuse turns after config changes while keeping the agent, workspace, and conversations.
  Stop the Gateway before running `openclaw templates release <agent-id>` and confirm the prompt.

  [#200303](https://github.com/openclaw/openclaw/pull/200303).

  Thanks [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Routes `sessions_send` messages from an agent to its own busy child subagents immediately as steering instead of queuing them until the child finishes its current run.
  Idle children, explicit `mode: "followup"` sends, and sends to sessions the caller does not own still start a separate turn.

  [#200574](https://github.com/openclaw/openclaw/pull/200574).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops an agent from sending extra closing narration after it already delivered its reply and yielded while earlier subagents are still running.
  [#200655](https://github.com/openclaw/openclaw/pull/200655).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Lets other conversations keep writing between restore batches while a large archived transcript is being restored.
  [#200930](https://github.com/openclaw/openclaw/pull/200930).

  Thanks [@steipete](https://github.com/steipete).
- Adds an opt-in `sessions.steerActive` host RPC to send a literal text correction to an active conversation without starting a new run.
  Off by default; operators must explicitly set `gateway.sessionControl.steeringEnabled: true` to enable it.

  [#202397](https://github.com/openclaw/openclaw/pull/202397).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Starts new sessions immediately from an already-ready template generation for their accepted commit instead of waiting behind a background refresh for a newer commit.
  [#202960](https://github.com/openclaw/openclaw/pull/202960).

  Thanks [@steipete](https://github.com/steipete).
- Records supervised child `sessions_send` progress messages directly in the parent transcript instead of starting a hidden parent model turn for each update.
  If the parent is mid-turn, the message still steers into the active run; otherwise the parent reads it on its next turn.

  [#204167](https://github.com/openclaw/openclaw/pull/204167).

  Thanks [@obviyus](https://github.com/obviyus).
- Notifies the parent agent when pressing Stop cancels running subagents so the agent knows not to wait for results or restart the work unless you ask.
  [#205641](https://github.com/openclaw/openclaw/pull/205641).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Shows separate recorded status and live activity lines in `/subagents info <runId>` so you can tell when a running worker is waiting for approval or no longer observable.
  [#207583](https://github.com/openclaw/openclaw/pull/207583).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes `/subagents info` and `/subagents log` rejecting the original spawn ID or current run ID for a subagent that yielded and resumed under a new run ID.
  [#208254](https://github.com/openclaw/openclaw/pull/208254).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Updates session-key Stop requests from clients such as TUI Escape, Wear, and Workboard cards to cancel subagents started by the stopped turn instead of leaving them running.
  [#208578](https://github.com/openclaw/openclaw/pull/208578).

  Thanks [@obviyus](https://github.com/obviyus).
- Guides agents to try supported recovery and finish independent work when a tool fails to start, reserving manual user handoffs for steps only a human can perform.
  [`d7edf72592`](https://github.com/openclaw/openclaw/commit/d7edf72592d2448bf7135a72d00241a54ee848d8).

  Thanks [@VACInc](https://github.com/VACInc).




#### Other Bug Fixes

Targeted fixes for subagent result delivery, Gateway restarts, managed worktrees, Code Mode execution, and CLI stability.



##### CLI, TUI, and platform fixes


- Stops respawned CLI child processes from staying alive as orphans when their launcher disconnects before startup finishes installing the parent watcher.
  [#189915](https://github.com/openclaw/openclaw/pull/189915).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw tui` truncating replies longer than 8,000 characters when reopening a session, loading the full stored reply just like the Control UI.
  [#200455](https://github.com/openclaw/openclaw/pull/200455).

  Thanks [@woodmanlegion](https://github.com/woodmanlegion).
- Fixes source CLI CPU profiling overwriting the main process profile during startup respawns by writing distinct per-process profiles under an `openclaw-<command>/` subdirectory.
  [#200499](https://github.com/openclaw/openclaw/pull/200499).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw agent exec --config-override` failing when runtime config includes models with `compat.cachesInstructions`.
  [#202359](https://github.com/openclaw/openclaw/pull/202359).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw config unset` failing to remove sections that have default lists while the Gateway is running.
  [#203235](https://github.com/openclaw/openclaw/pull/203235).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes fast status config checks rejecting valid configurations that rely on the implicit `main` agent roster without an explicit `agents.entries` section.
  [#203520](https://github.com/openclaw/openclaw/pull/203520).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw gateway status`, `openclaw update status`, and update self-checks reporting valid configs without `agents.entries` as invalid.
  [#203583](https://github.com/openclaw/openclaw/pull/203583).

  Thanks [@steipete](https://github.com/steipete).
- Updates `@openclaw/fs-safe` to 0.28.2 to remove the separate Windows Visual C++ Redistributable prerequisite, fix long Windows temporary paths and chunked archive decoding, and restore WSL DrvFS rename recovery.
  [#203860](https://github.com/openclaw/openclaw/pull/203860).

  Thanks [@steipete](https://github.com/steipete).
- Rounds equivalent decimal and composite CLI durations consistently to the same millisecond cutoff across units such as seconds and milliseconds.
  [#205216](https://github.com/openclaw/openclaw/pull/205216).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves the final PCM sample when resampling voice audio across exact output sample-period boundaries in both whole-buffer and streaming paths.
  [#205237](https://github.com/openclaw/openclaw/pull/205237).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes the terminal UI re-displaying old run-error notices at the bottom of the screen after every Gateway restart or reconnect.
  [#205555](https://github.com/openclaw/openclaw/pull/205555).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes repeated in-process CLI command runs stacking duplicate process failure listeners and retaining references to earlier command arguments.
  [#205732](https://github.com/openclaw/openclaw/pull/205732).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw agent --local` printing a spurious CLI cleanup error after a successful local session command.
  [#205989](https://github.com/openclaw/openclaw/pull/205989).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `openclaw agent --local` intermittently exiting with a database maintenance resource admission error after already printing a valid answer.
  [#206628](https://github.com/openclaw/openclaw/pull/206628).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps local databases open in one-shot commands like `openclaw agent --local`, `agent exec`, and `templates add` until admitted detached work such as subagent completions settles.
  The CLI shows a waiting notice while background tasks finish and lets you press Ctrl-C to stop waiting.

  [#207510](https://github.com/openclaw/openclaw/pull/207510).

  Thanks [@obviyus](https://github.com/obviyus).
- Ensures `openclaw agents add --non-interactive --json` finishes SQLite worker shutdown cleanly and prints the created agent ID instead of exiting with empty output.
  [#207926](https://github.com/openclaw/openclaw/pull/207926).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `openclaw agent --local` exiting without making a model request or showing an error when the session key contains uppercase letters such as Slack channel IDs or mixed-case DM names.
  [#208435](https://github.com/openclaw/openclaw/pull/208435).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `openclaw agent --json` through the Gateway exiting early when an agent yields to a subagent, so scripts wait for the resumed follow-up before exiting.
  If the follow-up fails, aborts, or times out, `--json` now writes a failure envelope and exits nonzero.

  [#208755](https://github.com/openclaw/openclaw/pull/208755).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes pressing Return on a `/btw` side question in the terminal UI clearing the editor when the Gateway is disconnected.
  The unsent question now stays in the editor so you can press Return once after reconnecting.

  [#209305](https://github.com/openclaw/openclaw/pull/209305).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes CLI commands such as Telegram and Discord onboarding hanging after finishing their turn instead of exiting.
  Prepared model inspections and harness shutdown claims are now released before retiring the root channel plugin registry.

  [`10fdd53650`](https://github.com/openclaw/openclaw/commit/10fdd536506cbfd49d6bfc163c12c2728147dff8).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Retires the activated plugin registry before one-shot CLI commands exit so plugin sources and native workers do not stay alive after a command finishes.
  [`b5f4e6cd35`](https://github.com/openclaw/openclaw/commit/b5f4e6cd3519e710e0a19b284d0c1f601f72f779).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes CLI channel capability checks and diagnostics hanging or exiting with code 13 when a plugin inspection callback never settles, letting the command report a timeout and exit cleanly.
  A late callback can still resume in the background, but it cannot start new managed plugin work after the deadline expires.

  [`c1e56cc868`](https://github.com/openclaw/openclaw/commit/c1e56cc868d9cc946331ad6222d125d431b93a0c).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Code Mode, tools, and background commands


- Fixes the `read` tool rejecting valid calls when a model explicitly passes `optional: false`.
  [#189494](https://github.com/openclaw/openclaw/pull/189494).

  Thanks [@wr-web](https://github.com/wr-web).
- Fixes quoted scalar tool arguments being rejected on `dispatch_action`, Code Mode, and Codex dynamic tools by applying the same coercion used for direct tool calls.
  [#193200](https://github.com/openclaw/openclaw/pull/193200).

  Thanks [@ayaangazali](https://github.com/ayaangazali).
- Fixes short-lived helper processes and yielded commands counting toward the 16-per-session background service limit and blocking new `background` services from starting.
  [#200268](https://github.com/openclaw/openclaw/pull/200268).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes background services handed off by an agent losing their connection with `ECONNRESET` as soon as they write another log line after the originating command completes.
  [#200412](https://github.com/openclaw/openclaw/pull/200412).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes timed-out worker Code Mode requests leaving remote Gateway tools running in the background by forwarding cancellation promptly when the response is abandoned.
  [#200647](https://github.com/openclaw/openclaw/pull/200647).

  Thanks [@steipete](https://github.com/steipete).
- Fixes long silent sandboxed Code Mode commands being aborted early by the 15-minute reply watchdog before reaching their own timeout.
  [#200670](https://github.com/openclaw/openclaw/pull/200670).

  Thanks [@steipete](https://github.com/steipete).
- Fixes resumed Code Mode collector calls losing their replay identity when tool arguments go through type coercion.
  [#200679](https://github.com/openclaw/openclaw/pull/200679).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Adds a 10-minute catchable timeout to stalled direct `github_publish` requests inside Code Mode so they no longer hang the turn until the watchdog kills it.
  [#200927](https://github.com/openclaw/openclaw/pull/200927).

  Thanks [@steipete](https://github.com/steipete).
- Fixes background `exec` commands started with `notifyOnExit` losing their completion wake after a Gateway restart when the chat's transcript was edited, rewound, or compacted in the meantime.
  [#201067](https://github.com/openclaw/openclaw/pull/201067).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes Tool Search cutting off long web pages and paged MCP results at 20,000 characters or returning a continuation cursor for a truncated page.
  Network-backed Tool Search results now use the active model's full tool-result budget and omit oversized payloads instead of skipping unread lines.

  [#201487](https://github.com/openclaw/openclaw/pull/201487).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes structured Tool Search mode returning only a not-found error when a model calls a deferred tool directly, instead telling it to call `dispatch_action` with `id` and `args`.
  [#201488](https://github.com/openclaw/openclaw/pull/201488).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `agent.wait` dropping the host warning to check what already happened when a tool action finished but the agent failed to send a final reply.
  [#201523](https://github.com/openclaw/openclaw/pull/201523).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes fresh Code Mode and automation trigger workers running out of their 64 MiB heap after read-only database workers retire.
  [#201547](https://github.com/openclaw/openclaw/pull/201547).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes foreground `exec` calls in Code Mode trimming leading and trailing whitespace from successful command output, keeping unified diffs and whitespace-sensitive output intact.
  [#202177](https://github.com/openclaw/openclaw/pull/202177).

  Thanks [@sasan1200](https://github.com/sasan1200).
- Removes the 64 KiB cap on converting stringified object and array tool arguments and includes the JSON parse error when a malformed stringified argument is rejected so the model can fix its next call.
  [#202272](https://github.com/openclaw/openclaw/pull/202272).

  Thanks [@jalehman](https://github.com/jalehman).
- Allows already-started agent tool calls to finish if permissions change or reload mid-call, applying the new permissions to subsequent requests while keeping Stop active.
  [#203487](https://github.com/openclaw/openclaw/pull/203487).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops chat from showing a false yielded without a continuation source notice when a background command is armed to wake and resume the chat.
  [#203554](https://github.com/openclaw/openclaw/pull/203554).

  Thanks [@VACInc](https://github.com/VACInc).
- Checks exec approval policy once at commit so an already-admitted command finishes even if policy changes before the process spawns.
  [#203572](https://github.com/openclaw/openclaw/pull/203572).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes progress refresh stalling while the assistant polls a running background command.
  [#203580](https://github.com/openclaw/openclaw/pull/203580).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes background command completions never waking incognito chats and stops storage failures from silently dropping finished command results.
  [#204532](https://github.com/openclaw/openclaw/pull/204532).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `exec` losing the timeout notice and reporting only a cleanup error when a timed-out command also misses its cleanup deadline.
  [#205646](https://github.com/openclaw/openclaw/pull/205646).

  Thanks [@stealthybear](https://github.com/stealthybear).
- Fixes the directory-watch helper staying alive after its last watch fails, so the unused helper exits automatically while other active watches keep receiving events.
  [#205810](https://github.com/openclaw/openclaw/pull/205810).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes `exec` killing multi-process commands such as headless Chromium prematurely under the host memory budget by counting shared memory pages proportionally instead of once per process.
  [#206396](https://github.com/openclaw/openclaw/pull/206396).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes repeatable polling tools such as `agents_wait` and `subagents` hitting the tool repeat limit under Tool Search by keeping them directly visible so their repeat exemption applies.
  [#206801](https://github.com/openclaw/openclaw/pull/206801).

  Thanks [@obviyus](https://github.com/obviyus).
- Tracks `dispatch_action` failures by the resolved target tool so a later unrelated dispatched call no longer masks an unresolved failure.
  [#207541](https://github.com/openclaw/openclaw/pull/207541).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `oc-path` commands such as `resolve`, `find`, and `set` parsing JSON files as Markdown when given an extensionless address alongside `--file`.
  [#208516](https://github.com/openclaw/openclaw/pull/208516).

  Thanks [@LinzeShi](https://github.com/LinzeShi).
- Fixes polling a finished background command after an interrupted poll missing its final unread output.
  The first poll after exit now returns all retained unread output in order without letting heavy stdout evict stderr warnings.

  [#209321](https://github.com/openclaw/openclaw/pull/209321).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes the 15-minute quiet-tool watchdog aborting active replies while a long-running embedded tool is still sending progress updates.
  Tools that stop reporting progress still hit the existing quiet-tool timeout.

  [#209325](https://github.com/openclaw/openclaw/pull/209325).

  Thanks [@VACInc](https://github.com/VACInc).
- Fixes hitting the identical tool-call repeat limit cancelling unrelated tool calls in the same batch.
  Only the repeat-blocked calls are skipped, and the turn stops only if every call in the batch is blocked.

  [`5b65cf1e57`](https://github.com/openclaw/openclaw/commit/5b65cf1e5795973410341dcf37bf420520798a78).

  Thanks [@VACInc](https://github.com/VACInc) and [@RomneyDa](https://github.com/RomneyDa).



##### Database and storage


- Fixes standalone agent database preparation failing when another first-open caller holds the initial creation reference.
  [#201272](https://github.com/openclaw/openclaw/pull/201272).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes nested SQLite page reclamation deadlocking behind the foreground writer that requested it.
  [#201557](https://github.com/openclaw/openclaw/pull/201557).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Keeps SQLite write and schema receipts stable during read-only prepared queries when trailing ignored SQL text follows the first statement.
  [#203850](https://github.com/openclaw/openclaw/pull/203850).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Preserves retryable maintenance contention errors across state worker replies so temporary offline maintenance refusals are not treated as terminal failures.
  [#203902](https://github.com/openclaw/openclaw/pull/203902).

  Thanks [@steipete](https://github.com/steipete).
- Fixes concurrent first chat turns on PostgreSQL failing before reaching the model with a missing schema admission error while another turn initializes search.
  [#204909](https://github.com/openclaw/openclaw/pull/204909).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs) and [@RomneyDa](https://github.com/RomneyDa).



##### Gateway restarts, memory, and reliability


- Fixes configuration changes triggering a burst of GitHub publication refreshes that could exhaust session discovery workers and fail user reads.
  [#195679](https://github.com/openclaw/openclaw/pull/195679).

  Thanks [@ElNeMeR70](https://github.com/ElNeMeR70).
- Defers optional background work on Linux hosts without a container memory cap when available physical memory drops to 20% or below.
  [#200180](https://github.com/openclaw/openclaw/pull/200180).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes an avoidable Gateway event-loop stall during session authentication on slow agent-directory filesystems.
  [#200265](https://github.com/openclaw/openclaw/pull/200265).

  Thanks [@steipete](https://github.com/steipete).
- Fixes delayed uploads over OpenClaw ID tunnels failing when reusing an idle upstream HTTP connection.
  [#200288](https://github.com/openclaw/openclaw/pull/200288).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes long session transcripts blocking the main thread during compaction on Bun and causing the stall watchdog to crash-loop the Gateway.
  [#200718](https://github.com/openclaw/openclaw/pull/200718).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes failed model-stream cleanup after cancellation being misreported as closed instead of uncertain to the owning run.
  [#200915](https://github.com/openclaw/openclaw/pull/200915).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes shell snapshot capture before host commands freezing the Gateway event loop during slow btrfs transactions by creating snapshot directories and files asynchronously.
  [#201037](https://github.com/openclaw/openclaw/pull/201037).

  Thanks [@steipete](https://github.com/steipete).
- Fixes already-admitted personal-profile Gateway requests, such as GitHub options reads, failing mid-flight if the initiating WebSocket disconnects before the request completes.
  [#201083](https://github.com/openclaw/openclaw/pull/201083).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes leaked child processes and zombie accumulation on Linux kernels built without `CONFIG_PROC_CHILDREN` (such as Synology DSM) by falling back to `/proc/*/stat` when per-thread children files are absent.
  [#201086](https://github.com/openclaw/openclaw/pull/201086).

  Thanks [@ruel225](https://github.com/ruel225).
- Keeps an operator's admitted role, scopes, and model ceiling fixed for the duration of an in-flight turn so role edits or socket disconnects do not abort running work.
  [#201334](https://github.com/openclaw/openclaw/pull/201334).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `agent.wait` timing out after a Gateway restart even when the awaited chat turn had already completed and saved its result.
  [#201418](https://github.com/openclaw/openclaw/pull/201418).

  Thanks [@Kimiyu-186](https://github.com/Kimiyu-186).
- Fixes resumed parent sessions waiting until their stall watchdog fires when collecting child subagents that were stopped by a Gateway restart.
  [#201460](https://github.com/openclaw/openclaw/pull/201460).

  Thanks [@steipete](https://github.com/steipete).
- Fixes Gateway startup rejecting reads when transient schema ownership arrives after host admission, and preserves native registry inspection failure reasons.
  [#201482](https://github.com/openclaw/openclaw/pull/201482).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes long-running Gateways retaining PR lookup state in memory after sessions are retired or unsubscribed.
  [#201533](https://github.com/openclaw/openclaw/pull/201533).

  Thanks [@steipete](https://github.com/steipete).
- Fixes Gateway restarts repeatedly retrying obsolete recovery markers on old sessions whose transcripts are in cold storage.
  [#201534](https://github.com/openclaw/openclaw/pull/201534).

  Thanks [@steipete](https://github.com/steipete).
- Fixes Gateway restarts silently dropping outcomes for completion-required subagents and allows transient direct-completion failures to retry before consumption.
  Requesters now receive the interrupted child's Gateway stopped outcome after startup.

  [#201544](https://github.com/openclaw/openclaw/pull/201544).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `chat.metadata` and passive `models.list` reads returning an unclassified error during Gateway startup instead of a retryable unavailable response.
  [#201569](https://github.com/openclaw/openclaw/pull/201569).

  Thanks [@steipete](https://github.com/steipete).
- Stops managed-media cleanup from repeatedly re-reading an unavailable session store for every attachment in the same pass.
  [#201630](https://github.com/openclaw/openclaw/pull/201630).

  Thanks [@steipete](https://github.com/steipete).
- Releases invitation-preparation callbacks and their captured input after completed session writes finish.
  [#201685](https://github.com/openclaw/openclaw/pull/201685).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes slow Gateway shutdown steps skipping database close and plugin disposal, which could leave the process hanging until killed and trigger extra startup integrity checks.
  [#201693](https://github.com/openclaw/openclaw/pull/201693).

  Thanks [@steipete](https://github.com/steipete).
- Checks agent runtime authority once at Gateway request start so an already-started request can finish cleanly instead of failing mid-flight or closing the WebSocket connection.
  [#201697](https://github.com/openclaw/openclaw/pull/201697).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes upgrades from earlier Gateways leaving shutdown-interrupted subagent records stuck pending forever instead of delivering their Gateway stopped notice after restart.
  [#201706](https://github.com/openclaw/openclaw/pull/201706).

  Thanks [@steipete](https://github.com/steipete).
- Fixes new user requests in a retained task chat going unanswered after a graceful Gateway restart instead of resuming in that chat.
  [#202567](https://github.com/openclaw/openclaw/pull/202567).

  Thanks [@VACInc](https://github.com/VACInc).
- Keeps session filesystem writes responsive while bulk template and checkout cleanup runs by routing recursive tree removal through the shared native filesystem worker pool.
  [#202874](https://github.com/openclaw/openclaw/pull/202874).

  Thanks [@steipete](https://github.com/steipete).
- Fixes fresh native worker and resource requests failing right after a resource broker loses its IPC connection by selecting a new broker immediately.
  [#203092](https://github.com/openclaw/openclaw/pull/203092).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Checks session mutation authority once at request admission so an in-flight request finishes instead of failing mid-request after a role edit or reconnect.
  [#203488](https://github.com/openclaw/openclaw/pull/203488).

  Thanks [@obviyus](https://github.com/obviyus).
- Checks HTTP route authority once at admission so in-flight HTTP requests finish instead of failing partway after a settings save or role edit.
  [#203590](https://github.com/openclaw/openclaw/pull/203590).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves admitted runtime policy, historical inference usage, updater imports during replacement, provider readiness during sign-in recovery, duplicate-free Knowledge receipt replay, and claimed subagent sends across reloads.
  [#203901](https://github.com/openclaw/openclaw/pull/203901).

  Thanks [@vincentkoc](https://github.com/vincentkoc) and [@RomneyDa](https://github.com/RomneyDa).
- Preserves a chat's client capabilities such as Control UI approvals when queued follow-up messages replay after a Gateway restart.
  [#204787](https://github.com/openclaw/openclaw/pull/204787).

  Thanks [@jalehman](https://github.com/jalehman).
- Carries the originating run ID through restart recovery so resumed chats can verify interrupted tool calls against their actual nested scheduler results.
  [#205755](https://github.com/openclaw/openclaw/pull/205755).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes Gateway debug captures stopping before the first channel request when startup maintenance retires the capture database handle.
  [#208056](https://github.com/openclaw/openclaw/pull/208056).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `models.list` and other read requests failing with a profile-changed error whenever an unrelated profile, alias, or role revision updates while a slow read is in flight.
  Read authority is now checked once at admission, while write mutations still verify authority at commit time.

  [#209468](https://github.com/openclaw/openclaw/pull/209468).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes unrelated agent startup notifications clearing initial session routing facts for a bound per-agent database.
  [`51fa68e62b`](https://github.com/openclaw/openclaw/commit/51fa68e62bd1a69087e27ac60a559a6d77f5c573).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes the first reply in a conversation being lost during a Gateway restart race.
  [`52a630f0e1`](https://github.com/openclaw/openclaw/commit/52a630f0e140af996e83de7bf6346c69aa7c4e8d).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Linux foreground Gateway runs losing their installation identity during CLI startup.
  [`9b28201c0e`](https://github.com/openclaw/openclaw/commit/9b28201c0e746aadc13b42d0378638b0762f8ddd).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes Gateway startup failing immediately when another process briefly holds SQLite schema custody instead of waiting for it to finish.
  [`d190933027`](https://github.com/openclaw/openclaw/commit/d1909330276165e41a3fe9f93d6699900c6e66ff).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes startup configuration preflight failing when another process briefly holds SQLite state ownership during cold boot.
  [`d8b551bcd4`](https://github.com/openclaw/openclaw/commit/d8b551bcd4defe3b12bb0e0758ab16a07c05a7c4).

  Thanks [@RomneyDa](https://github.com/RomneyDa), [@jalehman](https://github.com/jalehman), and [@vincentkoc](https://github.com/vincentkoc).



##### Managed worktrees and sandboxes


- Fixes managed worktree cleanup timing out after 120 seconds when removing large partial Git clones with unfetched blobs.
  [#200299](https://github.com/openclaw/openclaw/pull/200299).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `openclaw worktrees gc` and automatic startup worktree cleanup failing with an ambiguous column error on PostgreSQL-backed Gateways.
  [#200317](https://github.com/openclaw/openclaw/pull/200317).

  Thanks [@zhangguiping-xydt](https://github.com/zhangguiping-xydt).
- Fixes slow managed-worktree snapshots, hydration, or cleanup blocking new sessions from reserving available worktree slots, and preserves checkouts when a capacity snapshot fails.
  [#200335](https://github.com/openclaw/openclaw/pull/200335).

  Thanks [@steipete](https://github.com/steipete).
- Fixes GitHub publication source-fence writes on Bun occasionally committing after their preparation budget expired due to mismatched worker monotonic clocks.
  [#200518](https://github.com/openclaw/openclaw/pull/200518).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Fixes sandbox tool calls starving behind repeated workspace checkpoints by queuing lease admission in arrival order and reporting a clear timeout or recursive-lease conflict error.
  [#200643](https://github.com/openclaw/openclaw/pull/200643).

  Thanks [@steipete](https://github.com/steipete).
- Fixes sandboxed `read`, `edit`, `write`, and `apply_patch` calls hanging behind an orphaned file reservation after a run is stopped.
  [#200669](https://github.com/openclaw/openclaw/pull/200669).

  Thanks [@steipete](https://github.com/steipete).
- Fixes background reviews and plugin forks of sandboxed managed-worktree chats failing with `Local sandbox managed workspace owner changed` before reaching the model.
  [#200800](https://github.com/openclaw/openclaw/pull/200800).

  Thanks [@steipete](https://github.com/steipete).
- Fixes long silent sandbox preparations causing bounded `exec` turns to be aborted at the 900-second quiet window before the command spawns.
  [#200989](https://github.com/openclaw/openclaw/pull/200989).

  Thanks [@steipete](https://github.com/steipete).
- Keeps cancelled Git commands under process custody until cleanup finishes instead of releasing custody early.
  [#201301](https://github.com/openclaw/openclaw/pull/201301).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes idle cleanup expiring recently used session worktrees by refreshing activity timestamps on run boundaries, and stops returning to a removed worktree from recreating an empty directory.
  [#201333](https://github.com/openclaw/openclaw/pull/201333).

  Thanks [@steipete](https://github.com/steipete).
- Fixes overlapping file-tool calls in shared SSH sandboxes failing with tar extraction errors by serializing skills directory refreshes per target.
  [#201807](https://github.com/openclaw/openclaw/pull/201807).

  Thanks [@ngutman](https://github.com/ngutman).
- Fixes idle cleanup removing a completed chat session's worktree minutes after a reply, keeping unarchived sessions' worktrees for the full seven-day idle window.
  [#202204](https://github.com/openclaw/openclaw/pull/202204).

  Thanks [@steipete](https://github.com/steipete).
- Appends the worktree ID to generated managed worktree names so GitHub publication does not collide with previously closed remote branches of the same name.
  [#202231](https://github.com/openclaw/openclaw/pull/202231).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Fixes GitHub publication failing when a managed worktree was created from an abbreviated commit SHA, targeting the repository's default branch instead of looking for a branch named after the short hash.
  [#202232](https://github.com/openclaw/openclaw/pull/202232).

  Thanks [@fuller-stack-dev](https://github.com/fuller-stack-dev).
- Excludes NuGet package caches and Convex backend binaries from sandbox workspace result reconciliation so large re-downloadable caches do not trigger size-limit errors or block cleanup.
  [#202327](https://github.com/openclaw/openclaw/pull/202327).

  Thanks [@steipete](https://github.com/steipete).
- Fixes concurrent managed-worktree creation failing native template clones with `EAGAIN` under load and falling back to slow full Git checkouts.
  [#202525](https://github.com/openclaw/openclaw/pull/202525).

  Thanks [@steipete](https://github.com/steipete).
- Fixes starting a new sidebar chat in a folder that points to a managed clone root opening directly on the shared `main` checkout instead of offering an isolated New worktree.
  [#202792](https://github.com/openclaw/openclaw/pull/202792).

  Thanks [@steipete](https://github.com/steipete).
- Fixes recursive Git wrapper shims exhausting process and memory limits in host, Docker, and Podman agent sandboxes by resolving and baking in the native Git executable path during preparation.
  [#202815](https://github.com/openclaw/openclaw/pull/202815).

  Thanks [@steipete](https://github.com/steipete).
- Fixes subagents spawned with a worktree from a session opened at a registered project folder failing to inherit that repository without explicit `cwd` or `projectId`.
  [#202839](https://github.com/openclaw/openclaw/pull/202839).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Excludes regenerable Android Gradle intermediates, APKs, and app bundles from cloud workspace results so builds larger than 64 MiB no longer block source changes from returning.
  [#202881](https://github.com/openclaw/openclaw/pull/202881).

  Thanks [@steipete](https://github.com/steipete).
- Allows active Git project clones up to 30 minutes and fetches up to 10 minutes before timing out, stops them after two minutes with no output, and reports wall-clock timeouts accurately instead of calling them network failures.
  [#202924](https://github.com/openclaw/openclaw/pull/202924).

  Thanks [@steipete](https://github.com/steipete).
- Excludes regenerable .NET build directories (bin/Debug, bin/Release, obj/Debug, and obj/Release) from cloud workspace results so large NuGet runtimes no longer block source changes from returning.
  [#202929](https://github.com/openclaw/openclaw/pull/202929).

  Thanks [@steipete](https://github.com/steipete).
- Delivers reordered `##` sections in `AGENTS.md` to existing chats on the next turn instead of keeping the old priority order.
  To refresh a chat that already missed an earlier reorder, run `/compact` or `/new` once.

  [#205024](https://github.com/openclaw/openclaw/pull/205024).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Stops one-shot `openclaw agent --local` runs from seeding starter persona files and running `git init` inside your working project directory.
  [#206477](https://github.com/openclaw/openclaw/pull/206477).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes agent shell execution failing before command launch in read-only workspaces by falling back to a private temporary scratch directory when creating `.openclaw/tmp` is denied.
  [#206764](https://github.com/openclaw/openclaw/pull/206764).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes follow-up messages queued while an agent publishes a pull request failing with a message-could-not-be-started error instead of starting their turn.
  [#208556](https://github.com/openclaw/openclaw/pull/208556).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes failed worker Git history exports leaving behind partial temporary pack files at the export path.
  [#208591](https://github.com/openclaw/openclaw/pull/208591).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes session diff checks failing to report removed worktrees before capturing a diff baseline.
  [`3a9fc18438`](https://github.com/openclaw/openclaw/commit/3a9fc184386bda37921227b34621c2c0f84974f1).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes low-space worktree creation waiting on unrelated planning reservations that have no pending writes instead of reporting insufficient disk space promptly.
  [`fa11cdd995`](https://github.com/openclaw/openclaw/commit/fa11cdd995d1fe07451c7a0d74b3ed4979401bf3).



##### Sessions, compaction, and history


- Fixes deletion worker growth when a long-running Gateway deletes sessions across many agent databases by bounding warm reclamation workers to four.
  [#197409](https://github.com/openclaw/openclaw/pull/197409).

  Thanks [@1052326311](https://github.com/1052326311).
- Shortens SQLite writer locks during background cold transcript archival so queued transcript appends are not blocked while large sessions archive.
  [#200076](https://github.com/openclaw/openclaw/pull/200076).

  Thanks [@steipete](https://github.com/steipete).
- Fixes queued Control UI messages being rejected as switched branches after a turn finishes, stops `sessions_send` from failing after task runs or compaction, and cleans up queued outbound replies when a chat is deleted.
  [#200191](https://github.com/openclaw/openclaw/pull/200191).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes a fresh agent failing to create its first session after an earlier read found no existing agent database.
  [#200306](https://github.com/openclaw/openclaw/pull/200306).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes typed `/stop` commands being refused with an active-branch error before history finishes loading and stops held `sessions_send` calls from failing after target compaction.
  [#200326](https://github.com/openclaw/openclaw/pull/200326).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes agent session searches stalling on large conversation histories by querying the full-text index directly instead of paging through the entire session inventory first.
  [#200355](https://github.com/openclaw/openclaw/pull/200355).

  Thanks [@steipete](https://github.com/steipete).
- Fixes archived transcript usage reads selecting the wrong agent's transcript when a saved path contains an indirect symlink with `..` segments.
  [#200505](https://github.com/openclaw/openclaw/pull/200505).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes re-adding a deleted template agent under the same agent ID failing until the Gateway is restarted.
  [#200628](https://github.com/openclaw/openclaw/pull/200628).

  Thanks [@DonnieFi](https://github.com/DonnieFi) and [@Patrick-Erichsen](https://github.com/Patrick-Erichsen).
- Fixes agents ignoring an optional phone notification (`NO_REPLY`) in WebChat from being treated as an empty response and triggering fallback to a paid model.
  [#200741](https://github.com/openclaw/openclaw/pull/200741).

  Thanks [@vaibhav375](https://github.com/vaibhav375).
- Fixes resuming conversations with large gaps in their stored transcript sequence failing on the embedded runtime with `Session entry changed during read`.
  [#200793](https://github.com/openclaw/openclaw/pull/200793).

  Thanks [@VACInc](https://github.com/VACInc).
- Stops background transcript-facts coverage probes from holding the SQLite writer and delaying new conversation appends.
  [#200794](https://github.com/openclaw/openclaw/pull/200794).

  Thanks [@steipete](https://github.com/steipete).
- Fixes the first message in a fresh chat failing with an unavailable session-facts error when background model catalog loading creates the agent database at the same time.
  [#201127](https://github.com/openclaw/openclaw/pull/201127).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Fixes replaying a cancelled queued steer message returning inconsistent abort or failure responses while its cancellation receipt is still being written.
  [#201399](https://github.com/openclaw/openclaw/pull/201399).

  Thanks [@steipete](https://github.com/steipete).
- Fixes persisted user requests failing during replay preparation when another writer appends transcript metadata between selection and admission.
  [#201477](https://github.com/openclaw/openclaw/pull/201477).

  Thanks [@steipete](https://github.com/steipete).
- Fixes active ACP replies such as Codex runs timing out and disappearing after six minutes while tools are still returning results.
  [#202276](https://github.com/openclaw/openclaw/pull/202276).

  Thanks [@vsgik](https://github.com/vsgik).
- Fixes reports from independent sessions created with `sessions_create` and the replies they trigger disappearing from chat history.
  [#202343](https://github.com/openclaw/openclaw/pull/202343).

  Thanks [@jalehman](https://github.com/jalehman).
- Updates session-sharing denial notices after an uncertain write so affected users are told to restart the Gateway instead of retrying.
  [#202396](https://github.com/openclaw/openclaw/pull/202396).

  Thanks [@chelsealong](https://github.com/chelsealong).
- Stops provenance-only transcript metadata updates from triggering false prompt-cache history-rewrite warnings.
  [#202398](https://github.com/openclaw/openclaw/pull/202398).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Stops counting internal custom state entries such as saved system-prompt checkpoints toward active transcript bytes so chats with large tool surfaces no longer trigger premature compaction and persistent bounded-context notices.
  [#203008](https://github.com/openclaw/openclaw/pull/203008).

  Thanks [@obviyus](https://github.com/obviyus) and [@garrytan](https://github.com/garrytan).
- Fixes agent deletion getting stuck with cleanup pending when a personal dashboard pin changes while deletion cleanup is being prepared.
  [#203076](https://github.com/openclaw/openclaw/pull/203076).

  Thanks [@vincentkoc](https://github.com/vincentkoc) and [@RomneyDa](https://github.com/RomneyDa).
- Keeps full tool outputs and nested Code Mode tool calls intact in `openclaw sessions export-trajectory` exports while continuing to redact credentials, secrets, and inline media bytes.
  [#203427](https://github.com/openclaw/openclaw/pull/203427).

  Thanks [@obviyus](https://github.com/obviyus).
- Prevents a single message larger than the 8 MiB display page limit from making a conversation unreadable by returning an oversized-message placeholder while keeping surrounding history scrollable.
  [#203444](https://github.com/openclaw/openclaw/pull/203444).

  Thanks [@potterdigital](https://github.com/potterdigital).
- Fixes forking large local conversations exhausting the database worker before the fork completes.
  [#203595](https://github.com/openclaw/openclaw/pull/203595).

  Thanks [@Blooshoo](https://github.com/Blooshoo).
- Fixes a chat follow-up failing when a GitHub publication confirmation from the previous turn arrives as the follow-up starts.
  [#203621](https://github.com/openclaw/openclaw/pull/203621).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Clears the stale degraded-history warning in `/status` when you rewind or switch branches to a transcript path with no lossy compaction.
  [#204179](https://github.com/openclaw/openclaw/pull/204179).

  Thanks [@qijiale1](https://github.com/qijiale1).
- Fixes replies failing on the `global` session with an RPC error after prompt-cache prewarm tracking was added.
  [#204335](https://github.com/openclaw/openclaw/pull/204335).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes hourly managed-media cleanup deleting image attachments still referenced in `global` session history when a raw global session and a scoped agent global session coexist.
  [#205249](https://github.com/openclaw/openclaw/pull/205249).

  Thanks [@steipete](https://github.com/steipete).
- Fixes `sessions_history` falsely reporting `truncated` and `contentTruncated` for intact replies when only usage or cost metadata was stripped.
  [#205335](https://github.com/openclaw/openclaw/pull/205335).

  Thanks [@ericcurtin](https://github.com/ericcurtin).
- Fixes conversation compaction turning already-settled user approvals into open verification TODOs that could stall unattended follow-up runs.
  [#205584](https://github.com/openclaw/openclaw/pull/205584).

  Thanks [@hannesrudolph](https://github.com/hannesrudolph).
- Fixes long sessions timing out on the reply watchdog before the reply model runs by counting streaming memory-flush output as progress and letting a silent flush fail open.
  [#205687](https://github.com/openclaw/openclaw/pull/205687).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Keeps cancelled queued request text, file paths, and attachment references out of agent session history previews while leaving cancelled messages inspectable in the Control UI.
  [#205741](https://github.com/openclaw/openclaw/pull/205741).

  Thanks [@vyctorbrzezowski](https://github.com/vyctorbrzezowski).
- Fixes large sessions failing manual or automatic compaction with worker capacity or 60-second timeout errors by charging serialized byte size accurately and honoring `agents.defaults.compaction.timeoutSeconds`.
  [#205783](https://github.com/openclaw/openclaw/pull/205783).

  Thanks [@jredbeard](https://github.com/jredbeard).
- Fixes a `sessions_send` recipient returning `NO_REPLY` failing as an empty response on the Claude CLI runtime and triggering unnecessary model fallbacks.
  [#206058](https://github.com/openclaw/openclaw/pull/206058).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes an agent run ending early and leaving your first message unanswered when you send a second message mid-task and the agent answers the second one via the message tool.
  [#206412](https://github.com/openclaw/openclaw/pull/206412).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes long sessions compacting early or rejecting prompts with false context-overflow prechecks after an OpenAI Responses or Anthropic server compaction checkpoint.
  [#206918](https://github.com/openclaw/openclaw/pull/206918).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `/status` resetting the compaction count to zero after rewinding or switching chat branches, and repairs missing counts from earlier upgrades during startup maintenance.
  [#207046](https://github.com/openclaw/openclaw/pull/207046).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes Gateway clients silently falling behind on session updates when transcript publication fails, now invalidating session history so subscribers resync.
  [#208051](https://github.com/openclaw/openclaw/pull/208051).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes forking a brand-new conversation before its first reply dropping the initial user message from the forked chat.
  [#208100](https://github.com/openclaw/openclaw/pull/208100).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes running a one-shot command such as `openclaw agent --local` or `agent exec` in a non-empty workspace blocking the first persistent conversation there for 24 hours with a vanished-workspace error.
  [#208502](https://github.com/openclaw/openclaw/pull/208502).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes stopped replies losing already-streamed partial text on cascaded subagent stops, `sessions.reset`, and other cancellation paths by saving partial output through the run's own producer.
  [#208561](https://github.com/openclaw/openclaw/pull/208561).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes rewinding a message failing with an inactive-branch error right after switching back to a chat branch while an older history-index rebuild is running.
  Messages on genuinely inactive branches remain ineligible for rewind.

  [#208684](https://github.com/openclaw/openclaw/pull/208684).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes listing artifacts in an incognito chat failing with an unavailable error after any message exceeds 8 MiB, while attachments inside that oversized message itself remain unrecoverable.
  Attachments from surrounding messages stay accessible without restarting the Gateway.

  [#209095](https://github.com/openclaw/openclaw/pull/209095).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes subscribed session lists going stale when presenting a newly updated session row fails while a worker temporarily fences inventory reads.
  Clients now receive a scoped refresh signal so they can reload current session state.

  [#209545](https://github.com/openclaw/openclaw/pull/209545).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes replayed worker turns losing the original user message timestamp during persistence.
  [`313ddb6478`](https://github.com/openclaw/openclaw/commit/313ddb64781c6f71330465017f8a1eac9d5bde8f).

  Thanks [@RomneyDa](https://github.com/RomneyDa) and [@vincentkoc](https://github.com/vincentkoc).
- Keeps complete reply fragments intact when paging through session history with cursors across transcripts and indexed CLI imports.
  Oversized minimum windows retain explicit omission markers rather than dropping surrounding entries.

  [`9e6363df98`](https://github.com/openclaw/openclaw/commit/9e6363df989843bed46d31952106e6eff1cd8c25).

  Thanks [@VACInc](https://github.com/VACInc) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes request-boundary compaction double-counting the previous turn's system prompt when restoring a text checkpoint.
  [`b7b7e01048`](https://github.com/openclaw/openclaw/commit/b7b7e010482d66b669f78dac1e370a769d556ba7).

  Thanks [@RomneyDa](https://github.com/RomneyDa).



##### Subagents and delegation


- Fixes queued `sessions_send` messages failing during preflight compaction after the sending agent's turn has already finished.
  [#177296](https://github.com/openclaw/openclaw/pull/177296).

  Thanks [@johan-eilertsen](https://github.com/johan-eilertsen).
- Fixes subagents waiting in `sessions_yield` losing completed child results when another follow-up or run turnover happens in the same session.
  [#195275](https://github.com/openclaw/openclaw/pull/195275).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes completed coordinator turns retaining excess memory while following up with long-running child sessions.
  [#197137](https://github.com/openclaw/openclaw/pull/197137).

  Thanks [@jalehman](https://github.com/jalehman).
- Fixes subagent completions that were already committed to the parent transcript being marked as permanently failed when the follow-up model call errors.
  [#200249](https://github.com/openclaw/openclaw/pull/200249).

  Thanks [@obviyus](https://github.com/obviyus).
- Resumes accepted subagent answers automatically after a Gateway restart if the parent had accepted the completion before finishing its reply.
  [#200279](https://github.com/openclaw/openclaw/pull/200279).

  Thanks [@steipete](https://github.com/steipete).
- Fixes Stop failing with a lifecycle-persistence error when a subagent run retires while its browser-cleanup claim is still waiting to persist.
  [#200436](https://github.com/openclaw/openclaw/pull/200436).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes yielded subagent pause notices getting stuck in a repeating warning loop after a sibling subagent resumes.
  [#200581](https://github.com/openclaw/openclaw/pull/200581).

  Thanks [@steipete](https://github.com/steipete).
- Fixes finished subagent results being lost during temporary access-policy outages or steering races, and posts a visible failure notice in chat if a suspended required result expires after seven days.
  [#200649](https://github.com/openclaw/openclaw/pull/200649).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes finished subagent results being dropped after completion due to stale session store-path checks or operator authority mismatches.
  [#200760](https://github.com/openclaw/openclaw/pull/200760).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes subagents interrupted by an unexpected Gateway crash remaining stuck as unended after restart so their requester receives a failure instead of waiting indefinitely.
  [#200807](https://github.com/openclaw/openclaw/pull/200807).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes idle requesters losing finished subagent results after a Gateway restart when a restored settle attempt loses ownership.
  [#200823](https://github.com/openclaw/openclaw/pull/200823).

  Thanks [@steipete](https://github.com/steipete).
- Fixes completed subagent results disappearing when children from separate requester turns finish together or when a preparation failure or restart notice retires an owed result.
  [#200873](https://github.com/openclaw/openclaw/pull/200873).

  Thanks [@steipete](https://github.com/steipete).
- Stops completed subagent results from retrying indefinitely when their requester session belongs to a removed managed worktree.
  [#200918](https://github.com/openclaw/openclaw/pull/200918).

  Thanks [@steipete](https://github.com/steipete).
- Resumes interrupted requester turns after a Gateway restart when a subagent result was already read but the final reply had not been sent.
  [#200924](https://github.com/openclaw/openclaw/pull/200924).

  Thanks [@steipete](https://github.com/steipete).
- Fixes finished subagent results staying stuck pending when sibling subagents in the same yielded batch are paused waiting for messages.
  [#200967](https://github.com/openclaw/openclaw/pull/200967).

  Thanks [@steipete](https://github.com/steipete).
- Stops disconnected native-resource brokers from briefly accepting new resource claims while failure diagnosis is still running.
  [#201106](https://github.com/openclaw/openclaw/pull/201106).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops leftover background processes and services when a hidden subagent finishes, fails, times out, or is stopped, and clears the parent chat's stuck sidebar spinner. Archiving a chat now stops its leftover processes as well.
  [#201157](https://github.com/openclaw/openclaw/pull/201157).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes `sessions_send` blocking a turn indefinitely before its reply wait when sending to a busy child session.
  Admission and transcript acknowledgment now share a fixed 30-second ceiling before the normal `timeoutSeconds` reply wait begins.

  [#201373](https://github.com/openclaw/openclaw/pull/201373).

  Thanks [@steipete](https://github.com/steipete).
- Fixes one child subagent without a live Gateway binding causing a yielded parent session to drop sibling completion results in the same batch.
  Bound children now deliver independently, and retired unbound children leave a visible notice directing you to inspect their saved results.

  [#201563](https://github.com/openclaw/openclaw/pull/201563).

  Thanks [@steipete](https://github.com/steipete).
- Fixes agent and subagent retries losing the opening task request when tool results exceed the history byte cap and a transient provider error reloads history mid-turn.
  [#201636](https://github.com/openclaw/openclaw/pull/201636).

  Thanks [@obviyus](https://github.com/obviyus).
- Preserves the original exception, error code, cause, or exit status when an active native worker task fails instead of reporting only that the task channel closed.
  [#202029](https://github.com/openclaw/openclaw/pull/202029).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes `sessions_send` timing out after 30 seconds when a parent agent messages a busy child during a long tool call, returning an accepted steering receipt immediately while still delivering the message at the child's next step.
  [#202139](https://github.com/openclaw/openclaw/pull/202139).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes background workers starting idle garbage collection and cache flushing before queued resource cleanup finishes.
  [#202224](https://github.com/openclaw/openclaw/pull/202224).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Settles yielded child conversations that have no remaining continuation during normal Gateway maintenance instead of leaving them waiting indefinitely until restart.
  [#202338](https://github.com/openclaw/openclaw/pull/202338).

  Thanks [@steipete](https://github.com/steipete).
- Fixes child session completions stalling behind a restarted parent that is still preparing its backend, delivering the result as soon as the parent backend is ready.
  [#202420](https://github.com/openclaw/openclaw/pull/202420).

  Thanks [@steipete](https://github.com/steipete).
- Fixes direct WebChat messages in kept child sessions returning no visible outcome when the model stops with empty content after tool results.
  [#202423](https://github.com/openclaw/openclaw/pull/202423).

  Thanks [@steipete](https://github.com/steipete).
- Fixes parent agents receiving a subagent's model-switch notice instead of its actual answer when a model-fallback notice is saved after the reply.
  [#202540](https://github.com/openclaw/openclaw/pull/202540).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes interrupted subagent results disappearing after a Gateway restart when the requester yields or aborts before showing them, and identifies the interrupted child in failure notices.
  [#202592](https://github.com/openclaw/openclaw/pull/202592).

  Thanks [@steipete](https://github.com/steipete).
- Fixes child follow-up results failing with an authority error after the requesting session advances its lifecycle revision.
  [#202647](https://github.com/openclaw/openclaw/pull/202647).

  Thanks [@steipete](https://github.com/steipete).
- Includes saved public child answers in subagent completion failure and expiry notices so requesters can recover completed work even when normal announcement delivery fails.
  [#202664](https://github.com/openclaw/openclaw/pull/202664).

  Thanks [@steipete](https://github.com/steipete).
- Fixes completed background child answers being silently dropped when a source-lifecycle change blocks the normal completion turn, now delivering the saved public answer in a failure notice.
  [#202708](https://github.com/openclaw/openclaw/pull/202708).

  Thanks [@steipete](https://github.com/steipete).
- Fixes pending subagent completions interrupted by a Gateway restart being silently discarded after 30 minutes of requester inactivity, now posting a visible failure notice with the saved public result.
  [#202732](https://github.com/openclaw/openclaw/pull/202732).

  Thanks [@steipete](https://github.com/steipete).
- Delivers finished child subagent results without waiting for an already-delivered older descendant to finish background cleanup.
  [#203102](https://github.com/openclaw/openclaw/pull/203102).

  Thanks [@steipete](https://github.com/steipete).
- Fixes background command exit wakes failing with a stale workspace error after a worktree session yields on its first turn.
  [#203113](https://github.com/openclaw/openclaw/pull/203113).

  Thanks [@obviyus](https://github.com/obviyus).
- Keeps completed subagent results pending for delivery after startup when a Gateway restart interrupts delivery to the requester.
  [#203132](https://github.com/openclaw/openclaw/pull/203132).

  Thanks [@steipete](https://github.com/steipete).
- Preserves completed subagent results queued behind a private requester continuation across a Gateway restart instead of discarding them as cancelled.
  [#203156](https://github.com/openclaw/openclaw/pull/203156).

  Thanks [@steipete](https://github.com/steipete).
- Wakes a yielded parent session as each spawned subagent finishes instead of holding ready results back until every sibling in the batch completes.
  [#203176](https://github.com/openclaw/openclaw/pull/203176).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops completed subagent results from expiring after 30 minutes while their requester session is still actively running.
  [#203198](https://github.com/openclaw/openclaw/pull/203198).

  Thanks [@steipete](https://github.com/steipete).
- Fixes yielded requester sessions failing with a transfer error when previously finished child subagents have already been cleaned up.
  [#203222](https://github.com/openclaw/openclaw/pull/203222).

  Thanks [@steipete](https://github.com/steipete).
- Delivers undelivered subagent completion states into parent history instead of parking, retrying, or showing raw system failure rows in chat.
  The parent model sees the child status and result on its next turn without expiry notices or lifecycle errors.

  [#204178](https://github.com/openclaw/openclaw/pull/204178).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes a finished subagent's result being dropped when you press Stop on the parent turn while the completion is waiting to steer in.
  Undelivered child completions now settle directly into parent history on the first failure without retry loops.

  [#204260](https://github.com/openclaw/openclaw/pull/204260).

  Thanks [@obviyus](https://github.com/obviyus).
- Stops restart recovery from repeatedly retrying and logging subagent completions whose requesting account or grant has permanently ended, settling them once instead.
  [#204609](https://github.com/openclaw/openclaw/pull/204609).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes yielded parent sessions timing out while waiting for a batch of child completions when an ended child still has an in-flight per-child delivery attempt.
  [#204751](https://github.com/openclaw/openclaw/pull/204751).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes agents running on a dedicated worker timing out and dropping their Gateway connection when waiting 30 seconds or longer for subagents.
  [#205476](https://github.com/openclaw/openclaw/pull/205476).

  Thanks [@ederign](https://github.com/ederign).
- Fixes dedicated workers reconnecting indefinitely without backoff after repeated short-lived admissions by resetting the retry budget only after a verified Gateway heartbeat.
  [#205828](https://github.com/openclaw/openclaw/pull/205828).

  Thanks [@stevenlee-oai](https://github.com/stevenlee-oai).
- Checks caller authority once when stopping a subagent so an already-admitted Stop finishes instead of aborting work and still returning an ownership error.
  [#205940](https://github.com/openclaw/openclaw/pull/205940).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes sessions running on a worker missing completion messages from sub-sessions started with `sessions_spawn`, so worker parents now receive sub-session results directly like Gateway sessions.
  Multiple sibling results still arrive one per turn on workers until worker-side yield is added.

  [#206132](https://github.com/openclaw/openclaw/pull/206132).

  Thanks [@ederign](https://github.com/ederign).
- Finishes claimed subagent stops even after a session resets, rotates, or is removed while leaving successor runs and replacement-session metadata untouched.
  [#206405](https://github.com/openclaw/openclaw/pull/206405).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes a yielded parent session never receiving a failure notice after a Gateway crash kills a running child subagent.
  [#206437](https://github.com/openclaw/openclaw/pull/206437).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Keeps completed worker run outcomes visible to `subagents wait` by exact run ID even after a follow-up task runs on the same worker.
  [#207134](https://github.com/openclaw/openclaw/pull/207134).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes subagent cancellation silently reporting success when the Gateway has no live controller to interrupt the worker, now returning a warning to verify status and side effects before retrying.
  [#208041](https://github.com/openclaw/openclaw/pull/208041).

  Thanks [@freeqaz-openai](https://github.com/freeqaz-openai).
- Fixes accepted subagent completions failing with a false idempotency conflict when the Gateway restarts before finishing delivery to the requester.
  [#208367](https://github.com/openclaw/openclaw/pull/208367).

  Thanks [@daniel-lxs](https://github.com/daniel-lxs).
- Fixes waiting parent agents, `/subagents info`, and progress views reporting a deliberately stopped subagent as a failed error instead of stopped.
  [#208455](https://github.com/openclaw/openclaw/pull/208455).

  Thanks [@obviyus](https://github.com/obviyus).
- Fixes finished child tasks failing to deliver their results when the parent chat transcript has moved to cold storage.
  The Gateway now restores the archived transcript before recording the child completion once.

  [#208799](https://github.com/openclaw/openclaw/pull/208799).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Fixes a resumed child task rejecting its queued input or leaving an unstarted run open when a separate parent-only report arrives on the same session.
  Canceling or replacing the resumed run still blocks stale executions from writing.

  [#209518](https://github.com/openclaw/openclaw/pull/209518).

  Thanks [@vincentkoc](https://github.com/vincentkoc).
- Stops pending subagent completion replies from publishing after the Gateway begins shutting down.
  [`148190de5e`](https://github.com/openclaw/openclaw/commit/148190de5ef4af0b9e5cada46464dc4cd734ff12).
- Fixes agents overlooking unfinished parts of the original assignment after spawned child runs settle.
  [`2f67fa4557`](https://github.com/openclaw/openclaw/commit/2f67fa45578e9b13dca54cbcd1b63bba0575ef22).

  Thanks [@VACInc](https://github.com/VACInc) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes agents running on a dedicated worker being unable to start child sessions.
  [`333b7b7b7e`](https://github.com/openclaw/openclaw/commit/333b7b7b7e6b4703340effa3cca24e9cb58ef970).

  Thanks [@sallyom](https://github.com/sallyom) and [@RomneyDa](https://github.com/RomneyDa).
- Fixes task answers being lost or overwritten when subagent sessions are reused across tasks.
  [`4521cae72c`](https://github.com/openclaw/openclaw/commit/4521cae72c7a3732d368cdb6c418b35d138be56a).

  Thanks [@RomneyDa](https://github.com/RomneyDa).
- Stops forked subagents from treating accepted in-flight tool spawns as aborted by giving pending tool calls a neutral inherited result.
  [`4ab04213eb`](https://github.com/openclaw/openclaw/commit/4ab04213eb0a9f7b06a975364f284c1e8cc80071).
- Fixes parent sessions losing their original channel requester when a completed subagent or `sessions_send` follow-up resumes the conversation.
  [`97c4d95502`](https://github.com/openclaw/openclaw/commit/97c4d9550208b7bb8a54fb7790b0293f9c676704).

  Thanks [@PollyBot13](https://github.com/PollyBot13), [@jalehman](https://github.com/jalehman), and [@RomneyDa](https://github.com/RomneyDa).
- Stops worker sessions from looping on the `sessions_yield` wait tool when that tool is unavailable in their environment.
  [`fdee12d569`](https://github.com/openclaw/openclaw/commit/fdee12d569eb9a9d40b23ee63b07cc5d9c96e929).

  Thanks [@sallyom](https://github.com/sallyom) and [@RomneyDa](https://github.com/RomneyDa).




