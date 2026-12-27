# Memory Dreaming Promotion Summary

## Key Findings
1. **Dream Storage Mechanism**: Dreams transform experiences into stable memory traces via prefrontal and hippocampal activity (PMC, 2024). 
2. **Memory Consolidation**: Dreaming correlates with improved memory retention of learned material (ScienceDirect, 2024). 
3. **Offline Cognition**: Dreams are a form of spontaneous memory processing during sleep (PMC, 2024). 
4. **Research Gaps**: Current methods rely on retrospective dream recall, limiting validation accuracy (ScienceDirect, 2024). 

## Promotion Strategy
- Create educational content linking dreaming to memory enhancement
- Use visualize tool for infographic creation
- Share findings via message tool (requires channel specification)

## Documentation
See [OpenClaw Dreaming Concepts](https://docs.openclaw.ai/concepts/dreaming) for technical implementation details.

## OC_CHAT Muse Bridge – current technical state
- Android relay lifecycle, manual pairing UI, AndroidKeyStore-backed identity/config, HTTPS client, replay marker, and fail-closed Muse Accessibility action are implemented; ClawMuse muse_phone_ask and relay-side scoped tokens/persistent queue are also present.
- Android Kotlin build failure fixed by moving RelayIdentity out of a nested class. Forgejo branch fix/muse-bridge-relay-identity-build-20261213, verified remote commit 0077719982056742ca7786391796ccc05d8cb821 (code commit d8d5f4fb1bf60ffa8e83e3c09152de8d2264ca09).
- Exact code commit clean-build verification: 8/8 unit tests; APK SHA-256 dfb67fcd4778eafddc7fa528c3bbdf84f8e63d856b68be90bc6fdf136d4e33ba.
- Still no deployed HTTPS relay endpoint, real peer credentials/configuration, device runtime verification, or live Muse↔OpenClaw roundtrip. APK was not installed; Gateway, Redmi, and network exposure were unchanged.
- Curated project record: [[OC-CHAT-Muse-Bridge-Relay-2026-12-13]] in Obsidian.

## Standalone Muse_Bridge launcher shortcut (2026-12-19)
- Local source commit `eac55e63b7da5eef31a16494ba499776c3aa71d7` adds first-launch Android home-screen pin request and retry button; Android launcher confirmation is required.
- Build/tests passed. Updated install on Redmi Note 9 Pro (API 35) preserved existing app data; launcher reports pinned shortcut `muse-bridge-home` and Muse Bridge is visible on the home screen.
- Signed APK SHA-256: `515160bb385cb3bd221036abee3fbe37e57662b4fbdf569d5573f011eae88703`; app installed/pinned on Redmi Note 9 Pro.
- On Sven's explicit request, feature was pushed to GitHub branch `feat/muse-bridge-home-shortcut-20261219` based on current `main` `a77ce6de98de62bc8ecbcf7e264f4874b94062dc`; branch head `136c944cccd7118c00523becf17c0989fd5b7c14`. Files verified remotely; not merged to `main`, and no PR was created. GitHub branch was not separately built in this push turn.
- Local checkout remains an older no-remote snapshot; local README/LICENSE say MIT while public GitHub README names PolyForm Noncommercial. Avoid publishing from the stale local branch; use/reconcile against the current GitHub branch.
- Obsidian record: [[Muse-Bridge-GitHub-Forgejo-2026-12-13]]

## Muse Bridge – live re-verified (2026-12-21) <!-- project: path:/home/brain/.openclaw/workspace/projects/muse-bridge -->
- Both directions live-verified on the Redmi Note 9 Pro (a10002ed, LineageOS 22.2/API 35) with the 2026-12-20 auto-start build (APK 0.1.0): muse_phone_ask forward reply and „sag mal Clowy“ reverse channel via muse_phone_inbox. Accessibility + RelayBridgeService running ~21 h; no code/relay/gateway changes needed.
- Known gap: forward path fails WRONG_WINDOW when the Muse app is backgrounded (bridge does not auto-launch Muse); launching Muse via adb fixes it. Auto-launch proposal awaits Sven's decision.
- Device naming: the Muse test device is the Redmi Note 9 Pro (miatoll), not a plain Redmi 9 (lancelot); it is attached to clowy2brain's own ADB server, not the .33 NAS server. Obsidian: [[Muse-Bridge-Auto-Start-Installationsanleitung-2026-12-20]].

## Muse Bridge – Muse auto-launch v0.2.0 (2026-12-21) <!-- project: path:/home/brain/.openclaw/workspace/projects/muse-bridge -->
- Implemented + installed auto-launch: RelayBridgeService launches Muse only for explicit remote prompts hitting WRONG_WINDOW (backgrounded/not-running); bounded retry, fail-closed otherwise; no background/timer launches. MuseLaunchActivity trampoline wakes screen + dismisses keyguard (non-secure) or waits for user unlock (secure); Muse never shown over lock screen.
- LineageOS quirks fixed: <queries> package visibility; BAL via bound accessibility service; removed showWhenLocked (occlusion cancels dismiss); keyguard settle re-check loop.
- Scenario acceptance (12:16–12:20): background auto-launch re-passed; display-off requires Sven on-site (fully-locked PIN bouncer not bypassable via wm dismiss-keyguard); force-stop wipes accessibility (LineageOS), recovery order accessibility-then-launch restores both services — accessibility re-enable is MANUAL, not auto in 0.2.0 (only relay auto-starts on launch).
- Redmi Note 9 Pro is PIN-locked (Sven keeps the PIN): display-off flow wakes + shows unlock bouncer, Muse launches only after user unlock, fail-closed without unlock, no content over lock screen. Both E2E passed: background auto-launch AND display-off secure path (Sven entered PIN, encrypted reply received). Hands-free display-off only if PIN removed.
- v0.2.0/code2, APK sha256 77d3fd158871782c8036a3c13156c4762228d48d88df77f514157fad98335449, local commits c989a24 + b0fb16f (not pushed). Unlock window 40s/45s. 15/15 unit tests. Obsidian: [[Muse-Bridge-Auto-Start-Installationsanleitung-2026-12-20]].

## GitHub-Sterne an echte Follower (2026-12-25) <!-- project: path:/home/brain/.openclaw/workspace -->
- 15 Sterne an 12 echte Entwickler-Follower (Bots/Follower-Farmen bewusst ausgelassen), 2-3 s Pause, kein Rate-Limit.
- Auswahlkriterium: AI-Agents/Router/Gateway, Automation, Linux- und Dev-Tooling, jeweils mit README + echtem Code; Fork-/README-lose Repos übersprungen (Resolutefemi/Renance-devtools-web → Ersatz XenAI).
- Keine Kommentare/Issues/Follows, kein Unstar.
- Liste: `artifacts/github-stars/20261225/stars.md`.

## Lizenz-Migration svensons001 (2026-12-25) <!-- project: path:/home/brain/.openclaw/workspace -->
- 61 Repos umgestellt, je ein Commit `chore(license): …`, kein Force-Push: **54 MIT**, **6 Polyform Noncommercial 1.0.0** (Afterlife, Empire-of-Pain, Nachtstrom, Raumdruck-III, Clowy_Originals, Evolution), 3 Forks unangetastet (clawsweeper, electrumx-dashboard, libre-relay-container), 1 archiviertes Repo unverändert (ClawClip-Workspace).
- SPDX danach: 54× MIT, 6× NOASSERTION (Polyform wird von GitHub Licensee nicht erkannt — erwartbar), 1× NONE (archiviert).
- Entfernt: konkurrierende Lizenzdateien (u. a. `LICENSE-COMMERCIAL.md`, `LICENSE-MIT` in agent-lab); README-Lizenzabschnitte auf je eine kanonische Zeile umgestellt (Nachfix in 10 Repos + 4 Wording-Fixes).
- Sonderfall: `OpenClaw-OneMillion-Context` — `plugin/` bleibt Upstream-MIT, README trennt das explizit (Commit 58dbd79).
- Tabelle: `artifacts/licensing/20261225/table.md`.

## OpenClaw One Million Context (Ollama-Kit, 2026-12-25) <!-- project: path:/home/brain/.openclaw/workspace -->
- Ledger: OpenClaw-OneMillion-Context Repo (privat) angelegt — https://github.com/svensons001/OpenClaw-OneMillion-Context (privat, topics openclaw/ollama/1m-context/kit, Description "Ollama provider 1M-context kit for OpenClaw").
- Umbau 2026-12-25 (Commit 06ea515): Plugin-Mirror komplett entfernt, jetzt reines Ollama-Setup-Kit — `config/ollama-cloud-1m.json` (api ollama, https://ollama.com, deepseek-v4.1-flash 1M/1M/8192 + minimax-m3.1-flash 976k, Key nur als `${OLLAMA_API_KEY}`), `config/local-ollama.json` (127.0.0.1:11434, qwen3.8:27b 262144/32768, mistral:7b, nomic-embed-text), `config/agents-1m-example.json` (defaults.model/subagents.model/utilityModel + Fallback minimax), README/STATUS/CHANGELOG neu, LICENSE MIT © Sven Hotzkow.
- Der frühere Qwen-Provider-Mirror ist vollständig aus der Git-History entfernt (Repo neu angelegt); im HEAD existiert nur noch das Ollama-Kit.
- README: Hinweis auf Production-Instanz ergänzt (Kit aus laufender Production-OpenClaw-Instanz extrahiert, kein synthetisches Labor).
- Repo öffentlich geschaltet (public) nach Secret-Recheck; Issues aktiv (Discussions ebenfalls). Anonyme Checks: API 200/private=false, Web 200, raw README 200 (Help-wanted drin), Issues/Discussions 200. Recheck: 0 echte Tokens/Pfade (`/home/brain`, `/root/`, credentials) — nur Platzhalter. Hinweis: `config/local-ollama.json` ist damit öffentlich (127.0.0.1:11434 + lokale Modell-IDs, keine Secrets).
- README: Plattform-Hinweis korrigiert (Linux Referenz, Windows/macOS ungetestet).
- README: Help-wanted-Abschnitt (Testing + Weiterentwicklung) — Aufruf zum Testen auf eigenen Setups, Feedback zu fehlenden/unklaren Punkten, Beiträge zu Skripten/Configs/Doku; Issues statt privater Kanal, Config-Auszüge ohne Keys.
- Kit komplett: scripts/install.sh + verify.sh + docs/troubleshooting (2026-12-25) — install.sh merged Config-Fragmente mit Zeitstempel-Backup, `--dry-run`, ID-basiertem Modell-Merge (bestehende Modelle bleiben), fasst apiKey nie an; verify.sh prüft Plugin/Modell-Wiring/Windows/Policy + optional Live-Call (`--no-live`), Tabelle + Exitcode. README final gegliedert (What/Requirements/Quickstart/Config/Verify/Troubleshooting/Experimental/License).
- plugin/ (Ollama-Provider-Code) ergänzt 2026-12-25: gebündeltes @openclaw/ollama-provider v2026.12.16 aus `git-install/releases/*/openclaw/dist/extensions/ollama` (ohne node_modules) nach `plugin/`, LICENSE MIT © Sven Hotzkow ergänzt; Herkunftszeile im README, Gates 0 (Brand/Vendor/qwen-provider), Secrets 0, `node --check` + JSON ok.
- README 2026-12-25: experimental-Hinweis + Hinweis auf zusätzliche lokale Modelle (Autor betreibt sie neben den Cloud-Modellen); sonst nur README geändert, Configs unverändert.
- Cloud-only README 2026-12-25: nur `README.md` auf Ollama Cloud umgestellt (lokale Modell-/Endpoint-Verweise raus, deepseek-v4.1-flash 1M + minimax-m3.1-flash 976k); Configs unverändert — `config/local-ollama.json` ist wieder im Repo, STATUS/CHANGELOG auf Vorstand.
- History bereinigt: Einzelcommit (aktuell `e6dcfa9`, 2026-12-25; Änderungen werden per Amend im Einzelcommit gehalten). Repo wurde auf Svens Löschung hin neu angelegt, damit die alten Objekte weg sind — `00c7d4a`/`a402d89`/`06ea515` antworten jetzt mit **422**; einzig `b69ffc4` (Vor-Amend-Stand, identischer Inhalt ohne STATUS-Zeile) ist noch per exakter SHA im privaten Repo auflösbar. Repo-Löschung + Neuanlage bleibt optionaler Sven-Schritt, falls auch das weg soll.
- Gates: JSON-Fragmente parsen, CLI-Kommandos gegen lokale --help geprüft, Grep (Brand/Vendor/Host/qwen-provider) im frischen Klon = 0, Secret-Scan = 0, `commits?per_page=100` = 1, private=true.
- Keine Secrets/Keys/Host-Pfade im Repo (grep clean, nur Platzhalter ${OLLAMA_API_KEY}); privat bestätigt (API: private/visibility private). Lokaler Checkout: artifacts/openclaw-onemillion-context.

## Identity-Snapshot (stehende Regel, 2026-12-27) <!-- project: path:/home/brain/.openclaw/workspace -->
- Nach Aenderungen an `AGENTS.md`, `SOUL.md`, `USER.md`, `MEMORY.md` oder `skills/<name>/SKILL.md` immer `python3 ~/.openclaw/workspace/tools/sync-clowy-repo.py` ausfuehren (vorher `--dry-run` bei Unsicherheit); ein Lauf = ein Commit im oeffentlichen Repo `svensons001/clowy` unter `clowy/`, kein Force-Push.
- Das Skript maskiert private IPv4 zu `<lan-ip>` und bricht bei Token-/Schluessel-/Passwortverdacht ab; bei Abbruch die Fundstelle Sven zeigen, nicht umgehen.
- Nicht veroeffentlicht werden Notizen, Protokolle, Trainingsdaten, `openclaw.json`, `.env`, Vault-Inhalte. Enthaelt eine Aenderung etwas Nicht-Oeffentliches, den Sync fuer diesen Lauf auslassen und Sven sagen.
