# AI providers

Operator's agents think with the models of the providers you give it a key for. You add a key
once; Operator finds out which models that key can use, picks them according to your routing
mode, and keeps working when a model is retired, rate-limited or briefly down.

## Supported providers

| Provider | How it is added |
|---|---|
| Claude (Anthropic), OpenAI, Gemini (Google) | Connections → AI providers, or `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` in the environment |
| DeepSeek, Grok (xAI), OpenRouter, Perplexity, Mistral | Same: an OpenAI-compatible API, enabled when its key is present |
| A local model (Ollama, LM Studio and other OpenAI-compatible servers) | Enabled in Connections, or `OLLAMA_HOST`; costs nothing per call |

Keys you type into Operator are stored in the macOS keychain (service `operator`, one entry per
provider) and are read from there by the background service. They are never written to Operator's
files, logs or diagnostic exports. Keys stored by 17.1 are read from the same keychain entries, so
an upgrade keeps them.

## One shared configuration

Before v18 the app, the agents and the Chrome extension each kept their own model settings, and a
change reached running agents only after a restart. In v18 the background service holds one
versioned configuration (providers, routing mode, preferred model, limits). The app edits it; the
agents rebuild their router when it changes; a task that is already running finishes on the
revision it started with, and each task records the revision, provider and model it used. The
extension, when connected to the app, uses the same configuration instead of its own. The v17
`~/.operator/providers.json` is migrated into it once (Health → Shared settings shows whether that
happened).

## Model discovery

Operator does not rely on model names built into the app. For each provider it reads the list of
models the key can use, records what it learned in `~/.operator/providers/registry.json` (listed,
verified, capabilities, prices where published, the last error and when), and chooses defaults from
that list: the newest generation, stable versions before previews, and never one the provider has
told it is gone. The few built-in names are used only when discovery is impossible (no network on
first start), and the Providers card says so.

## Routing modes

| Mode | Chooses |
|---|---|
| Maximum intelligence | The most capable model available |
| Balanced | Capability weighed against price and speed |
| Fastest | The lowest observed latency |
| Lowest cost | The cheapest model that can do the job |
| Local first | A local model when one is configured, then the others |
| Preferred model | The model you pick, then the others as fallbacks |
| Custom routes | Your own route table (kept from v17 `routes`) |

## Limits and paid fallbacks

You can set a monthly limit and a per-task limit (an agent task stops before it spends more on
models than that). Over the monthly limit only models that cost nothing per call are used; with
none configured, tasks stop with a budget error that says so.

**Operator never moves to a more expensive model without your permission.** When a model is
retired and the provider names a replacement, Operator uses the replacement only if it costs no
more (from the provider's published prices, otherwise by its tier). If it costs more, the
*Paid fallback* setting decides: **Ask** (the default: you are asked once, and another configured
model answers meanwhile), **Allow**, or **Never**.

## What happens when a provider fails

Every failure is classified once (`packages/providers/errors.js`) and handled by what it means:

| Kind | Example | What Operator does |
|---|---|---|
| Model unavailable | 404 "has been retired, please use X-2" | Marks the model unavailable (kept across restarts), uses the named replacement under the rules above, tells you once |
| Authentication | 401 "invalid or expired key" | Stops using that provider until the key changes, tells you to renew it; other providers carry on |
| Quota | "exceeded your current quota", credit balance | Same as authentication: only you can fix it |
| Rate limit, overloaded | 429 with Retry-After, 529/503 | Waits the time the provider asks for on that model, uses another meanwhile |
| Server error, timeout, network | 5xx, no answer, an HTML error page instead of JSON | Tries another provider; the task waits and retries without using up its attempts |
| Context too long | "prompt is too long" | Moves to a model with a larger context |
| Malformed request, content policy | 400, safety refusal | Not routed around: another provider would refuse it too, and safety refusals are respected |

The Providers cards in Connections and the Health Center show, per provider: whether the key is
present and accepted, which models were found, the last error in plain words, and the action that
fixes it.

## The Chrome extension uses the same models (18.1)

When the extension is connected to the app, its browser engine plans each step through the app's
`models` endpoint (`apps/core/modelEndpoint.js`), served by the agent host and callable only by the
Chrome native host. A browser task therefore gets the same keys (from the keychain; the extension
never sees them), the same fallback order, circuit breakers, spending limit and data boundary
whether it was started in the app or in the side panel.

- **Tasks from the app** always use the app's models. If the app cannot be reached, the step waits
  and is retried; the extension's own key is never used for them.
- **Side-panel tasks** use the app's models too, unless you chose otherwise in the extension's
  settings: a model you picked there, your own backend, or an OpenAI-compatible server stay yours.
  The built-in default model is not counted as a choice. When the app is closed, or has no model
  that can take the request, the extension's own key is used, when one is set, as before 18.1.

A failure keeps its kind across the bridge. The engine handles it the same way in both interfaces:

- An **overloaded, rate-limited or unreachable** provider (and a server error or timeout) is retried
  in place: 2, 5, 10, 20, 30 and 60 seconds apart, or after the provider's own Retry-After when that
  is longer, up to two minutes. Meanwhile the task shows **Retrying**, the provider and model, and
  when it tries next. Pausing or stopping the task ends the wait at once.
- After the sixth retry, or at once for a refused key, a used-up quota or budget, no usable model,
  or a content-policy refusal, the task fails, and says why and what to do. A task from the app then
  goes back to the app's own recovery (`apps/core/recovery.js`), which may queue it again later. The
  task then shows **Retrying** with the time of the next try, never a stale **In progress**.

## Gemini

v18 fixes two Gemini-specific problems: the default model was a hard-coded `gemini-2.5-pro`, which
Google no longer offers to new keys (it now comes from discovery), and tool calls dropped Gemini's
*thought signatures*, which newer Gemini models need back on the next turn (they are now kept and
returned exactly). The `models/` prefix Google uses in names and errors is normalised.

## Tests

`tests/unit/providers-v18.test.js` covers classification, retired-model replacement and the price
rule, refused keys, budget limits, discovery, the shared configuration and live changes, Gemini
signatures, and unreadable replies through the real adapters; `tests/integration/config-sync.test.js`
covers the configuration across the app, the agents and the extension.
