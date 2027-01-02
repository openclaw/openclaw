---
summary: "Use your Google AI Ultra plan to run Gemini models from Google in OpenClaw"
title: "Google AI Ultra plan"
sidebarTitle: "Google AI Ultra plan"
doc-schema-version: 1
read_when:
  - You want to run Gemini models in OpenClaw with your Google AI Ultra subscription
  - You need help with remote sign-in, staying signed in, the monthly plan allowance, or disconnecting your Google Account
---

Sign in with your Google Account to run Gemini models on your Google AI Ultra
plan at no extra cost, within Google's monthly token allowance shared across all
plan models. The plan and a Gemini API key are two sign-in methods of the same
`google` provider, so model refs stay `google/<model>`.

Google's [pilot guide](https://ai.dev/connect) covers eligibility and limits. The
pilot ends January 9, 2027. You need a Google AI Ultra subscription and the
bundled `google` plugin enabled.

## Sign in

You can connect more than one Google Account; each is labeled with its email.
Check that Google's consent screen shows **OpenClaw**, never Antigravity, and
don't reuse Antigravity logins or tokens. At Google, sign in with your Ultra
account, keep **Use your Google Account to access generative AI capabilities**
checked, and approve access. Sign-in waits up to 10 minutes.

<Tabs>
  <Tab title="Control UI">
    <iframe
      style={{ width: "100%", height: "auto", aspectRatio: "16 / 9", border: 0, borderRadius: "8px" }}
      src="https://www.youtube-nocookie.com/embed/wD-XggdTrJg"
      title="Sign in with Google AI Ultra in the OpenClaw Control UI (51 seconds)"
      allow="encrypted-media; picture-in-picture"
      referrerPolicy="strict-origin-when-cross-origin"
      allowFullScreen
    ></iframe>

    Go to **Models → Add a provider → Google → Sign in with Google (AI Ultra)** and approve access. The account appears under **Models → Providers**. Signing in does not change your default model.

  </Tab>

  <Tab title="CLI">
    ```bash
    openclaw models auth login --provider google
    ```

    Sign in with Google is the default method. Add `--set-default` to make `google/gemini-helium` your default model, or pass `--method api-key` to add a Gemini API key instead. OpenClaw opens Google's sign-in page, or prints the link on a remote host, and also accepts the returned address (see [Signing in from another computer](#signing-in-from-another-computer)). On success it prints `Google AI Ultra plan connected (<email>)`.

  </Tab>

  <Tab title="Chat">
    In a private chat with OpenClaw (not a group), send:

    ```text
    /login google
    ```

    Open the sign-in link and approve access. If the browser is not on the Gateway host and no paired computer finishes sign-in, the browser shows a page that can't load. Copy its full address (it starts with `http://127.0.0.1:8787`) and send it in the same chat. OpenClaw replies `Got it. Finishing Google sign-in…` and hides the address in saved history.

  </Tab>
</Tabs>

<a id="staying-signed-in" />

When Google sets an end date for your sign-in, the account row in
**Models → Providers** shows **Sign in again by** `<date>`, then **Sign-in
expired** after it passes. Use **Sign in again** to renew; Google sets a new end
date, currently seven days later. Signing in again with the same account updates
it in place and keeps your settings. A run that starts after the sign-in has
ended, such as a cron job, fails with a sign-in error and tries your configured
model fallbacks.

## Choose a model

The plan serves these models. A Gemini API key can also use them.

| Model                 | Model ref                         | When to pick it                                              |
| --------------------- | --------------------------------- | ------------------------------------------------------------ |
| Gemini Helium         | `google/gemini-helium`            | Plan default for everyday coding and interactive agent work. |
| Gemini Hydrogen       | `google/gemini-4-hydrogen`        | Fast everyday work.                                          |
| Gemini Neon           | `google/gemini-4-neon`            | Deeper reasoning for coding and tool use.                    |
| Gemini Carbon         | `google/gemini-4-carbon`          | Harder reasoning tasks.                                      |
| Gemini 3.5 Flash-Lite | `google/gemini-3.5-flash-lite`    | Short summaries, titles, and light tasks.                    |
| Gemini Flash-Lite     | `google/gemini-flash-lite-latest` | Short summaries, titles, and light tasks.                    |

```json5
{
  agents: {
    defaults: {
      model: { primary: "google/gemini-helium" },
    },
  },
}
```

For everyday tasks, Helium, Hydrogen, and Flash-Lite stretch your allowance.
Larger reasoning models use it faster. Other Gemini models, such as
`google/gemini-4-argon`, show as unavailable without a Gemini API key. See [Google (Gemini)](/providers/google) and
[Thinking](/tools/thinking).

## Switch Google accounts

Find your profile ID with `openclaw models status`. In a private Gemini chat,
send `/model @google:work` with your ID to keep the model and switch accounts.
During automatic fallback, choose both with
`/model google/gemini-4-neon@google:work -s`. Check `/status` for the selected
plan's monthly allowance. A Gemini API key has no plan allowance.

## Plan and Gemini API key together

| Feature                                                | Plan sign-in        | Gemini API key                 |
| ------------------------------------------------------ | ------------------- | ------------------------------ |
| Chat models listed above                               | Yes (preferred)     | Yes                            |
| Image understanding                                    | Yes                 | Yes                            |
| Gemini web search (Google Search grounding)            | Yes, uses allowance | Yes, preferred when configured |
| Image, video, and music generation                     | No                  | Yes                            |
| Memory embeddings, audio and video understanding       | No                  | Yes                            |
| Text-to-speech, server-side Deep Research, File Search | No                  | Yes                            |

With both accounts saved, automatic selection prefers the plan. If your sign-in
expires, plan models can disappear from `/model` even with a working API key.

To use API billing in one session, send
`/model google/gemini-4-neon@<key-profile> -s`. Replace `<key-profile>` with the
saved profile ID from `openclaw models status`. Never paste the key into chat.

To let OpenClaw switch from the plan to API billing when you reach the allowance
or your sign-in expires, list both accounts in your auth order.

```bash
openclaw models auth order set --provider google <plan-profile> <key-profile>
```

Generation, embeddings, and media understanding can use and bill a key from the
environment or provider config even when your auth order lists only the plan.
With an explicit auth order, list a saved API-key profile or bind it with
`models.providers.google.apiKey`.

For web search, set `tools.web.search.provider` to `gemini`; see
[Gemini search](/tools/gemini-search). Google's pilot guide lists grounding as
unsupported, so use an API key if Google refuses a plan search.

## Signing in from another computer

Sign-in ends on a `127.0.0.1` page on the computer that runs the browser. To finish it, use one of these:

1. **Same computer**, including the Control UI at a loopback address such as
   `http://127.0.0.1:18789` or through `ssh -L 18789:127.0.0.1:18789 user@gateway-host`.
2. **Paired computer.** A connected OpenClaw node on macOS, Linux, or Windows
   receives the return and sends only the one-time code to the Gateway.
3. **SSH tunnel.** Run the printed command before opening the link:

   ```bash
   ssh -L 8787:127.0.0.1:8787 user@gateway-host
   ```

4. **Paste.** After approving, copy the full address of the `127.0.0.1` page
   that can't load and paste it into the prompt, or send it in your private
   `/login google` chat. Quoted addresses or only the `code=…&state=…` part also work.

<Warning>
Do not copy a plan sign-in to another computer. Each sign-in is bound to a key on the computer that signed in. Sign in on the Gateway host.
</Warning>

## Check your allowance

Expand **Models → Providers → Google** to see each signed-in account's
**Monthly allowance**, percentage left, and reset date. All plan models on
the same account share that allowance. The model breakdown shows each
model's share of usage.

If you see **Limits for one account**, only one [usage reading](/concepts/usage-tracking#account-scoped-quotas)
is available. `openclaw models status` and `/status` also show the monthly
allowance. If Google returns no usage data, chat keeps working.

## Limits and errors

| Case                              | What you see                                                                                                              | What to do                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Model or feature outside the plan | A notice that the model or feature isn't included, not an allowance notice.                                               | Choose Helium, Hydrogen, Neon, Carbon, or Flash-Lite, disable the unsupported feature, or use a Gemini API key.                              |
| Unsupported region                | A notice that plan access isn't available in your region.                                                                 | Check [supported regions](https://aistudio.google.com/docs/available-regions). Turn off VPNs or proxies routing through unsupported regions. |
| Monthly allowance used            | `You've used your Google AI Ultra plan allowance for Gemini in OpenClaw`, with Google's refresh countdown when available. | Wait for the refresh or use a Gemini API key. Switching plan models doesn't reset the allowance.                                             |
| Short burst limit                 | A temporary rate-limit pause.                                                                                             | Wait; OpenClaw retries.                                                                                                                      |
| No eligible plan or account       | `This Google account has no eligible Google AI Ultra plan`                                                                | Check your account and [Google's guide](https://ai.dev/connect), [upgrade to Ultra](https://ai.dev/ultra), or use a Gemini API key.          |

### Monthly plan allowance

One monthly token allowance covers all plan models and other connected eligible
apps, with a discount for cache hits. It is separate from your Gemini app, AI
Studio, and Antigravity limits. If a [fallback model](/concepts/model-failover) remains
when one account runs out after tools finish, OpenClaw can try another eligible
account first and reuse the tool results.
If the limit stops the reply, OpenClaw shows Google's refresh countdown when available. You can
[claim the monthly Gemini API credits included with Ultra](https://aistudio.google.com/docs/google-ai-plans#claim-api-credits).

### Temporary request failures

After sign-in or a plan upgrade, a new permission can take a few minutes to work.
Wait and try again. You do not need to sign in again.

## Sign out or disconnect

In **Models → Providers**, select the account:

- **Sign out on this device** removes the sign-in from this Gateway only.
- **Disconnect Google Account** also asks Google to remove OpenClaw's access. If
  Google cannot do that now, the sign-in stays saved and OpenClaw shows the error.

You can also remove OpenClaw at
[Google Account Connections](https://myaccount.google.com/connections); OpenClaw
asks you to sign in again at its next renewal.

## Privacy

- Your sign-in is stored on the Gateway host, which talks to Google directly.
- Sign-in addresses sent in chat are saved as `[Google sign-in address hidden · <id>]`.
- Plan requests follow Google's [Gemini API Unpaid Services Terms](https://aistudio.google.com/docs/terms#unpaid-services):
  Google may use prompts and responses to improve its products. For Paid
  Services data terms, use a Gemini API key.

## Troubleshooting

<AccordionGroup>

  <Accordion title="Google sign-in finished without the Gemini permission">
    The **Use your Google Account to access generative AI capabilities** checkbox was cleared or the permission was removed. Sign in again and keep it checked.
  </Accordion>

  <Accordion title="Google disabled OpenClaw's sign-in">
    Signing in again will not help. Use a Gemini API key.
  </Accordion>

  <Accordion title="The browser opened a 127.0.0.1 page that can't load">
    Expected when the browser runs on another computer with no SSH tunnel or paired computer. Paste the full address (it starts with `http://127.0.0.1:8787`) into the prompt or your private `/login google` chat.
  </Accordion>

  <Accordion title="Send the address in a private chat with me, not in a group">
    Send it in a private chat. If OpenClaw replies `No Google sign-in is waiting for this address`, the sign-in timed out after 10 minutes or was replaced. Run `/login google` again.
  </Accordion>

  <Accordion title="This Google sign-in is not bound to this device">
    The sign-in was copied from another computer or its device key is missing. Sign in again on this Gateway host.
  </Accordion>

  <Accordion title="Sign-in fails early with invalid_grant or invalid_dpop_proof">
    Enable automatic clock synchronization (NTP) on the Gateway host or VM, then sign in again there.
  </Accordion>

  <Accordion title="Google could not revoke access right now">
    Select **Disconnect Google Account** again later, or remove OpenClaw at [Google Account Connections](https://myaccount.google.com/connections) and select **Sign out on this device**.
  </Accordion>

  <Accordion title="Image, video, or music generation is missing on the plan">
    With only a plan sign-in, OpenClaw does not offer Google for `image_generate`, `video_generate`, or `music_generate`. Add a Gemini API key.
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
</CardGroup>
