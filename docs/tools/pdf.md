---
summary: "Analyze one or more PDF documents with native provider support and extraction fallback"
title: "PDF tool"
read_when:
  - You want to analyze PDFs from agents
  - You need exact pdf tool parameters and limits
  - You are debugging native PDF mode vs extraction fallback
---

`pdf` analyzes one or more PDF documents and returns text. Anthropic and Google models read the PDF directly. For other providers, OpenClaw extracts text and page images first.

## Availability

OpenClaw chooses the model in this order:

1. `agents.defaults.pdfModel`
2. `agents.defaults.imageModel`
3. A vision model from your default provider, if that provider reads PDFs directly
4. Other providers with usable auth, starting with those that read PDFs directly
5. The session model, if it supports images

If no model is usable, the call fails with `No PDF model configured.`

PDF analysis uses the model provider's own credentials or connected account. A Claude CLI login alone is not enough for PDF analysis.

## Input reference

<ParamField path="pdf" type="string">
One PDF path or URL.
</ParamField>

<ParamField path="pdfs" type="string[]">
Multiple PDF paths or URLs, up to 10 total.
</ParamField>

<ParamField path="prompt" type="string" default="Analyze this PDF document.">
Analysis prompt.
</ParamField>

<ParamField path="pages" type="string">
Page filter like `1-5` or `1,3,7-9`. Not supported in native provider mode.
</ParamField>

<ParamField path="password" type="string">
Password for encrypted PDFs. Applies to every PDF in the request; only used by extraction fallback mode.
</ParamField>

<ParamField path="model" type="string">
Optional model override in `provider/model` form.
</ParamField>

<ParamField path="maxBytesMb" type="number">
Per-PDF size cap in MB. Defaults to `agents.defaults.pdfMaxMb`, or `10` if unset.
</ParamField>

Set `pdf`, `pdfs`, or both. If `pages` selects more pages than `agents.defaults.pdfMaxPages` (default `20`), OpenClaw analyzes only the first ones and reports that the document is partial.

## Supported PDF references

- Local file path (including `~` expansion)
- `file://` URL
- `http://` and `https://` URL
- OpenClaw-managed inbound refs such as `media://inbound/<id>`

Other URI schemes, including `data:` and `ftp://`, are not supported. Files that are not PDFs, such as plain text or JSON, are rejected.

- Sandboxed runs cannot use `http(s)` URLs.
- With workspace-only file policy, local paths outside the allowed roots are rejected. Inbound media is still allowed.
- Relative paths start from the task's working directory. See [Local media files](/tools/media-overview#local-media-files).

## Execution modes

### Native provider mode

Used for `anthropic` and `google`. OpenClaw sends the PDF itself to the provider.

`pages` and `password` do not work in this mode and cause an error. For encrypted PDFs, use a model from another provider. To work on part of a PDF, name the pages in `prompt`.

### Extraction fallback mode

Used for every other provider. OpenClaw extracts text from the selected pages. It also sends page images for pages with fewer than 200 characters of text, if the model accepts images.

- Encrypted PDFs open with the `password` parameter.
- If the model has no image input and the PDF has no extractable text, the tool fails.
- If limits cut the document short, the result says that it is partial.

### Long answers

Each answer is limited to 4,096 output tokens, or fewer if the model's own limit is lower. Google models in native mode use the model's default limit instead. If the provider reports that the answer reached its limit, the result includes a `[Partial answer: ...]` notice. To get the rest of a long transcription, translation, or set of tables, ask for fewer pages at a time.

## Config

```json5
{
  agents: {
    defaults: {
      pdfModel: {
        primary: "anthropic/claude-opus-4-6",
        fallbacks: ["openai/gpt-5.4-mini"],
      },
      pdfMaxMb: 10,
      pdfMaxPages: 20,
    },
  },
}
```

| Key                           | Default | Meaning                                                                                   |
| ----------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `agents.defaults.pdfModel`    | unset   | PDF model with `primary` and `fallbacks`. See [Availability](#availability) for defaults. |
| `agents.defaults.pdfMaxMb`    | `10`    | Per-PDF size cap in MB.                                                                   |
| `agents.defaults.pdfMaxPages` | `20`    | Max pages processed per PDF.                                                              |

See [Configuration Reference](/gateway/config-agents#agent-defaults) for full field details.

## Output details

The analysis is in `content[0].text` and `details.text`. Other `details` fields:

| Field               | Meaning                                                 |
| ------------------- | ------------------------------------------------------- |
| `model`             | Model used (`provider/model`)                           |
| `native`            | `true` for native provider mode, `false` for extraction |
| `attempts`          | Failed attempts before success                          |
| `pdf`, `pdfs[].pdf` | Input path or URL, for one or several PDFs              |
| `rewrittenFrom`     | Original path, when a sandbox path was rewritten        |

## Error behavior

| Condition                         | Result                                                         |
| --------------------------------- | -------------------------------------------------------------- |
| No PDF input                      | Throws `pdf required: provide a path or URL to a PDF document` |
| More than 10 PDFs                 | `details.error = "too_many_pdfs"`                              |
| Unsupported reference scheme      | `details.error = "unsupported_pdf_reference"`                  |
| `pages` with a native provider    | Throws `pages is not supported with native PDF providers`      |
| `password` with a native provider | Throws `password is not supported with native PDF providers`   |

## Examples

Single PDF:

```json
{
  "pdf": "/tmp/report.pdf",
  "prompt": "Summarize this report in 5 bullets"
}
```

Multiple PDFs:

```json
{
  "pdfs": ["/tmp/q1.pdf", "/tmp/q2.pdf"],
  "prompt": "Compare risks and timeline changes across both documents"
}
```

Selected pages, with a model that uses extraction:

```json
{
  "pdf": "https://example.com/report.pdf",
  "pages": "1-3,7",
  "model": "openai/gpt-5.4-mini",
  "prompt": "Extract only customer-impacting incidents"
}
```

Encrypted PDF:

```json
{
  "pdf": "/tmp/locked.pdf",
  "password": "example-password",
  "model": "openai/gpt-5.4-mini",
  "prompt": "Summarize this contract"
}
```

## Related

- [Tools Overview](/tools) - all available agent tools
- [Configuration Reference](/gateway/config-agents#agent-defaults) - `pdfMaxMb` and `pdfMaxPages` config
