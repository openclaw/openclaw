---
summary: "Use your Google AI Ultra plan to run Gemini models from Google in OpenClaw"
title: "Google AI Ultra plan"
sidebarTitle: "Google AI Ultra plan"
doc-schema-version: 1
read_when:
  - You want to run Gemini models in OpenClaw with your Google AI Ultra subscription
  - You need help with remote sign-in, staying signed in, the monthly plan allowance, or disconnecting your Google Account
---

OpenClaw lets you sign in with your Google Account to run Gemini models from Google on your Google AI Ultra plan at no extra cost, within Google's monthly token allowance shared across all plan models. Your Google AI Ultra plan and a Gemini API key are two sign-in methods of the same `google` provider, so model refs stay `google/<model>`.

Google's [pilot guide](https://ai.dev/connect) covers eligibility and limits. The pilot ends January 9, 2027.

## Before you start

You need:

- An eligible personal Google AI Ultra subscription, as listed below.
- Verified age of 18 or older and a location where both Google AI Ultra and the [Gemini API are supported](https://aistudio.google.com/docs/available-regions).
- An OpenClaw release with the bundled `google` plugin enabled (it is enabled by default).

| Account or plan                                                                  | Eligible during the pilot                                             |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Personal `@gmail.com`, individual Ultra subscriber or paying family plan manager | Yes.                                                                  |
| Shared family member                                                             | No. Only the paying family plan manager is eligible.                  |
| Google AI Pro, Google AI Plus, or no plan                                        | No. [Upgrade to Ultra](https://ai.dev/ultra) or use a Gemini API key. |
| Workspace, Education, or Google AI Ultra for Business                            | No. Use a Gemini API key.                                             |

If you receive a shared family plan and also hold your own Ultra subscription, Google may still block consent. Use a Gemini API key or an eligible personal account that isn't receiving a shared family plan.

## Sign in

Sign in from the Control UI, the CLI, or a private chat. You can connect more than one Google Account; each account is its own profile, labeled with its email address.

Check that Google's consent screen shows **OpenClaw**, never Antigravity. Don't reuse Antigravity logins or tokens for this connection.

<Tabs>
  <Tab title="Control UI">
    <Steps>
      <Step title="Open the Google provider">
        Go to **Models → Add a provider → Google (Google AI Ultra plan or Gemini API key) → Sign in with Google (AI Ultra)**.
      </Step>
      <Step title="Approve access at Google">
        Sign in with the Google Account that has your Google AI Ultra plan, keep **Use your Google Account to access generative AI capabilities** checked, and approve access.
      </Step>
      <Step title="Check the account">
        The account appears under **Models → Providers**. Signing in does not change your default model; choose a plan model in the next section.
      </Step>
    </Steps>
  </Tab>

  <Tab title="CLI">
    <Steps>
      <Step title="Start sign-in">
        ```bash
        openclaw models auth login --provider google
        ```

        Sign in with Google is the default method for `google`. Add `--set-default` to also make `google/gemini-helium` your default model. To add a Gemini API key instead, pass `--method api-key`.
      </Step>
      <Step title="Approve access in your browser">
        OpenClaw opens Google's sign-in page, or prints the link on a remote host. Sign in with your Google AI Ultra account, keep **Use your Google Account to access generative AI capabilities** checked, and approve access. While it waits for the browser to return, the terminal also asks for the page's address, so a browser on another computer can finish sign-in too (see [Signing in from another computer](#signing-in-from-another-computer)).
      </Step>
      <Step title="Check the result">
        The terminal prints `Google AI Ultra plan connected (<email>)`. Without `--set-default`, it also prints the command that makes `google/gemini-helium` your default.
      </Step>
    </Steps>

  </Tab>

  <Tab title="Chat">
    <Steps>
      <Step title="Run /login in a private chat">
        In a private chat with OpenClaw (not a group), send:

        ```text
        /login google
        ```
      </Step>
      <Step title="Approve access at Google">
        Open the sign-in link. Sign in with your Google AI Ultra account, keep **Use your Google Account to access generative AI capabilities** checked, and approve access.
      </Step>
      <Step title="Send the address back if asked">
        If the browser is not on the Gateway host and no paired computer finishes the sign-in, the browser shows a page that can't load. Copy that page's full address (it starts with `http://127.0.0.1:8787`) and send it in the same private chat. OpenClaw replies `Got it. Finishing Google sign-in…` and hides the address in the saved chat history.
      </Step>
    </Steps>

  </Tab>
</Tabs>

<Note>
Sign-in waits up to 10 minutes, which leaves time to upgrade your plan at Google if needed.
</Note>

<a id="staying-signed-in" />

If Google sets an end date for your sign-in, the account row in **Models → Providers** shows **Sign in again by** `<date>`. When a sign-in ends, OpenClaw asks you to sign in again: the row shows **Sign-in expired** with a **Sign in again** button.

Every sign-in shows Google's consent screen, so signing in again before that date starts a new grant: Google sets a new end date, currently seven days after that sign-in. You don't need to remove OpenClaw from your Google Account first.

Signing in again with the same Google Account updates that account in place. Your models, auth order, and other settings stay as they are.

A run that starts after the sign-in has ended, for example a cron job, fails with a sign-in error and then tries your configured model fallbacks. It never waits for a prompt.

## Choose a model

The plan serves six model IDs:

| Model                 | Model ref                         | Also on a Gemini API key | When to pick it                           |
| --------------------- | --------------------------------- | ------------------------ | ----------------------------------------- |
| Gemini Helium         | `google/gemini-helium`            | Yes                      | Plan default for coding and reasoning.    |
| Gemini Hydrogen       | `google/gemini-4-hydrogen`        | Yes                      | Coding, tool use, and balanced reasoning. |
| Gemini Neon           | `google/gemini-4-neon`            | Yes                      | Harder reasoning tasks.                   |
| Gemini Carbon         | `google/gemini-4-carbon`          | Yes                      | Fast everyday work.                       |
| Gemini 3.5 Flash-Lite | `google/gemini-3.5-flash-lite`    | Yes                      | Short summaries, titles, and light tasks. |
| Gemini Flash-Lite     | `google/gemini-flash-lite-latest` | Yes                      | Same role as Gemini 3.5 Flash-Lite.       |

Each model has a 1,048,576-token context window and up to 65,536 output tokens.

To make a plan model your default in `openclaw.json`:

```json5
{
  agents: {
    defaults: {
      model: { primary: "google/gemini-helium" },
    },
  },
}
```

### Thinking levels

| Models                        | Levels                                                          |
| ----------------------------- | --------------------------------------------------------------- |
| Gemini Helium                 | `off`, `minimal`, `low`, `medium`, `adaptive`, `high`, `xhigh`  |
| Gemini Hydrogen, Neon, Carbon | `off`, `low`, `medium` (default), `adaptive`, `high`            |
| Gemini Flash-Lite models      | `off`, `minimal`, `low`, `medium` (default), `adaptive`, `high` |

- Only Helium offers `xhigh`. On other plan models, `xhigh` runs at `high`.
- Helium, Hydrogen, Neon, and Carbon cannot turn thinking off: `off` runs at the lowest level and hides the thinking.
- `adaptive` lets Google choose the thinking level for each request.
- The thinking level is a setting (`/think medium`), not part of the model ref. `google/gemini-4-neon-medium` is not a model; OpenClaw rejects it before sending and names `google/gemini-4-neon` with thinking `medium` instead.

Use Hydrogen or Flash-Lite for routine work to stretch your allowance. Larger reasoning models consume it faster. Start a fresh session when switching tasks.

Google Search grounding works on the plan through Gemini `web_search` and uses your plan allowance. See [Gemini search](/tools/gemini-search) for setup. Server-side Deep Research, File Search, image generation, and text-to-speech still need a Gemini API key.

Google's [pilot guide](https://ai.dev/connect) currently lists Google Search grounding as unsupported. OpenClaw uses the plan's Interactions endpoint, which accepts Google Search requests. Availability can change during the pilot; use a Gemini API key if Google refuses a plan search.

## Plan and Gemini API key together

You can keep a plan sign-in and a Gemini API key under the `google` provider at the same time.

- **Automatic model selection prefers the plan.** If your sign-in expires, plan models can disappear from `/model` even with a working API key.
- **To use API billing in one session**, send `/model google/gemini-4-neon@<key-profile> -s`. Replace `<key-profile>` with the saved profile ID from `openclaw models status`. Never paste the key into chat.
- **Image, video, and music generation use a Gemini API key.** The plan does not cover these requests. A key in the environment or provider config can be used and billed even when your auth order lists only the plan profile. With an explicit auth order, list a saved API-key profile in the order or bind it directly with `models.providers.google.apiKey` to use it for generation.
- **Memory embeddings and audio/video understanding also need a Gemini API key.** OpenClaw uses a compatible key instead of the plan sign-in. The same key-selection rules apply as for generation.
- **Image understanding works on the plan.** Choose a plan model for image understanding.
- **Gemini web search supports both.** Configured search API keys take precedence. Without one, OpenClaw uses your Google account, including a plan sign-in. The plan makes Gemini available in the normal search auto-detection order. Set `tools.web.search.provider` to `gemini` to select it explicitly. See [Gemini search](/tools/gemini-search) for key precedence and model selection.
- **Text-to-speech needs a configured API key.** It doesn't use your plan sign-in.
- **No surprise billing for model requests.** Without an explicit auth order that includes both routes, a plan model request never moves to your Gemini API key. This applies to plan limits, expired sign-ins, and other errors. Configured model fallbacks still apply.
- **Opt in to the key as a backup.** List both the plan profile and an API-key profile in the auth order. A plan-only order does not authorize retries on an inline provider key:

  ```bash
  openclaw models auth order set --provider google <plan-profile> <key-profile>
  ```

`google/gemini-4-neon` and `google/gemini-4-carbon` run on the plan or with a Gemini API key. API-key turns are billed at the standard paid-tier rates.

## Signing in from another computer

Google sends the browser back to `127.0.0.1` on the computer that runs the browser. OpenClaw finishes sign-in in one of these ways:

1. **Same computer.** The browser returns to OpenClaw and sign-in finishes. This also works for the Control UI open at a loopback address, such as `http://127.0.0.1:18789` on the Gateway host or through `ssh -L 18789:127.0.0.1:18789 user@gateway-host`.
2. **Paired computer.** If the computer with your browser is a connected OpenClaw node on macOS, Linux, or Windows, it receives the browser's return and sends only the one-time sign-in code to your Gateway. The sign-in stays on the Gateway host.
3. **SSH tunnel.** When you sign in from a terminal over SSH, OpenClaw prints a tunnel command. On the computer with the browser, run it before you open the sign-in link:

   ```bash
   ssh -L 8787:127.0.0.1:8787 user@gateway-host
   ```

4. **Paste.** Open the sign-in link in your normal browser. After you approve access, the browser opens a `127.0.0.1` page that can't load. That is expected. Copy the page's full address and paste it into the sign-in prompt, or send it in the private chat where you ran `/login google`. The prompt also accepts the address in quotes, or only its `code=…&state=…` part.

<Warning>
Do not copy a plan sign-in to another computer. Google binds each sign-in to a key on the computer that signed in, so a copied sign-in stops working. Sign in on the Gateway host.
</Warning>

## Check your allowance

Open **Models → Providers → Google** to see your **Monthly allowance**, the percentage left, and its reset date in local time.
You can also run `openclaw models status` or send `/status` in chat.

All plan models share this allowance. A missing readout means Google did not return usage data, not that your allowance is zero.
Chat keeps working when the usage check fails.

The model breakdown shows each model's share of your usage so far, not a separate allowance or limit.
For example, a model with a 100% share has handled all your usage, not exhausted your monthly allowance.

## Limits and errors

| Case                              | What you see                                                                | What to do                                                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Model or feature outside the plan | A notice that the model or feature isn't included, not an allowance notice. | Choose Helium, Hydrogen, Neon, Carbon, or Flash-Lite, disable the unsupported feature, or use a Gemini API key.                              |
| Unsupported region                | A notice that plan access isn't available in your region.                   | Check [supported regions](https://aistudio.google.com/docs/available-regions). Turn off VPNs or proxies routing through unsupported regions. |
| Monthly allowance used            | An allowance notice with Google's refresh countdown, when available.        | Wait for the refresh or use a Gemini API key. Switching plan models doesn't reset the allowance.                                             |
| Short burst limit                 | A temporary rate-limit pause.                                               | Let OpenClaw retry with short backoff.                                                                                                       |
| No eligible plan or account       | A notice that the account has no eligible Ultra plan.                       | Check the eligibility requirements above and the signed-in account, [upgrade to Ultra](https://ai.dev/ultra), or use a Gemini API key.       |

### Monthly plan allowance

Your Google AI Ultra plan has one monthly token allowance shared across all plan models, with a discount for cache hits. Other connected eligible apps draw from the same allowance. It is separate from your limits in the Gemini app, AI Studio, and Antigravity.

When you use the allowance, OpenClaw includes Google's refresh countdown when available, such as "It refreshes in 12 days, 4 hours." Without a countdown from Google, it omits that sentence. A monthly allowance notice does not start a burst retry loop.

Wait for the allowance to refresh, or use a Gemini API key. You can [claim the monthly Gemini API credits included with Ultra](https://aistudio.google.com/docs/google-ai-plans#claim-api-credits). Your Antigravity weekly limits remain separate and unaffected. See [Google's pilot guide](https://ai.dev/connect) for the current options.

### Short burst limits

Per-minute request limits are separate from the monthly allowance. OpenClaw retries these temporary limits with its normal short backoff. A monthly allowance notice does not start a burst retry loop. Gemini API-key rate-limit handling is unchanged.

### No eligible plan

If your subscription ended or Google finds no eligible plan, check that you signed in with the right account. [Upgrade to Ultra](https://ai.dev/ultra) or use a Gemini API key.

### Gemini permission removed

If Google no longer grants OpenClaw the Gemini permission, sign in again and keep **Use your Google Account to access generative AI capabilities** checked. Every sign-in shows Google's consent screen, so you can check it there.

OpenClaw checks each new sign-in with an immediate token renewal. If Google cannot verify the device proof, check the Gateway device's clock and sign in again.

### Google disabled OpenClaw's sign-in

If Google disables Gemini access for OpenClaw's sign-in, signing in again will not help. Use a Gemini API key instead.

### Temporary request failures

After sign-in or a plan upgrade, Google can report that a new permission has not taken effect yet. If the problem persists, wait a few minutes before trying again; you do not need to sign in again.

Before streaming starts, OpenClaw uses its normal retry policy for this permission delay and for HTTP 503 and 504 failures. For an expired access token, it renews the token and replays the request once. Retry limits and request deadlines still apply. Configured account or model fallback remains available after same-model retries stop.

## Sign out or disconnect

In **Models → Providers**, sign out of the account to remove the sign-in from this Gateway.

To also revoke OpenClaw's access at Google, remove OpenClaw at [Google Account Connections](https://myaccount.google.com/connections). OpenClaw notices the next time it renews access and asks you to sign in again.

## Privacy

- Your sign-in is stored on your Gateway host, and your Gateway talks to Google directly.
- When you send a sign-in address in chat, OpenClaw replaces it in the saved history with `[Google sign-in address hidden · <id>]`.
- Plan requests follow Google's [Gemini API Unpaid Services Terms](https://aistudio.google.com/docs/terms#unpaid-services): Google may use prompts and responses to improve its products. For Paid Services data terms, use a Gemini API key.

## Troubleshooting

<AccordionGroup>
  <Accordion title="You've used your Google AI Ultra plan allowance for Gemini in OpenClaw">
    All plan models and connected eligible apps share one monthly allowance. See [Monthly plan allowance](#monthly-plan-allowance) for refresh timing, included API credits, and separate Antigravity limits.
  </Accordion>

  <Accordion title="This Google account has no eligible Google AI Ultra plan">
    Check the [account eligibility requirements](#before-you-start), including family-plan restrictions. Pick the right account, [upgrade to Ultra](https://ai.dev/ultra), or use a Gemini API key.
  </Accordion>

  <Accordion title="Google sign-in finished without the Gemini permission">
    The **Use your Google Account to access generative AI capabilities** checkbox was cleared at Google, or the permission was removed later. Sign in again and keep it checked.
  </Accordion>

  <Accordion title="The browser opened a 127.0.0.1 page that can't load">
    This is expected when the browser runs on another computer than the Gateway, with no SSH tunnel or paired computer. Copy the page's full address (it starts with `http://127.0.0.1:8787`) and paste it into the sign-in prompt or your private `/login google` chat.
  </Accordion>

  <Accordion title="Send the address in a private chat with me, not in a group">
    Send the address in a private chat with OpenClaw. If OpenClaw replies `No Google sign-in is waiting for this address`, the sign-in timed out after 10 minutes or was replaced. Run `/login google` again.
  </Accordion>

  <Accordion title="This Google sign-in is not bound to this device">
    The sign-in was copied from another computer, or its device key is missing. Sign in again on this Gateway host.
  </Accordion>

  <Accordion title="Sign-in fails early with invalid_grant or invalid_dpop_proof">
    Enable automatic clock synchronization with Network Time Protocol (NTP) on the Gateway host or VM, then sign in again there. Don't copy credentials from another computer.
  </Accordion>

  <Accordion title="A Gemini model is missing on the plan">
    A plan account serves only the six models above. Without a Gemini API key, `openclaw models list` and the model picker show other Gemini models, such as `google/gemini-4-argon`, as unavailable. Add a Gemini API key to use them.
  </Accordion>

  <Accordion title="Image, video, or music generation is missing on the plan">
    The plan does not cover Google's image, video, or music generation models. With a plan sign-in and no Gemini API key, OpenClaw does not offer Google for `image_generate`, `video_generate`, or `music_generate`. Add a Gemini API key to use them.
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Google (Gemini)" href="/providers/google" icon="sparkles">
    Gemini API key setup, Vertex AI, multimodal tools, and advanced configuration.
  </Card>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Provider setup, auth order, and failover.
  </Card>
  <Card title="Models" href="/concepts/models" icon="cpu">
    Default models, aliases, and fallbacks.
  </Card>
  <Card title="Thinking" href="/tools/thinking" icon="brain">
    Thinking levels and how to set them.
  </Card>
</CardGroup>
