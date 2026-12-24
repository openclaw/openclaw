---
summary: "Content security policy, public transcript boundaries, authenticated media routes, and approval links"
read_when:
  - Reviewing Control UI browser security
  - Exposing public session links through a login proxy
  - Debugging a blocked avatar or assistant media request
  - Forwarding an approval link
title: "Security model"
sidebarTitle: "Security model"
---

How the Control UI restricts the browser and authenticates its own routes.

## Content security policy

The Control UI loads **same-origin** assets, `data:` and `blob:` URLs, and remote HTTPS
images. Remote HTTP images are blocked. This policy is always on and not configurable.

| Content                                                          | What happens                                                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| HTTPS images in chats, plugin READMEs, and agent-file previews   | Your browser contacts the image host directly, which reveals your network address. Chat images send no page referrer.           |
| Remote images in Markdown attachment and Skill Workshop previews | Shown as links. They load only when you click.                                                                                  |
| Remote avatar URLs from channels                                 | Replaced with a built-in badge, so a channel cannot make your browser load arbitrary images.                                    |
| GitHub profile photos and link-preview avatars                   | Fetched by the Gateway. GitHub account choices for publishing load from GitHub's avatar host, or your GitHub Enterprise host.   |
| Link favicons and page previews                                  | Fetched by the Gateway without browser cookies or site credentials. Private, internal, and IP-address destinations are refused. |

Favicons and link previews are on by default. A favicon request reveals the linked
hostname and the Gateway's network address to that site. A hover preview also reveals
the full page URL to that site and its image hosts. To turn both off, set
`gateway.controlUi.automaticallyFetchFavicons: false`.

## Connection permissions

The Control UI shows only what your granted scopes allow. The Gateway authorizes every
request.

With session-only access, you can open shared chats, but Side Chat and observer
visibility are hidden. These features need more access:

| Feature                                                                                                      | Needs                |
| ------------------------------------------------------------------------------------------------------------ | -------------------- |
| Configuration, authenticated plugin tabs, CLI session catalogs, detailed usage, and the full command catalog | `operator.read`      |
| MCP Apps discovery                                                                                           | General write access |

If a shared session's composer is disabled for you, it shows the reason. See
[Operator scopes](/gateway/operator-scopes).

## Public transcript boundary

Public threads use the same `/chat/...` URL as the Control UI. Anonymous readers get a
separate read-only document, never an operator connection. **Log in** returns to the
thread with the person's existing permissions. Private and missing threads show the same
unavailable page.

<Warning>
Anyone who knows a public thread URL can read its existing and future published content until the creator or a Gateway admin disables access. Text is not masked for credentials. Review it before you publish.
</Warning>

- Scripts in the transcript cannot run. Saved inline widgets run in sandboxed frames with
  restricted network access and no Gateway access.
- Public pages, preview cards, and images ask search engines not to index them
  (`X-Robots-Tag: noindex, nofollow`). This is not access control. It does not stop
  downloads or recall copies.
- A login proxy must expose only the public thread documents and the share namespace.
  Keep every other route protected.

For what is published, proxy setup, and revocation, see
[Public session transcripts](/web/urls#public-session-transcripts).

## Avatar route auth

When Gateway auth is configured, the avatar routes need the same Gateway credentials as
the rest of the API:

- `GET /avatar/<agentId>` returns the image.
- `GET /avatar/<agentId>?meta=1` returns its metadata.

A replaced local avatar file can take about 60 seconds to appear. If profile photo
requests return `503 Service Unavailable` with `Retry-After: 1`, the Gateway is
overloaded; try again.

If you disable Gateway auth (not recommended on shared hosts), the avatar routes also
become unauthenticated.

## Assistant media route auth

### Which local files a chat can show

- Previews follow the chat's filesystem permissions. A project chat can use its own
  workspace, including its managed worktree, but not sibling worktrees.
- **Full Access**, or disabled workspace-only filesystem protection, also allows image
  previews outside the workspace. It does not allow other outside file types.
- A session permission mode takes precedence over the agent's filesystem setting. A
  required creator-role sandbox takes precedence over both.
- Relative `MEDIA:` paths resolve inside the session workspace. For a local Docker or
  Podman sandbox, `/workspace/...` paths resolve to the session's worktree.
- Sessions on a cloud worker cannot read files on the Gateway host, even with Full
  Access. Files you upload stay available.

If an image shows **Outside allowed folders**, hover over its filename to see the path.
Administrators can select **Allow image** to preview that exact file. This does not
change the session's permissions. Replacing the file or restarting the Gateway requires a
new allowance.

If a preview shows **Unavailable**, choose **Retry**. SVG previews cannot run scripts or
load external resources.

### Media tickets

With Gateway auth configured, a client previews a local file in two steps:

1. Call `GET /__openclaw__/assistant-media?meta=1&source=<path>&sessionKey=<key>&agentId=<id>`
   with `Authorization: Bearer <token>`. The response includes a short-lived
   `mediaTicket`. To allow an outside image, an administrator sends a `POST` to the same
   route with `meta=1&allow=1`.
2. Load the file with `mediaTicket=<ticket>` in the URL.

- Reading a standalone file needs `operator.read`. For an attachment in a saved message,
  add `messageId`; `operator.sessions.read` is then enough if you can read the
  conversation.
- A ticket works only for that file, session, and message. It stops working when the
  reader loses access.
- The route does not accept Gateway credentials in `?token=`.

Generated images under `/api/chat/media/outgoing/...` work the same way. Request a URL
through `artifacts.download`. It expires after five minutes, or when access is revoked.

## Approval links

Approval notifications can link to a
[standalone approval page](/web/urls#other-special-documents-and-startup-modes). You can
safely forward the URL between your own devices. It identifies the approval but never
authorizes it.

- Opening it needs the same sign-in as the rest of the Control UI.
- Signing in there does not change the Gateway or settings saved by the full Control UI.
- Plugins cannot take over approval URLs. When the Control UI is disabled, they return
  `404`.

For an OpenClaw configuration change, choose **Review change** to read the full request.
Invisible characters appear as visible escapes. If the request is no longer available,
refresh the page or deny it.

## Related

- [Control UI URLs](/web/urls)
- [Operator scopes](/gateway/operator-scopes)
- [Security](/gateway/security)
