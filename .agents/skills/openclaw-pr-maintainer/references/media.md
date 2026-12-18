# GitHub proof media

## PR visual proof

Use this workflow for visual changes to web UI, macOS, iOS and Android. Leave store, release and diagnostic pipelines and directories unchanged.

1. **Choose the comparison.** Cover affected platforms and materially different states only. Choose the flow, labels, annotation targets and readable theme-specific colors yourself. Never ask the user to annotate or supply coordinates.
2. **Capture the product.** Use the existing platform workflow: [Control UI
   E2E](../../control-ui-e2e/SKILL.md), [iOS E2E](../../ios-e2e/SKILL.md), or the
   actual macOS/Android app on a device or emulator. Use current main for before
   and the change for after; identify both revisions. Match viewport/window,
   theme, data, interaction state, crop, and scale. Fixtures may supply data to
   the real app; disclose them and emulation. A recreated screen or DOM edit is
   not implementation proof. Capture during focused verification rather than
   running the same flow again just for media.
3. **Explain on copies.** Preserve the clean frames. Generate separate annotated
   copies from those same frames using [measured annotations](https://github.com/openclaw/agent-skills/blob/main/skills/proof-video/references/annotations.md).
   Mark the specific defect before and the resulting behavior after. Annotations
   explain the evidence; they do not replace behavior assertions or prove backend
   effects. Keep PR artifacts separate from store/release assets.
4. **Inspect and present.** Check both versions at full size and intended PR
   display size. The clean pair shows the actual UI; the annotated pair explains
   the change. Follow the layout below and the [delivery gate](#screenshot-completion-gate).

### Comparison layout

Show annotated before/after first, clean before/after second. Use visible labeled tables for every PR, one row per scenario. Link wide previews to full size. Replace placeholders and describe the observation in alt text:

```markdown
### Annotated comparison

| Before                                                | After                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------- |
| ![Repeated account highlighted](BEFORE_ANNOTATED_URL) | ![Single account and source highlighted](AFTER_ANNOTATED_URL) |

### Clean comparison

| Before                                           | After                                         |
| ------------------------------------------------ | --------------------------------------------- |
| ![Before: account shown twice](BEFORE_CLEAN_URL) | ![After: account shown once](AFTER_CLEAN_URL) |
```

Add one short caption naming the scenario, before/after revisions, and any
fixture or emulator limitation. Add another comparison only for a materially
different effect. Videos and larger galleries are optional supplements, not
extra work required by this standard.

## Upload and delivery

- Read only for authorized, inspected, sanitized capture publication.
- Captions, narration cues, zooms, fast-forward idle time: read the [shared proof-video skill](https://github.com/openclaw/agent-skills/blob/main/skills/proof-video/SKILL.md) and run its examples from this checkout. Mocked Control UI/native captures + cue sidecar supported; raw proof preserved, burned-in MP4 output. Attach inspected polished MP4; never commit generated media.
- PR/issue uploads: feature-detect repeatable `--attach` on `gh issue create`, `gh issue edit`, `gh issue comment`, matching `gh pr` commands. Example: `gh pr comment <pr> --repo openclaw/openclaw --body-file <comment.md> --attach <proof.mp4>`.
- `gh --attach` videos: `.mp4`, `.mov`, `.webm`; local max 100 MB, GitHub account limit may be lower. No `#alt` on video path. Bare URL renders player; uploads permanent.
- Missing `--attach` → `curl -s "https://uploads.github.com/user-attachments/assets?name=<file>&content_type=<mime>&repository_id=$(gh api repos/<owner>/<repo> --jq .id)" -X POST -H "Authorization: Bearer $(gh auth token)" -H "Accept: application/json" --data-binary @<file>`. Embed returned `.url`: image `![alt](url)`, video bare line. 422 = unsupported type; 404 = bad repo id/no push. `content_type`: `video/mp4`, `video/quicktime`, `video/webm`. `![]()` ≠ player. Playwright webm → `ffmpeg -i in.webm -c:v libx264 -pix_fmt yuv420p out.mp4`. Both routes: drag-drop CDN, repo visibility, no browser/computer use. Non-media: Crabbox artifact publishing + manifest URL.
- [Screenshot delivery](#screenshot-completion-gate) still applies to approved artifact-store fallbacks. Deliver chat attachments and inline PR images, not a manifest.
- Never browser upload, product-branch media commits, unrelated `gh attach` extension. Uploads inherit repo visibility. No private desktop content, identifiers, model routes, secrets.
- Unsupported artifacts/endpoint failure → approved artifact store only; never invent destination. Feature-detect format/size support, never assume CLI release.

## Error, empty, and loading states

Capture **each changed state**, including copy-only edits, tool and server errors, slash replies and channel notices. Happy-path screenshots and string assertions cannot establish failure behavior.

- Trigger the state through the actual product. Capture the sentence with its
  surrounding controls. For an existing state, retain comparable before/after
  frames. For a new state, show its entry condition and rendered outcome.
- For nested details, capture both the plain sentence and expanded **Show
  details**. Verify that disclosure is available only when there is useful detail.
- For setting recovery, follow the action to the exact setting and show its
  scroll/highlight result. For a docs recovery link, verify the existing section
  explains the outside-Control-UI fix.
- Channel notices need captures from real channels, covering the formatted
  linked phrase, the plain-text phrase plus address, and the words-only form when
  no reachable address exists. Label synthetic causes or fixture inputs. A mock
  adapter result does not replace the real channel rendering or prove delivery.
- Removing an ellipsis is copy-only cleanup. Preserve existing loading behavior.
  Do not add a spinner or animation to satisfy this requirement. New loading
  animation is separately scoped UI work.
- Keep every changed state inspectable in the PR evidence. Lead with the most
  representative comparison, and put broader state coverage in a linked gallery
  or evidence comment. Apply the existing sanitization and delivery gate below.

### Why this gate exists

A loading message once appeared as an empty state. Show the actual wait, not an ellipsis or a claim that work might continue.

## Screenshot completion gate

- Visual appearance/rendered UI change: inspected, sanitized before/after screenshots in originating chat AND upload/embed in PR body or body-linked comment.
- Successful chat attachment delivery satisfies chat gate. No user's-browser rendering check, visibility question, or block for inability to inspect chat.
- Verify PR images render before merge/completion. Local files/private inspection/chat-only/logs/tests/review approval/artifact-manifest links insufficient. Galleries/videos supplement, never replace screenshots.
- Known attachment/upload failure = delivery blocker; repair or report. Only explicit user waiver exempts destination.
