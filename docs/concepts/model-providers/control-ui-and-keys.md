---
summary: "Add provider accounts and API keys in Settings → Models, test them, and rotate several keys"
read_when:
  - You are adding or replacing provider keys in the Control UI
  - You are configuring multiple API keys or rotation
title: "Control UI and API keys"
---

## Configure providers in the Control UI

Open **Settings → Models**. Only admins can change model settings; other people can view them.
With read-only access, choose **Browse providers** to search accounts without running local discovery.

Choose **+ Add provider** beside Refresh to search provider accounts, runtime setup,
detected models, and manual connections in one dialog. Eight popular choices appear
first, followed by the remaining choices. **Local models** narrows the list to
local-capable provider setup categories and combines with your search.

Choose a provider to continue with its existing sign-in, connection, or reviewed
setup in the same dialog. Breadcrumb navigation returns to the catalog after any
required cancellation settles, preserving your search and filter. Runtime downloads
still require their existing review and consent steps.

If this agent already has a model, **Save API key** checks the key without switching
models. **Test & use** verifies a model and selects it for this agent. If the agent
has no model yet, saving a new provider key also tries to select the first model.
You can cancel a pending model check. If the key was already saved, cancelling
the check does not remove it.
After verification, **Back to Models** closes setup and returns to Settings.

| To do this                       | Choose                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Save a sign-in or API key        | **+ Add provider**                                                                                                                   |
| Reconnect an account             | **Sign in again** beside its name, with the same account                                                                             |
| Change an API key                | **Replace** beside the account. With several keys, choose **Set API key** and pick the account                                       |
| Check that an account works      | **Test access**. This also runs when you save a key                                                                                  |
| See latency or the type of error | **Test connection**. This makes a real request and can use a few tokens                                                              |
| Reload all provider data         | **Refresh**                                                                                                                          |
| Remove a sign-in or key          | **Remove saved access**. Model defaults and connection settings stay                                                                 |
| Remove a provider's settings     | **Remove provider**. This deletes its settings and configured models, but not your model defaults or models on the provider's server |

- If the provider rejects a key, the key stays saved and the form shows the reason. Paste a different key.
- If a check cannot finish, the key stays saved. Try **Test access** again.
- Keys from environment variables or config are shown here, but you change them at their source.
- **Models** in the page header shows the detected AI access, with the sign-in method and email address. Keys and tokens stay hidden.

For the CLI commands, see [Auth profiles](/cli/models#auth-profiles).

### Defaults

The **Defaults** card sets the primary model, utility model, first fallback for each, thinking level, and Fast mode. Changes save automatically to `agents.defaults`.

- For the utility model, **Auto** clears your choice and **Disabled** turns the utility model off. Both keep its fallbacks.
- Each fallback selector changes only the first fallback. **No fallback model** removes the whole list and shows how many models that is.
- To manage the full list, use `openclaw models fallbacks`. For the utility model, edit `agents.defaults.utilityModel.fallbacks`.

## API key rotation

Set several keys for one provider with these environment variables, highest priority first:

<a id="key-sources-and-priority" />

| Variable                       | Use                                           |
| ------------------------------ | --------------------------------------------- |
| `OPENCLAW_LIVE_<PROVIDER>_KEY` | One key that overrides the others             |
| `<PROVIDER>_API_KEYS`          | A list, separated by commas or semicolons     |
| `<PROVIDER>_API_KEY`           | The primary key                               |
| `<PROVIDER>_API_KEY_*`         | Numbered keys, such as `<PROVIDER>_API_KEY_1` |

The `google` provider also uses `GOOGLE_API_KEY` as a fallback. `google-vertex` does not use Gemini keys.

<a id="when-rotation-kicks-in" />

OpenClaw tries the next key only after a rate-limit or quota error. Any other error fails at once. If every key fails, you see the last error.

<a id="plugin-owned-provider-behavior" />

## Related

- [Model failover](/concepts/model-failover)
- [Models CLI](/cli/models)
- [Provider plugins](/plugins/sdk-provider-plugins) for plugin authors
