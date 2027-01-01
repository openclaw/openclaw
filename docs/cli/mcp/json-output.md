---
summary: "JSON output of `openclaw mcp status`, `doctor`, and `probe`"
title: "JSON output shapes"
read_when:
  - Scripting or building a dashboard on `openclaw mcp status --json` output
  - Checking which fields `status`, `doctor`, or `probe` report
---

## JSON output shapes

New fields can appear in later versions, so ignore keys that you do not know. If a
command cannot run, for example because the server name is unknown, it prints the
[CLI failure envelope](/cli#json-failures) and exits nonzero.

<AccordionGroup>
  <Accordion title="status --json">
    ```json
    {
      "path": "/home/user/.openclaw/openclaw.json",
      "servers": [
        {
          "name": "docs",
          "configured": true,
          "enabled": true,
          "ok": true,
          "transport": "streamable-http",
          "launch": "streamable-http https://mcp.example.com/mcp",
          "auth": "oauth",
          "authStatus": {
            "hasTokens": true,
            "requiresAuthorization": false,
            "hasClientInformation": true,
            "hasCodeVerifier": false,
            "hasDiscoveryState": true,
            "hasLastAuthorizationUrl": false,
            "state": "authorized"
          },
          "requestTimeoutMs": 20000,
          "connectionTimeoutMs": 5000,
          "toolFilter": {
            "include": ["search", "read_*"],
            "exclude": []
          },
          "supportsParallelToolCalls": true
        }
      ]
    }
    ```
  </Accordion>
  <Accordion title="doctor --json">
    ```json
    {
      "ok": true,
      "path": "/home/user/.openclaw/openclaw.json",
      "servers": [
        {
          "name": "docs",
          "ok": true,
          "issues": [
            {
              "level": "warning",
              "message": "OAuth credentials are not authorized; run openclaw mcp login docs"
            }
          ]
        }
      ]
    }
    ```

    The command exits nonzero when a server has an issue of level `error`. `warning` and `info` do not change the exit code.

  </Accordion>
  <Accordion title="probe --json">
    ```json
    {
      "generatedAt": "2026-05-31T09:00:00.000Z",
      "servers": {
        "docs": {
          "launch": "streamable-http https://mcp.example.com/mcp",
          "tools": 2,
          "codexApprovalMode": "auto",
          "approvalHint": "tools have no safety annotations; calls require approval in prompting session postures",
          "resources": true,
          "listChanged": {
            "tools": true,
            "resources": false,
            "prompts": false
          }
        }
      },
      "tools": ["docs__read_page", "docs__search"],
      "diagnostics": []
    }
    ```

    - `codexApprovalMode` is the effective [approval mode](/cli/mcp/registry#codex-tool-approvals). `approvalHint` appears when the mode is `auto` and the tools have no safety annotations.
    - `resources` and `prompts` appear only when the server supports them.
    - The command exits nonzero when a server did not connect or `diagnostics` is not empty. The output still lists the servers that worked.
    - `cleanupError` means that a connection did not close properly. Run the command again. If the error stays, restart the process that uses the server.

  </Accordion>
</AccordionGroup>

## Example server config

```json
{
  "mcp": {
    "servers": {
      "context7": {
        "command": "uvx",
        "args": ["context7-mcp"]
      },
      "docs": {
        "url": "https://mcp.example.com",
        "transport": "streamable-http",
        "requestTimeoutMs": 20000,
        "connectionTimeoutMs": 5000,
        "supportsParallelToolCalls": true,
        "auth": "oauth",
        "oauth": {
          "scope": "docs.read"
        },
        "sslVerify": true,
        "clientCert": "/path/to/client.crt",
        "clientKey": "/path/to/client.key",
        "toolFilter": {
          "include": ["search_*"],
          "exclude": ["admin_*"]
        },
        "codex": {
          "defaultToolsApprovalMode": "approve"
        }
      }
    }
  }
}
```

For the fields, see [Transports and OAuth](/cli/mcp/transports).

## Related

- [`openclaw mcp`](/cli/mcp)
- [Manage saved MCP servers](/cli/mcp/registry)
