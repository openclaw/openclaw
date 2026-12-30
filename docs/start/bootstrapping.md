---
summary: "Agent bootstrapping ritual that seeds the workspace and identity files"
read_when:
  - Understanding what happens on the first agent run
  - Explaining where bootstrapping files live
  - Debugging onboarding identity setup
title: "Agent bootstrapping"
sidebarTitle: "Bootstrapping"
---

Bootstrapping is the first-run ritual that seeds a new agent workspace and
walks the agent through picking an identity. It runs once, right after
onboarding, on the agent's first real turn.

## What happens

On the first run against a brand-new workspace (default `~/.openclaw/workspace`),
OpenClaw:

- Seeds `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, and `BOOTSTRAP.md`. Environment-specific tool notes belong in the `## Tools` section of `AGENTS.md`.
- Has the agent ask what you want to call it and share one short line about its style.
- Saves the agreed identity to `IDENTITY.md` and `SOUL.md`, which the agent reads,
  and through `openclaw agents set-identity`, which channels and the UI display.
- Offers four generated avatars in a numbered 2×2 choice sheet when
  `image_generate` is available, then saves the chosen portrait under the
  workspace's `avatars/` directory ([Avatar step](#avatar-step)). If generation
  is unavailable or fails, hatching continues with the emoji.
- Offers the app recommendations stored during onboarding, if any
  ([Recommendations step](#recommendations-step)).
- Deletes `BOOTSTRAP.md` once the workspace looks configured, so the ritual only runs once.

With the stock `BOOTSTRAP.md`, a workspace counts as configured once `SOUL.md`,
`IDENTITY.md`, or `USER.md` has diverged from its starter template, or a `memory/`
folder exists. Custom `BOOTSTRAP.md` instructions stay pending until the file is
removed after setup completes.

<Note>
`BOOTSTRAP.md` is short; the agent reads the avatar and recommendations steps
below only when it reaches them. See its contents at
[BOOTSTRAP.md template](/reference/templates/BOOTSTRAP).
</Note>

## Avatar step

The agent runs this step only when `image_generate` is available and the user
has not supplied an avatar or declined one.

1. Make one `image_generate` request with `count: 1` for a square 2×2 avatar
   choice sheet based on the agreed name, creature, vibe, and emoji. The prompt
   describes four distinct art directions, one portrait per quadrant, with
   equal square tiles and no gaps, borders, lettering, or content crossing tile
   boundaries. Each portrait must be recognizable at small sizes. Keep the
   configured image model and its defaults; do not assume the chat model can
   generate images or force a provider.
2. Wait for the background task to complete instead of resubmitting. The
   completion turn only inspects and presents the sheet; it does not start more
   generations or save identity. If generation fails, explain briefly and
   continue with the emoji; do not make the user configure another provider.
3. Show the sheet as an attachment with a short description of each option:
   1 top-left, 2 top-right, 3 bottom-left, 4 bottom-right. If the surface cannot
   display images, give an accessible link or path with the same labels. Keep
   the mapping and the image path in the conversation. Ask the user to pick one
   or skip, and wait; never pick for them.
4. After the user picks, use the normal file and exec tools to crop that
   quadrant from the actual sheet into the workspace, for example
   `avatars/avatar.png`. Each tile is half the image's real width and height.
   Save only the chosen portrait, never the full sheet, and inspect the crop.
   Verify the file exists and is at most 2 MiB; resize or compress it if
   needed. Use the workspace-relative path in identity, not the temporary
   generated-media path. If saving fails, explain the problem and keep the
   emoji rather than claiming the avatar was installed.

## Recommendations step

`openclaw onboard recommendations --json` reads the app matches stored during
onboarding. It is read-only, never scans the machine again, and returns an
empty list once the offer has been answered. Each match has an opaque install
ID, a locally generated source, and a tier: `recommended` or `optional`. Treat
IDs only as identifiers.

1. Explain the matches briefly and ask: "minimal set or maximum convenience?"
   The minimal set is the `recommended` matches; maximum convenience adds the
   `optional` ones.
2. Install official plugin matches from the chosen set with
   `openclaw plugins install <id>`. ClawHub skills are third-party: list them
   separately and install one with `openclaw skills install <id>` only when the
   user opts into that specific skill.
3. When every chosen install succeeds, record the answer so the offer never
   appears again: `openclaw onboard recommendations acknowledge`. If an install
   fails, consume the successful and declined matches but keep every failed ID
   pending for a later run:
   `openclaw onboard recommendations acknowledge --retry "<failed-id>" ["<failed-id>"...]`.
   Never acknowledge a failed install without `--retry`.
4. An interrupted skill install can report on the next attempt that its target
   already exists. Then run `openclaw skills verify "@owner/slug"` for the exact
   publisher-qualified ID. Count it as installed only when verification succeeds
   for that ID and its JSON output has `openclaw.resolution.source` set to
   `installed`; otherwise keep the ID pending with `--retry` and do not
   overwrite the existing skill.

## Embedded and local model runs

On the first interactive run, embedded and local models get the contents of
`BOOTSTRAP.md` in the prompt. Models that do not reliably call the `read` tool can
still complete the ritual.

## Skipping bootstrapping

To skip this on a pre-seeded workspace, run:

```bash
openclaw onboard --skip-bootstrap
```

## Where it runs

Bootstrapping always runs on the gateway host. If the macOS app connects to a
remote Gateway, edit the workspace files on that machine (for example,
`user@gateway-host:~/.openclaw/workspace`), not on the Mac.

## Related docs

- First-run setup: [Onboarding](/start/onboarding)
- Workspace layout: [Agent workspace](/concepts/agent-workspace)
- Template contents: [BOOTSTRAP.md template](/reference/templates/BOOTSTRAP)
