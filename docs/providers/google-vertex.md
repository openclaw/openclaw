---
summary: "Use Gemini through Google Cloud Vertex AI with Application Default Credentials"
title: "Google (Vertex AI)"
read_when:
  - You want Gemini models with Google Cloud project billing
  - You need to configure Vertex AI credentials for a Gateway
---

The bundled Google plugin runs `google-vertex/*` models through
Google Cloud Vertex AI. This guide covers Application Default Credentials (ADC):
gcloud user credentials, service account keys, and attached service accounts.

For an API key from Google AI Studio, use [Google (Gemini)](/providers/google).

## Prerequisites

You need a running OpenClaw Gateway (see [Getting started](/start/getting-started)), a Google
Cloud project with billing enabled, and an identity allowed to
make Vertex AI requests, for example through `roles/aiplatform.user`.
See [Google's ADC setup guide](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/start/gcp-auth).
Enable the Vertex AI API for the project:

```bash
gcloud services enable aiplatform.googleapis.com --project your-project-id
```

## Authenticate

Choose the credential source available to the user that runs the Gateway.

<Tabs>
  <Tab title="gcloud user ADC">
    On a workstation, run:

    ```bash
    gcloud auth application-default login
    ```

    Run it as the Gateway's operating-system user. A regular `gcloud auth login`
    does not create ADC. Leave `GOOGLE_APPLICATION_CREDENTIALS` unset; it takes
    precedence over this file.

  </Tab>
  <Tab title="Service account key">
    If your deployment uses a JSON service account key, follow
    [Google's key creation instructions](https://docs.cloud.google.com/iam/docs/keys-create-delete).
    Grant the service account permission to use Vertex AI in your project and
    keep the key file readable by the Gateway's operating-system user.

    Set `GOOGLE_APPLICATION_CREDENTIALS` to its absolute path in the environment
    configuration below.

  </Tab>
  <Tab title="Attached service account">
    On Google Cloud hosts such as a GCE VM with an attached service account, no
    credentials file is needed. Tell OpenClaw to use the host's identity:

    ```bash
    openclaw models auth paste-api-key --provider google-vertex
    # Paste exactly: gcp-vertex-credentials
    ```

    This value is a marker, not a secret. Leave
    `GOOGLE_APPLICATION_CREDENTIALS` unset.

  </Tab>
</Tabs>

<Warning>
  Do not paste an OAuth access token into an API-key profile. The ADC marker must
  be exactly `gcp-vertex-credentials`; other stored values are sent as
  `x-goog-api-key` instead of selecting ADC.
</Warning>

## Configure the Gateway

Set the project and location in the Gateway service environment or in
`~/.openclaw/.env`:

```bash
GOOGLE_CLOUD_PROJECT=your-project-id
GOOGLE_CLOUD_LOCATION=global

# Only for a service account key or another explicit ADC file:
# GOOGLE_APPLICATION_CREDENTIALS=/absolute/path/to/credentials.json
```

A Gateway service does not see variables exported in your shell. Restart the Gateway
after you change its environment. See [Environment variables](/help/environment).

Set the default model in `~/.openclaw/openclaw.json`:

```json5
{
  agents: {
    defaults: {
      model: { primary: "google-vertex/gemini-3.5-flash" },
    },
  },
}
```

You do not need a `models.providers` entry or an API key for ADC.

### Audio transcription

Vertex AI is never picked automatically for audio. Add an entry with the `audio`
capability to use it:

```json5
{
  tools: {
    media: {
      models: [{ provider: "google-vertex", model: "gemini-2.5-flash", capabilities: ["audio"] }],
    },
  },
}
```

Without `capabilities`, a `google-vertex` entry is used for images only. Audio uses
the same credentials as chat: a selected API key is sent as `x-goog-api-key`,
otherwise ADC is used. Without a recognized ADC file, store the marker described
above, including when a proxy adds its own authentication.

### Environment variables

| Variable                         | Purpose                                                                                                                                                        |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GOOGLE_CLOUD_PROJECT`           | Required project ID. `GCLOUD_PROJECT` is an accepted fallback.                                                                                                 |
| `GOOGLE_CLOUD_LOCATION`          | Required endpoint location, such as `global` or `us-central1`. Model availability depends on location.                                                         |
| `GOOGLE_APPLICATION_CREDENTIALS` | Explicit ADC JSON file path. Takes precedence over default file discovery.                                                                                     |
| `CLOUDSDK_CONFIG`                | Optional gcloud directory override. When set, OpenClaw looks only there for `application_default_credentials.json` unless an explicit credentials path is set. |
| `GOOGLE_CLOUD_QUOTA_PROJECT`     | Optional quota project sent as `x-goog-user-project`; overrides the ADC file's `quota_project_id`.                                                             |

## Verify and chat

```bash
openclaw models list --refresh --all --provider google-vertex
openclaw models status
```

Credentials from a file appear with `source=gcloud adc`, including service account files.
Workload identity federation files (`external_account`) also work.
These commands do not contact Vertex AI. To test a live request, open the terminal UI and send a message:

```bash
openclaw tui
```

## Troubleshooting

- **Missing provider auth:** check the Gateway user's ADC file, project, and
  location. Hosts without a file need the stored ADC marker. If
  `GOOGLE_APPLICATION_CREDENTIALS` or `CLOUDSDK_CONFIG` is set, OpenClaw looks only there.
- **Project or location error:** set `GOOGLE_CLOUD_PROJECT` (or `GCLOUD_PROJECT`)
  and `GOOGLE_CLOUD_LOCATION` in the Gateway's environment.
- **Permission denied:** check the requesting identity's Vertex AI permissions
  and that the API is enabled in the project.
- **Model not found:** select a model from the bundled catalog and check its
  availability in your configured location in Google's documentation.

## Related

- [Google (Gemini)](/providers/google)
- [Model providers](/concepts/model-providers)
- [Authentication](/gateway/authentication)
