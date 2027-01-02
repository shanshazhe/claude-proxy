# claude-proxy

A local gateway for Claude Code. Access GPT through ChatGPT / Codex device authorization or an OpenAI API key, and access Claude, GPT, Gemini and other eligible models through GitHub Copilot device authorization. Includes dynamic model discovery, a local login page, protected Claude CLI routing and Statusline setup, optional current-user macOS service registration, gateway-maintained Project Code Memory, tool and image conversion, streaming responses, Online Summary of large tool outputs, and comprehensive cache compatibility.

## Contents

- [Overview and architecture](#overview-and-architecture)
- [Prerequisites](#prerequisites)
- [Starting the proxy](#starting-the-proxy)
- [Login and credentials](#login-and-credentials)
- [Configuring Claude CLI](#configuring-claude-cli)
- [Configuring Statusline](#configuring-statusline)
- [Registering a macOS service](#registering-a-macos-service)
- [Gateway-maintained Project Code Memory](#gateway-maintained-project-code-memory)
- [Installing Coding Discipline](#installing-coding-discipline)
- [Peer Consult (experimental)](#peer-consult-experimental)
- [Model selection and API](#model-selection-and-api)
- [Streaming, tools, images, and reasoning](#streaming-tools-images-and-reasoning)
- [Built-in WebSearch](#built-in-websearch)
- [Cache behavior](#cache-behavior)
- [Online Summary](#online-summary)
- [Environment variables](#environment-variables)
- [Security and troubleshooting](#security-and-troubleshooting)
- [Offline tests](#offline-tests)
- [License](#license)

## Overview and architecture

```text
Claude Code / Anthropic Messages client
                    │
             127.0.0.1:8082
                    │
          POST /v1/messages
           ┌────────┴─────────────┐
           │                      │
       GPT models             Claude models
      Pi AI adapter          Pi AI adapter
   OpenAI Responses       Anthropic Messages
           │                      │
 OpenAI API or Codex        GitHub Copilot
```

- Peer review diffs use the pinned `diff@8.0.4` (jsdiff), installed by the same `npm ci`.
- Inference uses the pinned `@earendil-works/pi-ai@1.7.0`: OpenAI / Codex Responses for GPT, Anthropic Messages, Responses or Chat Completions for GitHub Copilot, and Chat Completions for NVIDIA Build. Pi owns provider streaming, SSE framing, and supported effort selection; the gateway bridges Anthropic Messages JSON / SSE, preserving client-visible context errors, signed reasoning replay, and downstream backpressure. The gateway does not execute client tools.
- All three paths use Pi's model registry and `Models.stream()` with a normalized transcript. The gateway routes by catalog provider and API metadata.
- Token counting and server search are separate operations. Counting uses the native read-only endpoint where registered and a marked local estimate otherwise; it never invokes generation. Search uses a registered Pi-backed capability on the same account.
- `/v1/models` merges the live catalogs for the configured credentials. Pi's bundled metadata can describe a listed model but does not make unavailable models appear.
- The local page (`/`, also `/login`) has a **Login** tab for device authorization and API keys, a **Settings** tab for shared gateway settings, including Online Summary and macOS service registration, and a **Claude Code** tab for CLI routing and Statusline setup, and the gateway-maintained Project Code Memory switch, and a **Prompt Cache** tab with per-model cache hit rates. It does not collect account passwords. Login, credential storage, and the `OPENAI_API_KEY` override priority remain gateway-managed.
- The proxy remains CommonJS and loads the official Pi package through dynamic `import()`. `npm ci` installs it without a local patch. The gateway uses Pi's public hooks to preserve Claude-native fields, map available upstream errors, and collect native items for replay and WebSearch; it does not rewrite upstream SSE. Responses requests use Pi's tool schema defaults. If the client explicitly enables thinking without an effort, the gateway asks Pi for `medium`; Pi applies the model's supported level. The gateway rejects completed generation turns whose text or tool calls appear only in a Responses terminal event, rather than synthesizing content missing from Pi's output. For nested context-limit errors intercepted by the OpenAI SDK, it observes the structured code without modifying the SSE bytes, so Claude Code can compact and retry.

Source layout: `lib/` contains provider, login, secure storage, setup, and cache modules; `web/login.html` is the local page; `mac/` and `windows/` contain platform proxies and launchers; `scripts/` contains feature-toggle utilities; and `test/` contains offline tests. The two `proxy.js` files are identical.

## Prerequisites

1. **Node.js 22.19.0+ and npm** (or a newer supported LTS release meeting the same minimum). The package declares `engines.node >=22.19.0`; install its pinned runtime dependencies with `npm ci`. The launchers retain `--use-system-ca` to include trusted system certificates while keeping TLS verification enabled. The implementation also requires built-in `fetch`, Web Streams, `structuredClone`, and related APIs.
2. To use the CLI configuration button, install **Claude Code** first and ensure the CLI can be found by the version probe. The gateway does not install it automatically.
3. At least one type of upstream access:
   - A ChatGPT account that supports Codex device authorization and the requested models, or an OpenAI API key with API quota.
   - A GitHub account with Copilot access and permission to use the selected model.
4. Network access to the relevant official authorization and API services, and an available local port **8082**.

Successful login does not grant access to every model. Subscriptions, organization policies, model availability, regions, and quotas are controlled by the upstream service; the gateway does not bypass these restrictions. ChatGPT subscriptions and OpenAI API billing are separate access methods.

## Starting the proxy

Run the following commands from the project root. Run `npm ci` before the first launch and after updating the dependency lockfile; this also applies when using the direct-start examples. Both launchers and the direct-start examples below enable `--use-system-ca`, so the proxy trusts system-installed CAs (including trusted enterprise certificates) without disabling TLS verification. If the required CA is not in the system trust store, install it there or set `NODE_EXTRA_CA_CERTS` to a trusted PEM certificate bundle before starting the proxy.

### macOS / Linux

```bash
node --version
npm ci
bash mac/start-proxy.sh
```

Or run the proxy directly:

```bash
node --use-system-ca mac/proxy.js
```

The launcher runs the proxy in the foreground. Keep the terminal open and press `Ctrl+C` to stop it. Then open:

```text
http://127.0.0.1:8082/
```

### Windows

From Command Prompt:

```bat
node --version
npm ci
windows\start-proxy.bat
```

The batch launcher uses `start /min node` to start a separate process. To view logs and stop the proxy explicitly, run it in the foreground instead:

```bat
node --use-system-ca windows\proxy.js
```

Open `http://127.0.0.1:8082/`. The launchers do not install services or modify CLI settings; configuration is performed explicitly through the page button.

The proxy listens only on `127.0.0.1:8082`. There is no environment variable for changing the port or enabling a remote listener. Do not start both platform proxies at once.

After listening succeeds on **macOS + zsh or Windows PowerShell**, the proxy automatically checks/installs the [capacity launcher function](#automatic-gpt-capacity-on-session-start) in `~/.zshrc` or Windows PowerShell's `$PROFILE.CurrentUserAllHosts`. An identical existing block is adopted without rewriting the file or creating a backup. Linux skips this installation without reading shell or feature configuration files. Installation conflicts only warn; they do not stop the proxy. A failed port bind never triggers shell installation.

## Login and credentials

### ChatGPT / Codex device authorization

1. Click **Login ChatGPT** on the **Login** tab.
2. Copy the device code and open the official OpenAI authorization link shown on the page.
3. Complete authorization at `https://auth.openai.com/codex/device`. Enter your account password only on the official website.
4. Return to the local page and wait for polling to report completion. Start again if the code expires or authorization fails.

Device login stores an `openai-codex` credential. Expired credentials are refreshed automatically at runtime, and Codex requests use the ChatGPT account ID from the token.

### GitHub Copilot device authorization

1. Click **Login Copilot** and copy the device code.
2. Complete GitHub authorization at `https://github.com/login/device`.
3. The local page polls the flow. After authorization, the proxy validates Copilot access and saves the credentials.

The proxy exchanges the GitHub login token for a short-lived Copilot API token. `/v1/models` lists the account's eligible Copilot chat models, not just Claude. The gateway uses each model's advertised Anthropic Messages, Responses, or Chat Completions endpoint. Eligibility still depends on the account's model picker and policies; non-chat models and models that explicitly do not support tool calls are not listed.

Existing Claude IDs such as `anthropic/claude-sonnet-5.5` stay unchanged. Other Copilot models use `anthropic/github-copilot/<model-id>` in Claude Code, so a GPT model from Copilot and the same GPT model from OpenAI/Codex appear separately. Copilot models use the Copilot login only. After updating and restarting the proxy, open a fresh Claude Code session and use `/model` to see the updated catalog.

**Logout.** Once ChatGPT or Copilot is configured, a **Logout** button appears next to its Login button. ChatGPT logout deletes the saved device login (`openai-codex`) and any saved OpenAI key (`openai`); Copilot logout deletes `github-copilot`. The model catalog refreshes without a restart. `OPENAI_API_KEY` in the proxy environment is not affected, and the official accounts stay signed in on their websites.

### OpenAI API key environment override

Set `OPENAI_API_KEY` in the process environment before starting the proxy. It takes precedence over stored ChatGPT credentials, is not saved through the web page, and is not written to Claude settings.

```bash
# This is a placeholder. Use your own secure environment-injection method.
OPENAI_API_KEY='<your-api-key>' node --use-system-ca mac/proxy.js
```

Do not put real keys in the repository, screenshots, or shared command history. On Windows, set the variable in the current terminal or through the system environment-variable settings before starting the proxy. Restart the proxy after changing its environment variables.

### NVIDIA Build API key

On the **Login** tab, use **NVIDIA Build → Add API key**. The proxy validates the key with NVIDIA, stores it locally (not in Claude settings), and refreshes its model catalog without a restart. Only one key is kept: saving a new key replaces the saved one, and **Clear** (next to **Add API key**, shown once a key is saved) deletes it. The page shows the saved key by its last four characters. `NVIDIA_API_KEY` takes precedence over the saved key and disables editing from the page.

All NVIDIA inference requests and model discovery use the saved key. NVIDIA inference requests share one paced send schedule (default `NVIDIA_GLOBAL_RPM=100`, `NVIDIA_GLOBAL_BURST=1`). Set the RPM no higher than your provider quota; `0` disables local pacing. An upstream error terminates only that request and returns the error unchanged (e.g. HTTP 429 for JSON, `rate_limit_error` on an open SSE stream); no retry, model switch or cooldown is triggered, and the saved key is never changed by upstream responses.

The gateway merges NVIDIA Build chat models into `/v1/models`. Start a new Claude Code session if `/model` still shows the old catalog. Examples: `anthropic/z-ai/glm-5.3-flash` and `anthropic/nvidia/nemotron-3.5-super-vl-120b-a12b`.

This path uses Pi's NVIDIA Chat Completions provider. Tool and image support vary by model. Token counting is a local estimate; built-in WebSearch uses the bundled Web Access backend automatically. An existing `CLAUDE_CODE_MAX_CONTEXT_TOKENS` override is not recalculated when switching models, so keep it within the selected model's limits for long sessions.

### Z.ai Coding Plan API keys

Z.ai has two Coding Plan endpoints, taken from Pi's bundled providers. Their keys are not interchangeable. On the **Login** tab, select the matching endpoint in the **Additional Provider API Keys** dropdown:

| Dropdown option | Provider | Endpoint | Environment override |
| --- | --- | --- | --- |
| **Z.ai (global)** | `zai` | `https://api.z.ai/api/coding/paas/v4` | `ZAI_API_KEY` |
| **Z.ai Coding CN** | `zai-coding-cn` | `https://open.bigmodel.cn/api/coding/paas/v4` | `ZAI_CODING_CN_API_KEY` |

Paste the key and click **Save API key**. Each endpoint keeps one key: saving replaces it, and **Clear saved key** deletes it. The page checks only the key format; the first model request verifies the key with Z.ai. The page shows only the last four characters. When an environment override is set, key controls for that endpoint are read-only.

Once a key exists, the gateway adds that endpoint's models from Pi's bundled catalog to `/v1/models`; there is no upstream model list call. Both endpoints share model names, so IDs carry the provider, for example `anthropic/zai/glm-5.3` and `anthropic/zai-coding-cn/glm-5.3`; the vendor name (`glm-5.3`) is what is sent upstream.

**Caching.** Like Pi, the gateway relies on Z.ai's automatic prompt prefix caching and sends no `prompt_cache_key`, retention field, or `cache_control`, even if `PI_CACHE_RETENTION=long` is set. Cache reads come from `usage.prompt_tokens_details.cached_tokens`, are returned as `cache_read_input_tokens`, logged as `Prompt cache usage`, and shown on the **Prompt Cache** tab. Z.ai reports no cache writes. Keeping the system prompt and tools unchanged keeps the prefix cacheable.

**Thinking.** When the client enables or adapts thinking, the request sends Z.ai `thinking` with `clear_thinking: false` and, on models that support it, `reasoning_effort` from `output_config.effort` (default medium, clamped to the model). Otherwise thinking is disabled. Earlier reasoning is not sent back upstream. Token counting is a local estimate, built-in WebSearch uses the bundled Web Access backend, and upstream errors such as 429 are returned without a retry.

### DeepSeek API key

DeepSeek uses Pi's `deepseek` provider (`https://api.deepseek.com`, models `deepseek-flash` and `deepseek-v4-pro`). Select **DeepSeek** in the same dropdown: one key, a format check only (the first model request verifies it), `DEEPSEEK_API_KEY` as the environment override, models from Pi's bundled catalog shown as `anthropic/deepseek/deepseek-v4-pro`, local token estimates and Web Access search, and no retry on upstream errors.

**Caching.** DeepSeek also caches matching prompt prefixes automatically; the gateway sends no cache key, retention field, or `cache_control`, even with `PI_CACHE_RETENTION=long`. Cache hits come from DeepSeek's `usage.prompt_cache_hit_tokens`, are returned as `cache_read_input_tokens`, logged as `Prompt cache usage`, and shown on the **Prompt Cache** tab.

**Thinking.** When the client enables or adapts thinking, the request sends `thinking: { "type": "enabled" }` and `reasoning_effort` from `output_config.effort` (default medium), adjusted to a level the model supports (`deepseek-v4-pro` supports only high and max, so medium becomes high). Otherwise it sends `thinking: { "type": "disabled" }`.

**Known limitation.** In thinking mode DeepSeek requires `reasoning_content` on earlier assistant messages. The gateway does not send earlier reasoning back upstream, so each assistant message gets an empty `reasoning_content`. This passes DeepSeek's format check, but long multi-step tool use in thinking mode has not been verified against the live API.

### Kimi For Coding and Moonshot AI API keys

These dropdown options use the same behavior as Z.ai and DeepSeek (one key each, format check only, local token estimates, Web Access search, no retry on upstream errors). Only API keys are supported; Kimi Code sign-in (OAuth) is not.

| Dropdown option | Provider | Endpoint | Environment override | Models (from Pi) |
| --- | --- | --- | --- | --- |
| **Kimi For Coding** | `kimi-coding` | `https://api.kimi.com/coding/v1` | `KIMI_API_KEY` | `k3`, `k3.1-pro`, `kimi-for-coding`, ... |
| **Moonshot AI (global)** | `moonshotai` | `https://api.moonshot.ai/v1` | `MOONSHOT_API_KEY` | `kimi-k2.6`, `kimi-k3`, `kimi-k3.1-pro`, ... |
| **Moonshot AI CN** | `moonshotai-cn` | `https://api.moonshot.cn/v1` | `MOONSHOT_CN_API_KEY` | same as global |

Pi uses `MOONSHOT_API_KEY` for both Moonshot endpoints. Their keys are not interchangeable, so the gateway reads the China key from `MOONSHOT_CN_API_KEY` instead. Model IDs carry the provider, for example `anthropic/kimi-coding/k3` and `anthropic/moonshotai-cn/kimi-k3`.

**Caching.** Kimi caches matching prompt prefixes automatically; the gateway sends no cache key, retention field, or `cache_control`, even with `PI_CACHE_RETENTION=long`. Cache hits come from the top-level `usage.cached_tokens` and appear on the **Prompt Cache** tab.

**Thinking.** K3 models take only `reasoning_effort` (low, high or max; medium becomes high) and cannot switch thinking off, so nothing is sent when the client disables it. K2.6 uses `thinking: { "type": "enabled" }` or `"disabled"`; K2.7 code models and `kimi-for-coding-highspeed` cannot switch it off. K3 models have the same `reasoning_content` limitation as DeepSeek (an empty placeholder on earlier assistant messages).

### MiniMax API keys

MiniMax uses Pi's `minimax` and `minimax-cn` providers. Unlike the providers above, it speaks **Anthropic Messages**, so it goes through the same shared API-key code but is never sent down the Copilot Claude path. Choose the matching endpoint in the **Additional Provider API Keys** dropdown:

| Dropdown option | Provider | Endpoint | Environment override |
| --- | --- | --- | --- |
| **MiniMax (global)** | `minimax` | `https://api.minimax.io/anthropic` | `MINIMAX_API_KEY` |
| **MiniMax CN** | `minimax-cn` | `https://api.minimaxi.com/anthropic` | `MINIMAX_CN_API_KEY` |

Models come from Pi's bundled catalog: `MiniMax-M2.7`, `MiniMax-M2.7-highspeed`, `MiniMax-M3` and `MiniMax-M3.1-Flash`, shown as for example `anthropic/minimax/MiniMax-M3`. Requests authenticate with `x-api-key`. Token counting is a local estimate and WebSearch uses the bundled Web Access backend.

**Caching.** As in Pi, the gateway adds `cache_control: { "type": "ephemeral" }` breakpoints to the system prompt, the last tool and the last message, with no 1-hour TTL even if `PI_CACHE_RETENTION=long` is set. Cache reads and writes come from Anthropic's `cache_read_input_tokens` and `cache_creation_input_tokens` and appear on the **Prompt Cache** tab.

**Thinking.** When the client enables or adapts thinking, `MiniMax-M3.1-Flash` gets adaptive thinking with an `output_config.effort`; the other models get budget thinking that keeps the client's `budget_tokens` (default 8192), kept at least 1024 below `max_tokens`. Otherwise thinking is disabled. Earlier reasoning is not replayed with its signature.

### OpenRouter API key

<!-- OpenRouter integration: non-minimal change (consent obtained in the user's implementation request). -->

Select **OpenRouter** in **Additional Provider API Keys** on the local `/login` page and save a key, or set `OPENROUTER_API_KEY` in the proxy process environment. The environment value takes precedence and is never persisted. Browser sign-in (OAuth) is not supported for OpenRouter.

Once a key is configured, `/v1/models` lists OpenRouter chat models from Pi's bundled catalog. For example, select `anthropic/openrouter/anthropic/claude-haiku-5.5` in Claude Code to use OpenRouter instead of Copilot. The gateway uses the upstream protocol defined by Pi (Chat Completions or Anthropic Messages). The catalog is not filtered by account: a listed model may be unavailable to your key.

### Volcengine Ark (China) API key

<!-- Non-minimal change (consent obtained): the user asked to merge the previously implemented Ark catalog integration into claude-proxy. -->

Select **Volcengine Ark (China)** in **Additional Provider API Keys** on the local `/login` page and save a key, or set `ARK_API_KEY` in the proxy environment. An environment key takes precedence and is never saved. The optional field adds one unlisted model ID or `ep-…` inference endpoint; leaving it blank removes just that extra ID. Clearing saved settings removes the local key and ID, not the environment key.

The gateway automatically lists visible text-generation models from the [Beijing Models API](https://docs.volcengine.com/docs/ark/models-api?lang=zh). A listed model may still require activation or permission. Select it with `/model`, or use `anthropic/volcengine-ark/<model-or-endpoint-id>` directly. Discovery is cached by key and does not gate inference. Requests use the fixed Beijing Chat Completions endpoint and support text input and streaming. Unknown tool support is not advertised to OpenCode. Ark is not included in GPT-only startup discovery or background-model selection.

If Ark discovery fails, the regular model list still includes other providers and any saved manual Ark ID. A strict Pi/OpenCode/Codex refresh keeps the previous managed lists and reports the Ark error. A manual refresh queued behind a startup refresh fetches a fresh catalog rather than reusing the startup result.

### Credential storage and import

The default store is:

```text
~/.claude/claude-proxy/auth.json
```

It stores authentication data for `openai`, `openai-codex`, `github-copilot`, and `nvidia`. Refresh-token updates preserve the existing format and check both the refresh token and `loginVersion` to prevent an older refresh from overwriting a newer login. A new login replaces that provider's previous login fields while preserving other providers.

On platforms with Unix permissions, the directory uses `0700` and the file uses `0600`. Updates use temporary files in the same directory and atomic publication. On Windows, also rely on account isolation and file ACLs; Unix mode values are not a complete access-control mechanism.

To import an existing Pi authentication file, explicitly provide `PI_AUTH_FILE`:

```bash
PI_AUTH_FILE='/path/to/pi/auth.json' node --use-system-ca mac/proxy.js
```

At startup, supported credentials are imported only if the destination `auth.json` does not exist. The source is read-only: it is neither modified nor deleted. Existing or damaged destinations are never overwritten, and conflicts produce a warning. Invalid sources and unsupported entries are not treated as valid credentials. Without `PI_AUTH_FILE`, the proxy does not search for authentication files in the repository.

Importing a module does not create credential directories or migrate files. `CLAUDE_CONFIG_DIR` does not change the credential root; it selects the actual CLI root for settings, backups, Statusline deployments, and macOS service state/logs.

## Configuring Claude CLI

1. Keep the proxy running and configure at least one upstream authentication method first.
2. On the **Settings** tab, wait until **Configure Claude CLI** is enabled, then click it.
3. The proxy validates the CLI installation, local credentials, settings structure, and authentication conflicts, then saves the routing settings without fetching or selecting a model.
4. **Keep the proxy running, open a new terminal**, and run `claude`. Use `/model` in an interactive session to switch models. With GPT credentials available, the button also installs or repairs the [capacity entry point](#automatic-gpt-capacity-on-session-start) on macOS + zsh and Windows PowerShell, respecting an explicit opt-out. This covers first-time setup when the proxy started before login; restarting the proxy is not required. If launcher setup is skipped or fails, the result includes a notice: routing is saved, but GPT may still use Claude Code's default context window.

The default settings file is `~/.claude/settings.json`. When `CLAUDE_CONFIG_DIR` is set, the proxy uses the actual `settings.json` in that directory, with support for `~` expansion. Model settings are cached by mtime and reread on later requests when the file changes.

The configuration button merges these fields:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://localhost:8082",
    "ANTHROPIC_API_KEY": "sk-placeholder",
    "CLAUDE_CODE_USE_GATEWAY": "1",
    "CLAUDE_GATEWAY_ALLOW_LOOPBACK": "1",
    "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1"
  }
}
```

`sk-placeholder` is a local routing placeholder, not an upstream API key. The operation removes the superseded `env.ANTHROPIC_AUTH_TOKEN` while preserving unrelated settings, including the top-level `model` and any existing `env.ANTHROPIC_MODEL`. The button never sets a default model. If an older setup wrote an unwanted `env.ANTHROPIC_MODEL`, remove that override separately so `/model` can control the default.

Before writing, the original settings bytes, including any BOM and formatting, are backed up to:

```text
<actual CLI config directory>/claude-proxy/settings-backups/settings-<SHA-256>.json
```

The backup directory and regular backup files are private. Configuration operations run serially, reread the latest settings before committing, recheck conflicts, merge changes, and update atomically through a temporary file. Damaged settings, symbolic links, directory targets, oversized files, unsafe backup paths, and unwritable targets are rejected.

Conflicts such as `apiKeyHelper`, `proxyAuthHelper`, forced login settings, other cloud authentication modes, or gateway helpers must be resolved manually; the button does not silently delete them. Shell, project, local, and managed settings may still override user settings. The proxy does not read or write Claude's `.credentials.json`.

**Importing modules, opening the page, and querying status do not write CLI settings.** Main-session gateway configuration runs only through a local nonce-protected, same-origin JSON `POST /api/auth/claude/configure` with a body of `{}`. The automatic settings write described below saves GPT context capacity after login or proxy startup. To restore settings, first stop using the gateway, inspect the relevant private backup, and restore the required fields manually. Do not overwrite personal settings added since the backup.

### Subagent model selection

The proxy does not set or overwrite `CLAUDE_CODE_SUBAGENT_MODEL` or `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`. Subagents configured to inherit follow the active main-session model, including changes made with `/model`; agents with their own model can still use it. If a previous proxy version wrote the two environment settings, remove them from the CLI settings file and start a new CLI session to restore Claude Code's normal model selection. Keep any overrides you intentionally configured.

### Automatic GPT capacity after login and proxy startup

Both platform proxies automatically discover GPT context capacity after a successful GPT login and after successfully binding the proxy port when GPT credentials already exist. Discovery runs asynchronously without delaying login completion or proxy startup, using the independent GPT-only catalog and its bounded upstream deadline; it does not start or wait for Copilot discovery.

The sync takes the **largest valid declared context window across all available GPT models**, regardless of the selected main or subagent model, and saves its decimal string in the actual Claude config root (`CLAUDE_CONFIG_DIR` or `~/.claude`):

```json
{
  "env": {
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "<largest discovered GPT capacity>"
  }
}
```

Only this environment key is changed; unrelated settings, model selections, and gateway routing are preserved. Writes reuse the private exact-byte backups and serialized, conflict-checked atomic merge above. An unchanged value does not rewrite the file or create another backup. A newer sync supersedes an older pending discovery so an earlier login cannot overwrite a newer result.

Missing GPT credentials skip discovery and writes. Copilot login alone does not trigger the capacity sync. Empty/invalid capacity metadata, unavailable models, conflicting or unsafe settings, and discovery/save failures preserve the existing value and produce a credential-safe warning. Retry occurs on the next GPT login or successful proxy startup, not a timer. The largest GPT window can exceed a smaller model's actual limit. Start a new Claude session to load the saved value; existing sessions are not updated.

### Automatic GPT capacity on session start

Claude Code 2.1.303's gateway discovery keeps model IDs, names, and descriptions, but does not use catalog capacity metadata to set GPT's session window. With local GPT credentials available, `lib/claude-launch.js` fetches `/v1/models?provider=gpt&wait_for_refresh=true` on **each session start** (15-second timeout, waiting for an expired or missing GPT-only catalog to refresh within the 12-second upstream deadline) and passes `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to the official CLI. This uses an independent GPT-only cache and never starts or waits for Copilot discovery; a partial or empty full-catalog cache cannot suppress the GPT query. Ordinary `/v1/models` discovery and the `/model` menu still include both providers. The launcher does not patch the official executable, require a pinned CLI version, or itself write capacity to settings; the separate login/startup sync above maintains the persisted value.

All automatic GPT capacity behaviors—persisted capacity sync, capacity launcher installation, and CLI context injection—require the same local GPT credentials: structurally valid saved OAuth, a saved API key, or a nonblank `OPENAI_API_KEY`. Copilot-only credentials do not qualify. An expired OAuth access token still counts as logged in; this check never refreshes tokens or verifies them online. Missing or unreadable credentials skip automatic changes without deleting existing settings or an installed launcher. The launcher then starts the official CLI with the original arguments and environment, including any caller-provided `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; a cached GPT catalog cannot bypass the check.

There are three separate steps:

1. **Proxy startup or successful Configure Claude CLI:** after successfully binding the port at startup, or after the configuration button saves routing, check local GPT credentials before checking/installing the function in the user's shell profile. The button retries installation if startup skipped it before the first login. Write only when it is missing or an exact project template has stale Node/repository paths; both paths respect an explicit opt-out. An identical manually installed block is adopted without touching the profile or making a backup. Launcher installation itself neither requests nor freezes capacity; the separate startup sync above maintains the persisted maximum.
2. **New terminal:** zsh or Windows PowerShell loads the function. The proxy never sources user configuration, changes an existing terminal's environment, or updates an already-running Claude session.
3. **Plain `claude` launch:** with local GPT credentials, the existing launcher fetches the current catalog and injects capacity only into that new CLI child process. Credentials are checked again after catalog parsing and CLI discovery; logout during either step restores the original arguments/environment and suppresses catalog-derived warnings. Node is resolved from PATH each time, with the installer's verified Node executable as fallback.

The managed block looks like this (the installer fills in safely quoted absolute paths; no manual paste is required):

```zsh
# >>> claude-proxy capacity launcher >>>
claude() {
  local node_command
  node_command="$(whence -p node)" || node_command='/absolute/path/to/node'
  "$node_command" '/absolute/path/to/claude-proxy/lib/claude-launch.js' "$@"
}
# <<< claude-proxy capacity launcher <<<
```

Open a new terminal: `whence -w claude` should report a function, and `claude --version` should still print the official version. Continue running plain `claude` normally. The launcher uses `createSetupProbe` to locate real CLI files and starts them without a shell, so the function cannot recurse through PATH. It preserves the arguments, working directory, standard streams, exit status, and existing interrupt handling. Standalone help/version and recognized maintenance subcommands (including `auth` and `update`/`upgrade`) pass through without reading GPT credentials, requesting a catalog, or adding model arguments.

**Safety and conflicts:** before any shell-file change, the installer saves the exact original bytes to `<actual CLI config directory>/claude-proxy/zsh-backups/zshrc-<SHA-256>` (directory `0700`, file `0600`; identical verified backups are reused). A missing `.zshrc` is created with mode `0600`, without inventing an original backup. Other bytes, existing line endings, and original file permissions are preserved; newly appended shell code uses LF for zsh compatibility. A same-directory exclusive temporary file is checked with `/bin/zsh -f -n`, then the target's identity and bytes are rechecked before atomic publication. Concurrent edits abort the change.

Unknown `claude` aliases/functions outside the block, edited/duplicate/broken markers, symlinks, non-regular files, unsafe ownership/permissions, unsafe backup paths, and syntax errors leave the original shell file unchanged and warn. Checks are static and limited to the target file: definitions loaded dynamically from other sourced files cannot be reliably detected. Inspect `whence -w claude` in a new terminal if another shell manager also configures it. Explicit non-zsh `SHELL` values are skipped; macOS service environments without `SHELL` use the default zsh behavior. A custom `ZDOTDIR` outside home warns and skips rather than modifying a file zsh will not load.

Capacity rules and boundaries:

- Without an explicit `--model` or process-environment `ANTHROPIC_MODEL`, use the **largest valid declared GPT window** in the catalog. This also covers a model chosen only by official user/project/`--settings` settings. No model argument or model environment variable is injected in this branch, and the launcher does not read or rewrite those settings: Claude Code still chooses the model.
- An explicitly selected, known GPT uses its own valid capacity, taking the largest valid positive integer from the provider's supported context metadata fields. Explicit Claude, other-provider, and unknown selections retain their original arguments and do not borrow a GPT limit; GPT selections without valid capacity also receive no borrowed limit. Only GPT catalog rows participate in capacity calculation, even if a server returns a mixed catalog. A caller-provided `CLAUDE_CODE_MAX_CONTEXT_TOKENS` takes priority.
- Normal recognized Claude models continue using Claude Code's own context logic. No `DISABLE_COMPACT` or global forced `[1m]` marker is added.
- The launcher refreshes at **CLI process startup**; the persisted setting refreshes after GPT login or proxy startup. Neither updates an existing Claude session. If GPT capacities differ, the launcher's ordinary path uses the largest declared GPT window; its explicit-model path still derives that model's individual capacity. Claude settings and their official precedence still apply. The largest window can exceed a smaller model's actual limit, including after switching models. The existing difference warning remains: `/model` does not promise arbitrary, exact per-model window updates within one process.
- A catalog declaration is **not a guarantee of the account's actual allowance**. If the proxy is unavailable or returns invalid catalog data, the launcher warns and starts the official CLI with the original arguments and context behavior; it does not invent a capacity.
- The shell launcher covers this user's zsh or Windows PowerShell terminal only. IDE/desktop launches and direct execution of the official binary bypass it, but can load the persisted capacity when using the same Claude config root. Linux entry points are unchanged. No background polling, PATH modification/shim, or replacement of the official CLI is installed. After moving the repository or changing Node, start the proxy from the new installation (or run `--enable` below) to update only its recognized block.

**Persistent disable / re-enable** (run from the repository root, with the same home and `CLAUDE_CONFIG_DIR` as the proxy):

```bash
node lib/claude-launcher-install.js --disable
node lib/claude-launcher-install.js --enable
```

`--disable` works even without GPT credentials: it first saves `claudeLauncher: false` to `~/.claude/gateway-features.json`, then backs up and removes only an exact recognized block, preserving later user configuration. Subsequent proxy startups and Configure Claude CLI operations will not reinstall it. A modified block is left intact with a warning, but the opt-out remains saved. `--enable` safely installs/adopts the block and records `true` only after success; it never overwrites an unknown definition or modified block. With GPT credentials available, missing `claudeLauncher` means automatically attempt installation and `true` maintains the recognized block; explicit `false` always prevents automatic installation, while damaged/unsafe feature configuration also disables it. Other feature settings are retained.

After disabling, open a new terminal (or `unfunction claude` in the current one). Keep private backups for inspection; do not restore the whole file over shell configuration added later. The official CLI and its settings remain unchanged. Removing the block manually without saving the opt-out is not a persistent uninstall.

## Configuring Statusline

**Enable Statusline** on the **Settings** tab uses [Claude HUD](https://github.com/jarrodwatts/claude-hud) on macOS, Windows, and Linux. It is independent of provider login and CLI routing. The toggle calls `POST /api/auth/statusline/configure` with `{ "enabled": true }` or `{ "enabled": false }`.

Turning it on installs and enables the plugin through the official Claude CLI (user scope; network access is needed if the plugin is missing), then runs Claude HUD's `install --replace` to set the launcher and back up the previous `settings.json`. The installer supplies the [compact layout](claude-hud/README.md) if no HUD configuration exists. All platforms invoke the same `.mjs` launcher with `node "<path>/statusline.mjs"`. Paths with spaces are quoted. A compatible `node` must be on the PATH of the shell Claude Code uses to render the statusline.

Turning it off uninstalls Claude HUD and removes only a matching HUD `statusLine` command. Existing Bash statusline files and configuration backups are not deleted; the Bash installer is no longer offered. Refresh the statusline or open a new Claude session after configuring.

## Registering a macOS service

On macOS, the **Settings** tab shows an independent **Register macOS Service** button. It requires a normal current-user GUI login session, safe writable directories, and available Node/repository paths. It creates a **LaunchAgent**, never a system LaunchDaemon and never using `sudo`. Windows and other platforms report this feature as unsupported; the card follows the backend platform, not the browser's platform.

```text
Label: com.shanshazhe.claude-proxy
Plist: $HOME/Library/LaunchAgents/com.shanshazhe.claude-proxy.plist
State/log root: <actual CLI config directory>/claude-proxy/macos-service/
Logs: stdout.log, stderr.log
```

launchd always appends to these logs. When the proxy starts as the service, it empties a log that has grown past **4 MiB** and keeps appending to smaller ones, logging `Service log over 4 MiB cleared at startup` when it does. Only these two service logs are ever touched: a manual start that redirects output elsewhere is left alone.

Registration is explicit through a protected `{}` `POST /api/auth/macos/service/configure`. Importing modules, starting the proxy, opening the page, or querying status never registers a service or writes service files; status may run bounded, read-only service checks. A matching running job is a no-op. A matching stopped plist is reused byte-for-byte. Conflicting installations, disabled jobs, unsafe files, or incompatible settings require manual repair and are never overwritten. This identity is separate from the source toolkit's service.

**Immediate handoff can interrupt active requests and login flows.** The detached helper must be ready before HTTP 202, and activation waits until the response finishes; a client disconnect during preparation cancels handoff without stopping the original proxy. The original proxy drains for at most 10 seconds. The helper checks the old PID/birth identity and port release before bootstrap, then verifies launchd ownership, the listening socket, the page nonce, the operation ID, and installation identity. `/health` alone is not proof of successful registration.

The page polls the operation and reconnects with a fresh same-origin nonce. **An interrupted/lost POST is never automatically repeated.** If the result cannot be confirmed, inspect status before retrying. Failed registration reports whether the original proxy was `recovered` or `recovery_failed`; the latter requires manually starting `bash mac/start-proxy.sh` and inspecting the service. Recovery secrets stay in IPC/memory, not the plist, operation records, or logs.

New plists transfer only validated cache switches (`OPENAI_PROMPT_CACHE`, `CLAUDE_PROMPT_CACHE`, `DISABLE_PROMPT_CACHING`, and the HAIKU/SONNET/OPUS variants), `PI_CACHE_RETENTION`, `CODEX_CLIENT_VERSION`, the selected CLI root, and supported safe TLS/certificate options. They do not copy arbitrary shell environment variables. **Environment-only `OPENAI_API_KEY`, `PI_AUTH_FILE`, custom `OPENAI_BASE_URL`, insecure TLS, arbitrary `NODE_OPTIONS`/Node arguments, and verbose prompt logging prevent handoff.** Save supported credentials to the local store and remove unsupported overrides before restarting the proxy manually. A running-service no-op does not modify its environment.

The service depends on absolute Node and repository paths. Moving either requires manual repair; do not overwrite another installation's plist or blindly delete service state. Service logs may contain operational or model-request information: keep them private and inspect them before sharing.

## Gateway-maintained Project Code Memory

The **Gateway-maintained Project Code Memory** switch on the **Settings** tab is independent of proxy login, CLI routing, Statusline, and macOS service registration. The main model only **queries** records; the gateway refreshes, adds, and deletes them in the background with a cheaper model. It requires **Claude CLI** and **CPython 3.9+** with its standard library. Windows Python and `py -3` are supported using fixed, shell-free `-I -B` probes and a sanitized environment; automatic interpreter installation is disabled. Missing dependencies must be installed manually.

**First startup and explicit choice.** When `projectMemory` has never been set, startup attempts to install the query-only skill and enable maintenance. An unchanged known older deployment is backed up and upgraded automatically, but only when its complete file/directory set and every SHA-256 match a `previousDeployments` entry in the manifest. This includes the historical install-button layout and whole-bundle copies from this project's `f3fab02` through the version before `530542c`, as well as the recorded source layouts. When the switch is already on, startup also backs up and upgrades an installed skill that exactly matches a `previousDeployments` entry, logging `Project Code Memory upgraded automatically`; a current, missing, or unknown skill is left alone. Modified, unknown, symlinked, or extra-content skills are never moved automatically. Missing dependencies or unknown conflicts leave it off without writing files. An explicit `false` stays off on future startups; malformed or unsafe feature configuration also prevents automatic enablement. Status and page loads do not install anything. Manual changes use the local, nonce-protected `POST /api/auth/project-memory/configure` with exactly `{"enabled":true}` or `{"enabled":false}`; successful responses include a boolean `replaced`. The choice lives in `~/.claude/gateway-features.json`, independently of `CLAUDE_CONFIG_DIR`.

**Enable and install.** After checking dependencies, the installer validates the manifest pinned to upstream commit `7dc7b0dad137fa8e1e65af31143f4ead8109ca03` and deploys only:

```text
<actual CLI config directory>/skills/project-code-memory/
  SKILL.md
  scripts/pcm.py
  scripts/query.py
  LICENSE
  SOURCE.md
```

The actual CLI root defaults to `~/.claude` (`%USERPROFILE%\.claude` on Windows) and follows `CLAUDE_CONFIG_DIR`. Operations are serialized in the proxy process. Installation writes all files to a private `.project-code-memory-stage-*` directory under `<actual CLI config directory>/claude-proxy/`, then publishes by directory rename. It sets `projectMemory: true` only after installation succeeds. An identical, exact five-file deployment is a read-only installation no-op. The upstream Python implementation is unchanged; the toolkit's `scripts/query.py` wraps its `query` command so a query keeps stale records for the gateway instead of deleting them; `references/record-format.md` remains in the bundle as maintenance-prompt reference, not an installed file.

**Explicit enable and backup replacement.** With dependencies ready, a conflicting skill remains selectable on the **Settings** tab. Turning it on explicitly first writes the complete new stage, then renames the entire old skill to `<actual CLI config directory>/claude-proxy/skill-backups/project-code-memory-<timestamp>-<random>/` before publishing the query-only skill. Extra files and `.git/` are preserved; a symlink is moved as a link without touching its destination. The old skill is outside `skills/`, so Claude no longer loads it. Automatic upgrades use the same backup path but only for exact known older deployments. Unsafe symlink/non-directory backup parents are rejected. Target identity and contents are rechecked after dependency probing and staging, and automatic upgrades are checked again around the backup move; newly appearing targets are not intentionally replaced. On publication failure, restoration is attempted only if the original location is still absent; otherwise the old skill is retained in the backup for manual recovery. The page reports replacement using the relative backup location, never a private absolute backup path. Startup logs include `previous_skill_backed_up` without a backup path.

**Disable and conflict protection.** Disabling writes `false` first, immediately stopping new injection, then removes only the exact current deployed file set: every hash must match, with no extra files, directories, or symlinks. Removal first renames and rechecks the directory; changes detected then are restored rather than deleted (or kept privately if the original location is occupied). Different, modified, partial, or extra-content skills remain in place with a fixed warning. Direct `install()` calls never replace conflicts; replacement is reserved for explicit enablement or a verified automatic upgrade. Backups and project `projectCodeMemory/` caches are always kept, including after disabling; inspect them before manually restoring an old skill, and open a new Claude session afterward. The installer does not edit CLI settings, hooks, CLAUDE.md, or `.gitignore`, download code, or invoke the Python memory CLI.

**Request behavior.** While enabled, requests with `Edit`/`Write` tools receive a fixed `ProjectMemoryUpdate` tool definition and system instruction appended to the existing content. This keeps the injected bytes stable for prompt caching; toggling can cause one cache rewrite. After changing source/test files, discovering new, stable, reusable, non-obvious code knowledge verified against current source during read-only analysis, or finding records wrong or useless, the main model writes its final answer and calls this tool once at the end of the same response, passing the repository root, changed source/test paths, at most three verified knowledge items with evidence paths, and obsolete record IDs. Read-only analysis passes an empty `changed_paths` array and supplies its new findings through `learned`; unchanged files must never be reported as changed. Simple lookups, repeated findings already covered by existing records, speculation, and task narration do not trigger maintenance. The gateway consumes this virtual tool at the response boundary in both JSON and SSE, queues its complete input, and replaces the call with a plain-text `Queued.` notice before Claude Code sees it; no MCP server or local tool handler is needed. Rejected queue submissions or invalid/truncated calls receive a not-queued notice instead. If no real client tool remains, the response ends the turn; other tool calls, answer text, and usage accounting are preserved. Call IDs are deduplicated within the proxy process. For compatibility with older transcripts, historical results are still rewritten to `Queued.`, and calls in the last assistant message answered by subsequent user messages (including queued reports or task notifications) are still recognized. When only that legacy bare result remains, the gateway repeats the final answer locally without another upstream request; mixed results or additional user text continue through the existing routes. Read-only `/v1/messages` subpaths never enqueue maintenance or end a turn locally.

**Background maintenance and privacy.** Only repositories with an existing, owned, real `projectCodeMemory/` directory are eligible. The gateway does not initialize caches or edit `.gitignore`. It sends up to 12 affected records (reported obsolete, citing changed or learned paths, or stale) and numbered evidence files (at most 96 KiB each, enough for a roughly 73 KiB proxy entrypoint, and 256 KiB total, excluding symlink-redirected files) to **Luna, then Haiku** through the existing authentication paths, with a 120-second timeout per model attempt. **Code and record content are sent to that background model/provider while enabled.** New/updated records may cite only supplied files, and each symbol must occur verbatim in a cited file; provenance explicitly says they are not test-verified. Fingerprints are rechecked before saving, and Python applies changes under the existing memory lock. Work is serialized per repository, with at most two jobs running and 16 outstanding globally; it does not block the main request.

Success logs use `[project-memory] Project memory updated project=… model=… saved=N deleted=N rejected=N ms=…`; failures use fixed codes such as `root_rejected`, `model_failed`, `invalid_output`, `python_failed`, or `queue_full`, without logging file contents. Model failures or invalid output leave records untouched. A stale record the model neither refreshes nor deletes is deleted, but one whose refresh draft is rejected or fails to save is kept for the next run. These are machine-generated leads, not authority: fingerprints detect changed files, not claims that were wrong from the start. Queued work is not durable across proxy restarts, and Python remains a runtime dependency while maintenance is enabled.

**Open a new Claude session after toggling.** Use `/project-code-memory` explicitly or let the model select the skill; this is model-driven guidance, not a hook. A query intentionally creates the selected project's ignored `projectCodeMemory/` cache, adds its ignore rule, and may prune malformed records; stale records are reported and kept for the gateway to refresh. That cache differs from this repository's bundled `project-code-memory/` directory. The [bundled README](project-code-memory/README.md) retains upstream background/workflow material; the installed [query-only skill](project-code-memory/SKILL.md) defines this mode. See [provenance](project-code-memory/SOURCE.md), [manifest](project-code-memory/manifest.json), and [MIT license](project-code-memory/LICENSE).

## Installing Coding Discipline

**Install Coding Discipline** on the **Settings** tab is an independent macOS/Windows button. It needs an installed **Claude CLI**, but not Python or proxy login. Missing CLI dependencies must be installed manually. Installation uses the existing loopback, Host, nonce, same-origin JSON, and bounded empty-object guards at `POST /api/auth/coding-discipline/install`.

The `coding-discipline/` bundle is adapted from [andrej-karpathy-skills](https://github.com/multica-ai/andrej-karpathy-skills) (formerly `forrestchang/andrej-karpathy-skills`), pinned to commit `2c606141936f1eeef17fa3043a72095b4765b9c2`. Upstream declares MIT in its README and skill frontmatter but has no LICENSE file; the bundle includes MIT license text. See [provenance](coding-discipline/SOURCE.md), [manifest](coding-discipline/manifest.json), and [license](coding-discipline/LICENSE) for adaptations and original/deployed SHA-256 hashes.

The installer verifies the manifest and copies only `SKILL.md`, `LICENSE`, and `SOURCE.md` into `<actual CLI config directory>/skills/coding-discipline/`. The root defaults to `~/.claude` (`%USERPROFILE%\.claude` on Windows) and respects `CLAUDE_CONFIG_DIR`. Installs are serialized: files are written into a private `.coding-discipline-stage-*` directory under `skills/`, then published by a directory rename. New POSIX directories/files use `0700/0600`. Every click replaces the whole existing `skills/coding-discipline/` target (directory, file, or symlink — a symlink is removed, not followed) with the bundle; no conflict check is made. The previous target is moved aside and restored if publishing fails.

Status reports installed when the target `SKILL.md` matches the bundle; the button stays enabled so it can reinstall. Import, status, and page load do not install anything. The button performs no downloads or model calls and does not modify settings, CLAUDE.md, hooks, credentials, or services.

**Open a new Claude session after installation.** The skill asks the model to load it before any code change; you can also invoke `/coding-discipline` explicitly. Skill use remains model-driven guidance, not hook enforcement.

## Using Pi Coding Agent

Open `/login#pi`, check that the displayed directory matches the terminal's `PI_CODING_AGENT_DIR` (default `~/.pi/agent`), then click **Configure Pi**. Select the `claude-proxy` provider using `/model`. Click Configure again to refresh model metadata; **Remove Config** removes only that unmodified provider. No default model, credentials, project settings, or installed extensions are changed. `models.json` supports JSONC and keeps comments outside the managed entry; `mcp.json` must remain strict JSON. Refresh after credential or upstream catalog changes. When the public catalog is unavailable, still-listed NVIDIA models keep the previous saved context limit. Use a profile path without symlink components.

The independent **Peer Consult MCP** and **Web Access MCP** controls edit only their entries in Pi’s `mcp.json`. Peer Consult still requires the gateway feature to be on. Web Access keeps the bundle and its search settings when unregistered. Run `/reload` or restart Pi, and use `pi mcp list` to check the connections. The same operation never edits the Claude or OpenCode configurations.

<!-- Non-minimal change (consent obtained): the user approved Pi support and the subsequent port to claude-proxy. -->

## Using OpenCode

<!-- Non-minimal change (consent obtained): the user approved porting the OpenCode features to claude-proxy main. -->

Open `http://localhost:8082/login#opencode` and click **Configure OpenCode**, then restart OpenCode and pick a **Claude Proxy** model from `/models`. An explicit model is also available as, for example, `opencode run -m claude-proxy/anthropic/openai/<model-id> "Your question"`. The provider uses the local Anthropic endpoint and the proxy's own model IDs. It does not change the default model or copy API keys. Click **Configure OpenCode** again to refresh the saved catalog after upstream or credential changes. If credentials change during discovery, the pending save is rejected; retry once the change is complete.

The snapshot uses declared image-input capability and model limits. If a routed NVIDIA model has no context limit in the gateway catalog, Configure may look it up by exact NVIDIA model ID in the public `models.dev` catalog without sending any credentials or model IDs. This is a client-side estimate, not a measured hosted limit. If the public lookup fails, an NVIDIA model still in the current gateway catalog keeps its last saved context from the managed config. Without a saved value or a valid catalog match, the fallback is 32,000 context tokens; the default output limit is 4,096 tokens when not supplied by the gateway.

Configure and **Remove Config** edit only `provider.claude-proxy` in the global OpenCode config (`$XDG_CONFIG_HOME/opencode/` or `~/.config/opencode/`), preserving unrelated settings and JSONC comments. Successful edits keep the five newest private Claude Proxy backups in that directory; other backup files are left alone. They do not replace manually edited entries or Claude NVIDIA Toolkit registrations. The two proxies normally listen on the same port; use the intended proxy, not both on port 8082 at once.

- **Peer Consult MCP** registers `mcp.claude-proxy-consult-peer`. The gateway's Peer Consult switch in Settings must also be on to make calls. OpenCode registration does not change Claude registration or enable repository access.
- **Web Access MCP** registers `mcp.claude-proxy-web-access`, using the separately verified `pi-web-access` stdio bundle and the same `<CLI config directory>/pi-web-access/web-search.json`. It offers search, fetch, cached search content, and source checks. Node.js 22+ is required. It does not replace built-in WebSearch or change Claude configuration. Turning it off keeps the deployment and search settings.

After successfully listening, the proxy refreshes already-managed Pi, OpenCode, and Codex model lists once in the background. **Refresh Model Lists** in any of the three tabs requests a fresh discovery for all three. Only complete, nonempty catalogs replace existing lists, and unconfigured or edited entries are left alone. No-op saves do not write files. Live NVIDIA context and vision declarations win; otherwise exact NVIDIA model IDs can use public capacity and input metadata without sending client model lists or credentials. A public lookup failure keeps previously saved metadata for still-listed NVIDIA models. Concurrent public lookups share one request; failures are cached briefly. While that catalog is unavailable, inference can reuse an image declaration from an unchanged, managed Pi or OpenCode entry for the exact NVIDIA model and local endpoint. If image support is explicitly denied or cannot be verified, the proxy rejects the image request rather than silently sending text only. A configured NVIDIA source returning no chat models is treated as a failed lookup; an unconfigured source does not block refresh.

MCP registrations are independent of model configuration and each other. After toggling an MCP server, restart OpenCode.

## Using Codex CLI

1. Configure an upstream provider on the **Login** tab, then open [the Codex tab](http://localhost:8082/login#codex) and click **Configure Codex**. This backs up the main `~/.codex/config.toml` (or the proxy's `CODEX_HOME`) and makes Claude Proxy the default provider. The login, session history, existing MCP registrations and profile definitions are left alone. The previous default profile selection is temporarily disabled. This is independent of the proxy's ChatGPT/Codex device login.
2. Reopen Codex and run `codex` with the same Codex home. Use `/model` to select from the same catalog used by Pi and OpenCode. **Refresh Model Lists** updates only `gateway-models.json`; reopen Codex to see the changes. If the selected default is no longer available, click **Configure Codex** again.
3. After Codex saves a new `model` or `model_reasoning_effort`, **Configure Codex** keeps the current model if it is still available. **Remove Config** restores the previous model and other managed defaults, including the reasoning display preference, without deleting the model catalog or sessions. Both actions preserve the reasoning effort. Older managed blocks with a rewritten model require a matching private backup. Unsafe or otherwise conflicting TOML is left untouched. Existing files are backed up under `.codex-gateway-*.bak/config.toml`. A Claude NVIDIA Toolkit-managed registration in the main file must be removed from that toolkit before configuring Claude Proxy. Old isolated configs are not migrated or deleted.

The local `POST /v1/responses` endpoint accepts only loopback, non-browser requests and reuses the proxy's Pi-based upstream routing. It supports JSON and HTTP SSE, text and supported image inputs, schema-defined function tools (including namespaces), and full client-supplied history. It does not support WebSockets, server-side compaction, built-in Web Search, freeform tools, encrypted reasoning replay, or `previous_response_id`. Supported GPT models can return public reasoning summaries, and NVIDIA SSE can return separate reasoning text. **Configure Codex** sets `show_raw_agent_reasoning = true` so Codex displays these NVIDIA events. If you configured Codex before this setting was added, click **Configure Codex** again and reopen Codex. For GPT and NVIDIA, the selected `low`, `medium`, `high`, `xhigh`, or `max` effort is sent unchanged; an upstream may reject unsupported values. Other providers do not receive the Codex effort override. Claude Code-specific message features, such as Online Summary, do not run on this endpoint.

**Peer Consult MCP** and **Web Access MCP** are configured independently in the main Codex file, without changing model settings. Reconfiguring or removing the gateway or either MCP registration preserves unrelated TOML tables, even if Codex wrote them inside the managed markers. Peer Consult still requires the gateway feature to be on. Checking a box removes any existing entry with the same name, including manual or edited ones, and writes a fresh one; unchecking removes it. Either action also clears that entry's tool approvals. Approvals saved by Codex do not affect the checkbox state. Existing TOML is backed up under `.codex-mcp-*.bak/config.toml` before editing. Avoid editing `config.toml` at the same time: its original path can briefly be absent during publication. Restart Codex after changing an MCP registration.

## Web Access

NVIDIA and Copilot models on Messages or Chat Completions use built-in `WebSearch` without enabling anything on the local page. On the first local search, the proxy verifies and imports the bundled [pi-web-access](https://github.com/nicobailon/pi-web-access) search module in process. It does not copy files, register MCP tools, or issue a search at startup. The configured search provider, not NVIDIA or Copilot, receives the query, and each search returns at most 15 de-duplicated results. GPT native search and built-in `WebFetch` are unchanged.

- The local search route accepts only non-browser loopback JSON clients and allows up to four concurrent searches. Provider credentials and availability still apply.
- The proxy reads provider settings only from `<CLI config directory>/pi-web-access/web-search.json`, or uses `auto` if the file is absent. Restart the proxy after changing settings. To disable local search, set `"webSearch": { "enabled": false }` in that file (remove any explicit `tools.webSearch.enabled` override). Disabled requests return HTTP 403 with `本地搜索已关闭` without calling the provider.

## Peer Consult (experimental)

**Enable Peer Consult in the gateway** on the **Settings** tab is shared by all clients. Register or remove Claude’s `consult-peer` MCP separately in the **Claude Code** tab. Pi, OpenCode, and Codex keep their own registrations. Turning off the shared feature does not unregister an MCP or delete discussions. The server offers `consult_peer({ topic, message, images? })`. When a task is hard (a non-obvious design choice, an approach that keeps failing, a bug it cannot locate, a risky multi-file change) Claude describes the problem and relevant code to the **peer model** you select, then continues with the feedback. Turning it on increases token usage.

- The tool is marked always-loaded and the server sends usage instructions, so Claude calls it on its own instead of only seeing a deferred tool name.
- Each call is one round; a topic allows at most 10 rounds. The 11th call returns without calling the model.
- **Images (optional):** Claude can pass `images`, up to 4 absolute paths of PNG, JPEG, GIF or WebP files (at most 3 MiB each and 6 MiB per round; downscale or crop larger ones). The MCP server opens each file once, checks it is a regular file (literal UNC and device paths such as `\\server\share` are rejected before opening; a mapped drive or link that leads to a share is not detected) and reads at most the limit; the proxy re-checks the type from the file header. Images are sent as Anthropic base64 image blocks before the text and Pi converts them for each provider. For a peer model whose definition lacks image input, Pi replaces each image with `(image omitted: model does not support images)`, so the peer is told it cannot see it; a model that claims image input but rejects it fails the round, and because images are replayed it keeps failing for later rounds of that session. Images are saved only when the round is saved, to `consultations/<id>.images/<SHA-256>.<ext>` (`0700`/`0600`); the record keeps only hash, type and size. They are replayed every round, so the prompt prefix stays stable (some providers, such as NVIDIA-hosted models, skip prefix caching for requests with images). When history images plus the current round exceed 12 MiB or 20 images, the oldest rounds are dropped like oversized text and their images deleted; a missing or changed image file becomes the placeholder `[Image no longer available]`. A failed save removes the images it wrote; Clear, retention cleanup and the 50-session limit also remove image folders; retention cleanup also removes image folders that have no readable record. The Consults tab shows how many images a round had. Rounds without images are byte-identical to before.
- **Meeting mode (optional):** pick a model under **Second peer (meeting)** (default Off) and every consultation goes to Peer A and Peer B in parallel; Claude gets both replies, labeled. In the next round each peer also sees the other's previous reply (marked as written in parallel), so the three can respond to each other. There is still one session file with a single writer: Peer A keeps the original `reply`/`model` fields and Peer B is stored under `peerB`. Each peer renders that record from its own viewpoint (its replies as assistant, Claude's message and the other peer's reply in the next user message) with its own cache key, so each conversation only grows at the end and its prompt cache can be reused round after round; a round a peer did not answer renders as the fixed placeholder `[No reply was recorded]` to keep user/assistant alternation. With no second peer, requests, system prompt and cache key are byte-identical to single-peer mode; turning the second peer on rebuilds each peer's cache once, and turning it off returns Peer A to its single-peer cache key. In a review round, a second peer whose model does not support tools is reported to Claude with that reason instead of as a timeout. The two peers open their own repository snapshots, so a restage between their starts can show them slightly different code. Only when both peers fail does the round fail and nothing is saved; if one fails, the other's reply is kept and Claude is told. The live Consults view hides thinking in a meeting, and MCP progress labels which peer is thinking. Peer token usage roughly doubles.
- Optional `effort` (`low`, `medium`, `high`, `xhigh`, `max`) lets Claude choose the peer's reasoning effort per call; omitted means the model default. It is sent as `output_config.effort`: GPT and Copilot Claude lower it to what the model supports; API-key providers (Z.ai GLM, DeepSeek, Kimi, Moonshot, MiniMax) read effort only with thinking on, so the gateway also sends `thinking: { type: "adaptive" }` for them (main sessions get that field from Claude Code); NVIDIA-hosted models ignore it. The requested value is stored on the round (shown in the Consults tab and logged as `effort=`), never in the message text.
- **Allow read-only code review** (off by default, saved as `consultPeerReview`) lets Claude pass `reviewRoot`, the absolute root of a Git repository it owns, for an explicitly requested review. The peer model must be explicitly selected (not automatic) and must support tools: a catalog row marked `supports_tools: false` (some NVIDIA models, whose transport would drop the tools) is rejected with HTTP 400 instead of silently answering without reading files. The peer gets `read`, `grep`, `find`, `ls` and `diff`. `diff` shows uncommitted changes to tracked files against `HEAD` (working tree vs `HEAD` in worktree reviews, staged vs `HEAD` in index reviews) as a unified patch, or per-file `+/-` counts with `stat: true`; new and missing files are listed by name. It never lets Git read the working tree: `HEAD` regular-file blobs are pinned with `ls-tree` when the review opens, changed files are found by hashing the same checked reads as `read` (or by comparing index blob IDs), and the patch is rendered in the proxy with the pinned `diff` (jsdiff, BSD-3-Clause) package, so repository clean filters never run and only exact file names are compared. It compares raw bytes: with `core.autocrlf`, line-ending-only differences may show as changes, mode-only changes are not shown, in worktree reviews files over 128 KiB are counted but not compared, and files whose changes exceed an edit distance of 2000 lines are named instead of rendered so diffing never blocks the gateway. Diffs send the old `HEAD` lines of changed files to the peer's provider, in both review modes. By default (`reviewSource: "worktree"`) they cover the working tree: tracked regular files still present on disk plus untracked files not excluded by `.gitignore`, `info/exclude` or your global `core.excludesFile` (read on its own; other global Git config stays disabled), with names captured when the review opens (at most 20000 files; tool output says when the snapshot is limited) and contents read from disk on each call, so unstaged edits are visible. Each read first checks that the review root is still the directory opened (same device and inode), then checks every path component with `lstat` (no symlinks, regular files only), opens with `O_NOFOLLOW`, verifies the same file with `fstat` and reads at most 128 KiB; a same-user process swapping directories between check and open is not treated as a confinement boundary. `reviewSource: "index"` reviews only staged content from a snapshot of blob IDs. Both modes exclude symlinks, submodules, dot-prefixed paths, common credential file names and segments ending in a dot or space; nothing is copied or written to the repository, and tool output stays in memory for the round. There is no shell, edit or write tool, and Git runs without system/global config, fsmonitor or network protocols. The loop uses Anthropic-format tools through the same Pi dispatcher as generation, so every provider works; assistant blocks are sent back verbatim (GPT reasoning travels in its self-contained replay carrier with `replayCache: false`, so review steps never evict session replay entries). There is no tool-call cap; the 600-second round timeout applies. **Selected code is sent to the peer model's provider; the filename filter is not secret detection, so secrets committed in ordinary tracked files are sent as-is.** Only the final answer is saved, in a history kept separate from ordinary discussions and from other repositories. Without the setting, a call with `reviewRoot` gets HTTP 403. Review requires a working Git on the gateway machine (on macOS, for example from the Xcode Command Line Tools) and a `reviewRoot` that is a Git working-tree root. When Git is missing, the folder is not a usable working tree (not a repository, a bare repository, or unreadable by Git), or a subdirectory is passed, the round makes no model call and writes no history; Claude gets a message saying why (with the correct root for a subdirectory) so it can retry with the root or drop `reviewRoot`, and the log records `review_unavailable` instead of `model_failed`.
- Each MCP process (one per Claude session) uses a random session id. Rounds are saved per session in `~/.claude/claude-proxy/consultations/<SHA-256>.json` (folder `0700`, files `0600`, atomic writes, newest 50 sessions). Every round sends the whole session history as one append-only conversation with each peer's system prompt, so its prompt cache can be reused across rounds: GPT gets a stable `prompt_cache_key` and Claude gets a cache breakpoint on the last message. History over about 200 KB is trimmed by whole topics, then by rounds, always keeping the latest round.
- The peer may be any catalog model (default: Luna, then Haiku). Output is capped at 32768 tokens including reasoning, with a 600-second deadline. Only the peer's answer goes back to Claude; its thinking is used only for display.
- Every answer reminds Claude that the peer cannot see the repository and may be wrong: adopt a point only with concrete evidence, reject assumptions that do not hold in your language or runtime, avoid defensive code for undemonstrated risks, and list each point as adopted or rejected.
- The **Peer A system prompt** and **Peer B system prompt** editors save and reset independently. A keeps the existing `consultPeerPrompt` setting; B uses `consultPeerSecondPrompt` and can be edited even when meeting mode is off. A peer without a custom prompt uses the built-in reviewer prompt. Changes apply to that peer on the next round without a restart.
- The card also sets a retention period (`consultRetentionDays`, 7/14/30/60/90 days or never, default 30), checked at startup, hourly and on change.
- The **Consults** tab lists sessions and shows each round's question and answer. A round in progress is marked **● Live** and refreshes every second with the peer's thinking and streaming answer. That live state stays in proxy memory and is discarded when the round ends.
- `/v1/consult` accepts only loopback, non-browser JSON requests (no `Origin` or `Sec-Fetch-Site`) on the proxy port, up to 128 KiB. The toggle edits only `mcpServers.consult-peer` in `~/.claude.json` (private byte backup first, re-read before the atomic replace; a different existing entry is replaced only by an explicit enable and never removed by disable). Open a new Claude session after changing the toggle. Claude Code asks for permission on the first call; you can allow `mcp__consult-peer__consult_peer` in your own settings.

## Model selection and API

```bash
curl http://127.0.0.1:8082/health
curl http://127.0.0.1:8082/v1/models
curl http://127.0.0.1:8082/features
```

The catalog presents GPT as `anthropic/openai/<model ID>` (shown as `openai/<model ID>` in `/model`) and Claude as `anthropic/claude-…`, with only one `anthropic/` prefix. NVIDIA catalog IDs are unchanged. These are client-facing IDs: the gateway resolves them to the original provider catalog ID before sending a request upstream. Select your model again in `/model` after upgrading. A Claude model with a declared context window of at least 1,000,000 tokens gets a `[1m]` display suffix. GPT models with a declared capacity use the launcher’s `CLAUDE_CODE_MAX_CONTEXT_TOKENS` without that suffix. The display suffix does not extend upstream limits.

Requests may use the full gateway ID from the catalog or an explicit raw GPT / Claude model ID. CLI aliases such as `sonnet`, `opus`, `haiku`, and `default` use the model configured in settings. Send an explicit model ID if no default is configured. Other model types return HTTP 400 instead of being routed to the wrong provider.

Copy a GPT model ID available to your account from `/v1/models` and replace `gpt-<available-id>` below:

```bash
curl http://127.0.0.1:8082/v1/messages \
  -H 'Content-Type: application/json' \
  -H 'anthropic-version: 2023-06-01' \
  -d '{
    "model": "anthropic/openai/gpt-<available-id>",
    "max_tokens": 256,
    "stream": false,
    "messages": [{"role":"user","content":"Explain the purpose of this gateway in one sentence."}]
  }'
```

For Claude, replace `model` with a `claude-...` entry from the catalog. To stream, use the same body with `stream` set to `true` and add `-N` to curl. In Windows PowerShell, use `curl.exe` and save the body to a JSON file you create yourself to avoid shell quoting differences.

Main endpoints:

| Method and path | Purpose |
| --- | --- |
| `GET /health` | Process liveness; does not validate upstream access |
| `GET /v1/models` | Dynamic gateway catalog from both providers; accepts requests with query parameters |
| `POST /v1/messages` | Anthropic Messages input with JSON or SSE output |
| `GET /features` | Read-only Online Summary status (`onlineSummary`, `summaryModel`) |
| `GET /`, `GET /login` | Local page: **Login** tab (accounts) and **Settings** tab (CLI and feature configuration); `/#settings` opens Settings directly |
| `GET /api/auth/status` | Nonce-protected credential / CLI / Statusline / Online Summary / service / Project Code Memory status; never returns tokens |
| `GET /api/auth/cache-stats` | Nonce-protected in-memory prompt cache statistics (per-model totals and recent requests) for the **Prompt Cache** tab; no request content |
| `GET /api/auth/savings-stats` | Nonce-protected per-day totals for the last 7 local days (requests, input/cache tokens, new summaries, packed results, avoided bytes, superseded Read bytes) for the **Prompt Cache** tab; numbers only |
| `POST /api/auth/provider-key/configure` | Nonce-protected API key update for Z.ai, DeepSeek, Kimi, Moonshot, MiniMax, OpenRouter and Volcengine Ark. Save with `{ "provider": "<provider-id>", "apiKey": "..." }`, or clear saved settings with `{ "provider": "<provider-id>", "remove": true }`. For `volcengine-ark`, optionally include `modelId` when saving a key, or send `{ "provider": "volcengine-ark", "modelId": "ep-..." }` if a key is already available. Set `modelId` to `""` to clear just the additional ID. |
| `POST /api/auth/chatgpt/start` | Starts ChatGPT device authorization; the page sends `{}` |
| `POST /api/auth/copilot/start` | Starts Copilot device authorization; the page sends `{}` |
| `POST /api/auth/chatgpt/logout`, `POST /api/auth/copilot/logout` | Deletes the saved ChatGPT (`openai-codex` and `openai`) or Copilot credentials; the page sends `{}` |
| `GET /api/auth/flow/<id>` | Device-flow status snapshot |
| `POST /api/auth/claude/configure` | Protected CLI configuration with an empty JSON object |
| `POST /api/auth/statusline/configure` | Protected Claude HUD toggle with `{ "enabled": true/false }` |
| `POST /api/auth/macos/service/configure` | Protected macOS registration; 200 for a running no-op, 202 for a prepared asynchronous operation |
| `POST /api/auth/project-memory/configure` | Protected independent maintenance switch; accepts only `{"enabled":true}` or `{"enabled":false}` |
| `POST /api/auth/online-summary/configure` | Protected Online Summary settings; accepts only `enabled` (boolean), `model` (an ID from the list), and/or `threshold` (4096, 8192, 16384, or 32768) |

Use the local page (`/`) for login and configuration operations; these endpoints do not support ordinary cross-origin API calls. The Messages endpoint is not a complete implementation of the Anthropic API. Do not assume other Anthropic endpoints are available.

## Streaming, tools, images, and reasoning

- **Non-streaming GPT:** Converts the request to Pi input, collects the Pi result from the Responses upstream, and maps text, tool calls, stop reasons, and usage. A local non-streaming client still receives complete JSON even when the Codex upstream requires SSE.
- **Streaming GPT:** Sends Anthropic `message_start`, converts Pi text, reasoning, and tool-call events from the Responses upstream, then sends usage, `message_delta`, and `message_stop`. SSE keepalives are sent while waiting. Writes honor backpressure, and a genuine client disconnect cancels the upstream request.
- **Copilot Claude:** Uses Pi's `Models.stream()` with the Anthropic Messages adapter for both JSON and SSE clients. Pi serializes ordinary messages and tools and parses the upstream stream. The gateway uses Pi's `onPayload` and `onProviderStreamEvent` hooks to preserve native-only data, including signed/redacted thinking, explicit cache markers, server tools, citations, and native stop metadata. It does not use a separate provider transport for generation. Unsigned GPT thinking does not become signed Claude history; Copilot validates native signatures and tools.
- **Tools:** Maps `tool_use` / `tool_result`. Results immediately follow their corresponding tool calls, before any user text supplied alongside them. The client remains responsible for executing tools requested by the upstream model.
- **Deferred tools on GPT and NVIDIA:** Deferred tools become available when referenced by a client or server tool search result. When Pi's model and transport support incremental tool declarations (`additional_tools` or client `tool_search` items), the gateway adds the tool at that point without rewriting the leading declaration. NVIDIA, custom OpenAI-compatible API endpoints, and models without those capabilities receive the current tool list up front, so loading tools can change the cache prefix.
- **Auto mode mock approval:** When a request includes the `dangerous_tool_use` safeguard, the gateway supplies local mock `not_flagged` results for tool calls in responses that end with `stop_reason: "tool_use"`, regardless of upstream results. JSON and SSE responses that end for other reasons, including `max_tokens`, contain no per-tool approvals. This mock performs no classifier assessment. Other client permission rules still apply.
- **Claude-only history on GPT:** Top-level `document`, server-tool history (such as `server_tool_use` / `web_search_tool_result`), `compaction`, and the other Claude-native block types have no Responses equivalent, so they are dropped from GPT requests instead of failing them. Other unrecognized blocks are still rejected.
- **Images:** Ordinary GPT image blocks become Responses `input_image` items. Images in tool results are attached to a following multimodal user message. Copilot receives native image structures and a vision request header. Image support depends on the selected model and account; unsupported or invalid sources are replaced with explanatory text.
- **Reasoning:** GPT supports public reasoning summaries, not native Claude's full thinking / signature protocol. Literal `<think>` text in an answer is not misclassified as a GPT reasoning block. Copilot adapts adaptive thinking using catalog capabilities while preserving native signatures and compatibility fallbacks.

The request-body limit is 32 MiB. All generation adapters pass a one-hour `timeoutMs` to Pi, which applies it according to the upstream transport. The proxy does not impose a separate generation or idle deadline. Client disconnects still cancel upstream work, and SSE keepalives do not change the upstream timeout.

## Built-in WebSearch

Claude Code's built-in **WebSearch** tool sends its own request whose only tool is `web_search_20250305` (on the wire `tool_choice` is `auto`). The proxy recognizes that request and dispatches by the resolved model's provider. It returns real source URLs as `server_tool_use` / `web_search_tool_result` blocks (JSON or SSE) with `end_turn`. Claude Code then hands the titles and URLs to the main conversation. `count_tokens` subpaths are never searched.

| Session model | Where the search runs |
| --- | --- |
| GPT (`anthropic/openai/gpt-…`) | The same model and ChatGPT/Codex login (or `OPENAI_API_KEY`) |
| Copilot Claude (`claude-…`) | One local `pi-web-access` search using the configured search provider, the same as NVIDIA. Copilot's Claude `/v1/messages` endpoint rejects server-side web search (`The use of the web search tool is not supported`), and the local search keeps working when no GPT model is available. No Copilot inference call is made for the search |
| Copilot Responses (`anthropic/github-copilot/…`) | The newest Luna model available to the same Copilot login. If none is listed, use local `pi-web-access` (loopback, non-browser clients only). |
| NVIDIA Build / Copilot Chat Completions | One local `pi-web-access` search using the configured search provider. No inference call is made for the search. |

- **Results:** Native searches use the upstream `web_search_call` sources and citations. Local searches use URLs and titles from the search function's structured results, at most 15 per search. Both de-duplicate links; neither extracts sources from free-form text or fabricates Anthropic `encrypted_content`. A native upstream summary may be included as text.
- **Zero hits vs. failure:** A completed search with an empty source list returns an empty result ("No links found."). A failed call or a call without a source list returns a `web_search_tool_result_error`. An upstream answer with no search call at all, authentication, rate-limit and network errors return an error instead of an empty result.
- **Limits:** `allowed_domains` is enforced natively and accepts only plain domain names such as `example.com`. Non-empty `blocked_domains`, `user_location` or any other unknown option is rejected before calling upstream, because it cannot be enforced equivalently. `max_uses` is sent as `max_tool_calls` to Copilot; the ChatGPT/Codex endpoint rejects that parameter, so there the proxy aborts the upstream stream as soon as a search beyond `max_uses` starts and reports it as `max_uses_exceeded`. `search_profile: "fast"` is a latency hint and maps to `search_context_size: "low"`.
- **Logs:** `Web search completed` records the model, auth kind, search and result counts, and whether the limit was hit; queries and source content are never logged.
- **Tested endpoints:** the ChatGPT/Codex login and Copilot `/responses` were checked against the live services. `OPENAI_API_KEY` uses the public Responses API, which documents the same tool, but it has not been tested here.
- A running proxy must be restarted to pick up this behavior.

## Cache behavior

### GPT prompt caching and statistics

A stable `prompt_cache_key` is generated by default. It aims to preserve cache identity as a session grows while separating different sessions. Moving native cache annotations in system / tools does not change the fallback key. Logs contain only hashed key / prefix identifiers and token statistics, never prompts or full request bodies.

Responses `input_tokens_details.cached_tokens` maps to Anthropic `usage.cache_read_input_tokens` in both JSON and SSE output. `input_tokens` reports regular input after subtracting cache reads, and `output_tokens` retains the upstream output count. Logs show total input, cache reads, uncached input, and the hit percentage; an upstream cache miss may report 0. A stable key does not guarantee a hit. Cache policy and billing are controlled by the upstream service.

### Claude prompt caching and statistics

Unless an explicit top-level `cache_control` or a disable switch is present, the proxy adds `ephemeral` annotations to eligible tools, system content, and the last user content, respecting existing markers and TTL ordering. It allows at most four block markers and does not overwrite existing annotations. Long-before-short ordering and neighboring TTLs remain compatible.

Copilot's native usage fields, including `cache_read_input_tokens` and `cache_creation_input_tokens`, are preserved in the Anthropic JSON / SSE output assembled from Pi results and native metadata. The Claude adapter retains existing cache preparation, explicit markers, and native thinking signatures without using GPT's Responses replay cache. A failing statistics callback does not interrupt the response.

The **Prompt Cache** tab on the local page shows the cache hit rate (cache-read input tokens ÷ total input tokens) per model and provider for GPT, Copilot Claude, and NVIDIA requests, plus the most recent 20 requests with their `prefix_id`. The same records are still written to the log as `Prompt cache usage` / `OpenAI prompt cache usage`. The statistics are kept in memory only and reset when the proxy restarts.

Above them, **Last 7 days** shows per-day totals saved in `~/.claude/claude-proxy/savings-stats.json` (numbers only, mode 0600, days older than 7 dropped): requests, input tokens and cache hit rate, new Online Summary results, the bytes Online Summary kept out of requests, and *superseded Read* bytes. Superseded Read bytes are measured only, nothing is removed: they count older Read outputs that a later Read of the same file fully covers (same or wider line range, line-numbered content only, so a "File unchanged" reply never counts). Token columns estimate tokens as bytes ÷ 4. Most avoided bytes would have been cache reads, so the money saved is much smaller than the token figure suggests.

### Responses replay and other local caches

- Anthropic clients cannot directly carry Responses item IDs or encrypted reasoning. The proxy keeps matching native output in **process memory**, scoped to the account, model, session, and history, for replay on later turns. These data are not written to logs or disk.
- Replay is limited to 512 entries / 16 MiB with least-recently-used eviction. Restarting clears it, and unrelated clients are not arbitrarily mixed.
- Model discovery coalesces pending requests, limits each source to 12 seconds, and gives ordinary clients a response budget of approximately 2.2 seconds. The session launcher uses `provider=gpt&wait_for_refresh=true` to wait for an independent GPT-only refresh instead of waiting for Copilot or receiving the early cached or empty full-catalog fallback. Each cache has a five-minute TTL when all of its sources succeed and a 30-second TTL when one fails. A failed source retains previously discovered entries; a source that has never succeeded remains absent.
- Successful login invalidates both the full and GPT-only catalog generations. An older pending discovery cannot repopulate either current cache.
- CLI model settings are cached by mtime. This is separate from upstream prompt caching, Responses replay, and Online Summary.

## Online Summary

**Settings → Online Summary** applies to Claude Code, Pi, and OpenCode. The proxy uses native OpenCode session headers and Pi’s session affinity header, enabled in the managed Pi provider. Reload Pi after refreshing its managed models to pick up that option. Missing or invalid session IDs leave the original tool output in place. File reads and image results are not summarized. Archive recall uses the client's native read tool and its existing permissions; no access is automatically granted.

Online Summary keeps large tool outputs from filling your main model's context. When a new tool output (other than `Read`) reaches the threshold (8 KiB by default), the proxy archives the original locally and asks a cheap model to extract what matters: the outcome (exit status, pass/fail totals), every distinct error or warning with its message and `file:line`, and the line numbers of the key lines. Your main model receives the summary plus those key lines **quoted verbatim by the proxy** with their original line numbers, and the archive path. The cheap model only selects lines; it never rewrites the quoted text. Line numbers match `Read`, so the main model can read more with `Read(file_path, offset, limit)` when needed.

**Threshold.** The default is 8 KiB. Choose 4, 8, 16, or 32 KiB on the **Settings** tab (saved as `summaryThreshold`). Lower thresholds summarize more outputs and save more tokens, but each summary adds a few seconds. Summary length scales with the output size, and if a summary would not shrink the output below 70% of its original size, the original is kept.

Up to 20 excerpts of up to 40 lines are included, without repeating overlapping lines, within half of the original size (4,000 to 12,000 characters). Excerpts that do not fit are listed by line range and reason so the main model can jump straight to them.

**Summary model.** By default the proxy picks the newest Luna model (for example `gpt-6-luna`, which needs ChatGPT login or `OPENAI_API_KEY`) and falls back to the newest Haiku model (Copilot). The detection is cached until the proxy restarts. You can choose another GPT, Copilot model, Z.ai, DeepSeek, Kimi, Moonshot or MiniMax model (when that key is saved) on the **Settings** tab; a chosen model is tried first and falls back to Luna, then Haiku, if it fails. Each summary has a 30-second timeout. Outputs over 1 MiB are sent to the model as their first and last ~512 KiB with the omitted line range noted. If every model fails, the original output is kept.

GPT and Claude summaries and background completions use the same Pi dispatcher as generation, with replay disabled (`remember: false`; the Peer Consult read-only review loop is the exception, see above) and agent initiation (`agent: true`, setting Copilot's `X-Initiator: agent`). This is a single model request per attempt, not a second agent loop; existing model selection, prompts, settings, and fallback controls are unchanged.

**Summary prompt.** The **Settings** tab card displays the current system prompt sent to the summary model. Edit it and click **Save prompt** to persist `summaryPrompt` without restarting the proxy. It must be non-empty and fit within 8 KiB after JSON encoding. Keep the JSON reply contract with `summary` and `highlights`; malformed model replies fail safely to the original output. **Reset to default** removes the override, as does saving text equivalent to the built-in prompt, so later built-in updates still apply. Status refreshes preserve unsaved edits.

**Not summarized:** `Read` output (edits need exact text), error results, images or mixed content, archive readbacks, outputs below the threshold, history that existed before the first observed request, and requests without a session identity or a native `Read` tool.

**Tool outputs are sent to the summary model's provider** (OpenAI or GitHub Copilot), which may differ from your main model's provider. Turn Online Summary off when outputs may contain sensitive data.

### Turning it on or off and choosing the model

The easiest way is the **Online Summary** card on the **Settings** tab: the checkbox turns the feature on or off; the model, threshold, and prompt controls are disabled while it is off. The model defaults to the detected cheap model and the threshold to 8 KiB. Archive retention defaults to 30 days and remains editable while summaries are off. Select changes are saved immediately; prompt changes use **Save prompt**. Summary changes apply to new tool outputs without restarting; retention changes take effect at the next cleanup. Settings live under the actual HOME:

```text
~/.claude/gateway-features.json
{"version": 1, "onlineSummary": true, "summaryModel": "claude-haiku-5.5", "summaryThreshold": 8192}
```

`onlineSummary` defaults to on when the file or field is absent; damaged or unsafe configuration disables new summaries. Remove `summaryModel` to return to automatic detection and `summaryPrompt` to restore the built-in prompt. The older `observationPack` field is no longer used, and the old beginning/ending excerpt mode has been removed. From the project root:

```bash
node scripts/toggle-online-summary.js status
node scripts/toggle-online-summary.js off
node scripts/toggle-online-summary.js on
curl http://127.0.0.1:8082/features
```

The script changes only `onlineSummary` and keeps other fields. `status` and `GET /features` are read-only.

### Cache and safety

Each result is decided once, the first time it appears in the newest turn: summary or original. The decision is stored in a local ledger and never changes, so retries, proxy restarts, model switches, and toggle changes do not rewrite history already sent, and prompt caching is not broken. Turning the feature off affects only new results; excerpts produced by the older Observation Pack also stay as they were. Token-count requests read existing views only and never call the summary model.

Archives always live at:

```text
~/.claude/gateway-observations/<session identity SHA-256>/
  state.json
  <content SHA-256>.txt
```

The limits are 8 MiB per result, 128 MiB of archives per session, and 4 MiB / 20,000 entries for state. Archives and state use private files. An interrupted write freezes new summaries for that session. Unreadable existing state returns 503 rather than rewriting untrusted history.

**Archives contain the original tool output and may include sensitive code or data.** Do not share the archive directory. At proxy startup and hourly afterward, archives unused for more than **30 days** are deleted, even while Online Summary is off. Choose **7 / 14 / 30 / 60 / 90 days** or **Never** on the **Settings** tab (`archiveRetentionDays: 0` means never). Non-read-only requests refresh session usage time. Cleanup recognizes only this module's hashed session directories and archive filenames, removes the ledger before originals, never follows symlinks, and preserves a whole session if it contains unexpected files. Foreign-owned directories and archive roots writable by other users are skipped. Damaged/unsafe configuration or an invalid retention value disables deletion. Resuming a cleaned session sends its earlier tool outputs in full again, costing more tokens and invalidating that cached prefix once. `CLAUDE_CONFIG_DIR` does not relocate the settings or archive paths.

Logs include `Online summary configuration` (toggle or chosen model changed; `summary_model` is the model ID or `auto`, plus `summary_threshold`), `Gateway online summary` (replaced results, avoided bytes, new summaries, archive readbacks, and the models that generated all summaries carried in this request, including reused pinned summaries, as `summary_models`), `Tool output summarized` (model, input bytes, duration), `Summary model failed` (model, status, duration), and `Online summary archive cleanup` (removed session count). Configuration events also report default/custom prompt selection and archive retention days, never the prompt text. They never contain tool output, raw session IDs, or credentials.

## Environment variables

Pass these variables to the **proxy process**, not just to another terminal running Claude. Runtime switches are read in different ways; restart the proxy after changing accounts, URLs, or the CLI configuration root.

| Variable | Behavior |
| --- | --- |
| `OPENAI_API_KEY` | Uses an OpenAI API key instead of stored ChatGPT credentials; never persisted |
| `NVIDIA_API_KEY` | Overrides the saved NVIDIA Build key; the environment value is never persisted |
| `ZAI_API_KEY` / `ZAI_CODING_CN_API_KEY` | Override the saved Z.ai global / Z.ai Coding CN key; the environment value is never persisted |
| `DEEPSEEK_API_KEY` | Overrides the saved DeepSeek key; the environment value is never persisted |
| `KIMI_API_KEY` | Overrides the saved Kimi For Coding key; the environment value is never persisted |
| `MOONSHOT_API_KEY` / `MOONSHOT_CN_API_KEY` | Override the saved Moonshot AI global / Moonshot AI CN key (the CN name is gateway-specific); never persisted |
| `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY` | Override the saved MiniMax global / MiniMax CN key; never persisted |
| `OPENROUTER_API_KEY` | Overrides the saved OpenRouter key; never persisted |
| `ARK_API_KEY` | Overrides the saved Volcengine Ark (China) key; never persisted |
| `OPENAI_BASE_URL` | Base URL for `/models` and `/responses` in API-key mode; defaults to `https://api.openai.com/v1` and does not replace official Codex / ChatGPT OAuth endpoints |
| `PI_AUTH_FILE` | Explicit read-only import source at startup; an existing destination is never overwritten |
| `CLAUDE_CONFIG_DIR` | Actual CLI settings root; private backups, Statusline generations, and service state/logs live under its `claude-proxy/` directory; defaults to `~/.claude` |
| `CODEX_CLIENT_VERSION` | Client-version query value for the Codex model catalog; defaults to `0.162.1` |
| `OPENAI_PROMPT_CACHE=0` | Disables generation of the GPT fallback prompt-cache key; does not guarantee disabling every upstream cache mechanism |
| `CLAUDE_PROMPT_CACHE=0` | Disables automatic Claude cache annotations; existing client annotations are retained |
| `DISABLE_PROMPT_CACHING=1` | Disables automatic Claude cache annotations |
| `DISABLE_PROMPT_CACHING_HAIKU=1` / `..._SONNET=1` / `..._OPUS=1` | Disables automatic annotations for the corresponding Claude model family |
| `PI_CACHE_RETENTION=long` | Uses `ttl: "1h"` for automatic Claude annotations when neighboring markers do not constrain the TTL; other values use the short-lived default |
| `HOME` | Determines default credential, feature-toggle, and archive locations; automated tests use a temporary HOME |
| `PATH`, Windows `APPDATA` / `ProgramFiles` / `LOCALAPPDATA` / `SystemRoot` | Installation locations searched by CLI/dependency probes; no automatic installation |
| `RUN_CLAUDE_CLI_TESTS=1` | Test-only opt-in for isolated cases requiring an installed Claude Code CLI; skipped by default |

The `ANTHROPIC_*` and gateway environment fields written by CLI setup are for the **Claude Code client**, as described in the configuration section. They do not replace the proxy's upstream authentication.

A custom `OPENAI_BASE_URL` receives the API key, model requests, and conversation content. Point it only at a trusted compatible service. Do not disable TLS verification; if an enterprise network requires an additional CA, configure trusted certificates through Node.js.

## Security and troubleshooting

### Security boundaries

- The listener is local-only. Messages API CORS compatibility is not authentication, and the API does not validate the placeholder key. Do not expose it through port forwarding, a reverse proxy, or a public tunnel, and do not publish the local page externally.
- Login and configuration routes run before wildcard API CORS. They validate the loopback address, exact Host / port, and a random page nonce. POST requests also require a same-origin Origin and `application/json`. Protections include nonce-based CSP, `no-store`, framing restrictions, and redirect restrictions.
- Authentication bodies are limited to 16 KiB with a 10-second read timeout. Configuration bodies must be `{}`, except Online Summary settings, which accept only `enabled`, `model`, and `threshold`. The page does not persist tokens in browser storage or receive actual access tokens.
- Enter passwords only on official websites and keep device codes private. Do not share authentication files, private settings backups, or Online Summary archives.
- Claude tools can still access local files or execute commands. Continue using client-side permission prompts and project isolation; the gateway does not replace permission controls.

### Common issues

| Symptom | What to check |
| --- | --- |
| Proxy cannot listen / port already in use | Ensure only one proxy is running, inspect port 8082, and manually stop any unwanted process |
| `node: bad option: --use-system-ca` | Upgrade to Node.js 22.19.0+ or a newer supported LTS release, and check which `node` is on PATH |
| Pi dependency cannot be imported / `ERR_MODULE_NOT_FOUND` | Run `npm ci` from the project root, confirm Node.js is at least 22.19.0, and restart the proxy |
| TLS certificate errors / `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` / `SELF_SIGNED_CERT_IN_CHAIN` | Use the launcher or include `--use-system-ca` when starting Node. Ensure the required CA is trusted by the system, or set `NODE_EXTRA_CA_CERTS` to a trusted PEM bundle; do not disable TLS verification |
| Login page does not open | Use `127.0.0.1:8082/`; the proxy binds only IPv4 loopback, and localhost / IPv6 resolution may differ by environment |
| Login status returns 403 | Reload the local page to refresh its nonce; do not use another Host, a proxy, a cross-origin page, or a POST without Origin |
| Device code expires / login fails | Complete authorization on the official website, check account permissions and network / device-authorization availability, then start again |
| OpenAI 401 / refresh failure | Check environment overrides, storage permissions, and token validity; log in again through the page, and do not paste tokens into logs |
| Copilot 403 / no Copilot models | Check the Copilot subscription, organization authorization, model picker, and policies; confirm the account can access the model |
| `/v1/models` is temporarily empty | Initial discovery may exceed the response budget; retry later. Missing credentials, upstream outages, or unavailable permissions do not produce a fabricated default model |
| CLI configuration button is unavailable | Ensure Claude CLI is discoverable, matching credentials exist, settings are valid and writable, and authentication conflicts have been resolved manually |
| Statusline is unavailable / setup fails | Check that Claude Code can run, its settings are writable, and the HUD marketplace is reachable for first install. Restart a running proxy after updating its code |
| Project Code Memory switch is unavailable / conflict | Check Claude CLI, CPython 3.9+, bundle integrity, and safe writable CLI directories. With dependencies ready, explicitly turning it on backs up and replaces an existing skill under `claude-proxy/skill-backups/`; only exact known older deployments upgrade automatically, including at startup while the switch is on. If installation fails, inspect both the skill and retained backups before retrying. Explicit off stays off after restart |
| Service registration is unavailable | Confirm macOS GUI login, safe writable paths, matching label/installation, and supported environment/TLS options; no system service is created |
| Service request disconnects / result is unknown | Let the page reconnect and verify its operation; do not repeat a lost POST blindly. Inspect private logs and status |
| Service reports recovery_failed / fails after paths move | Start `bash mac/start-proxy.sh` manually, inspect the matching LaunchAgent and private logs, and repair paths without overwriting another installation |
| Setup succeeds but Claude bypasses the gateway | Open a new terminal, check shell / project / local / managed overrides, and ensure the proxy and CLI use the same `CLAUDE_CONFIG_DIR` |
| Unknown model returns 400 | Copy an available ID from the current `/v1/models`; explicit unsupported model types do not automatically fall back |
| 429 / quota error | Wait according to upstream limits or adjust the account / model, and inspect upstream usage and quota |
| Streaming fails midway / empty content | Inspect status and SSE errors; check the network, upstream terminal events, model permissions, and timeouts |
| Cache hit is 0 | Caching is controlled upstream; check key / session identity, system / tools stability, and switches. Replay hits are not the same as billable prompt-cache hits |
| Online Summary state is unreadable | Check archive integrity and permissions, restore trusted state, or start a new session. Do not delete the ledger during an active session |
| Online Summary does not summarize | Check `Summary model failed` in the proxy's stderr log, the selected model on the **Settings** tab, and ChatGPT / Copilot login. `recalled_results` in `Gateway online summary` shows how often the main model re-read archives |

## Offline tests

From the project root, using Node.js 22.19.0+ and the locked npm dependencies (dependency installation requires registry access unless already cached):

```bash
npm ci
node --test test/*.test.js
node --check mac/proxy.js
node --check windows/proxy.js
bash -n mac/start-proxy.sh
cmp mac/proxy.js windows/proxy.js
git diff --check
```

To keep feature-toggle, archive, and configuration tests away from personal directories, use an isolated HOME on macOS / Linux:

```bash
TEST_HOME="$(mktemp -d)"
HOME="$TEST_HOME" CLAUDE_CONFIG_DIR="$TEST_HOME/config" \
  node --test test/*.test.js
# After checking the results, remove the TEST_HOME you just created if desired.
```

In Windows PowerShell, create a separate temporary directory and set `HOME`, `USERPROFILE`, and `CLAUDE_CONFIG_DIR` for that test run, restoring the original environment afterward. `node --check` also works on Windows; `bash -n` / `cmp` require Git Bash or equivalent tools.

The default suite uses mocked upstreams and temporary directories. It covers device authorization, token-refresh races, catalog invalidation, JSON / SSE, tools / images, cache usage, Responses replay, genuine client disconnects, login-route security, and private settings backups. HTTP end-to-end tests exercise both GPT and Copilot paths and reject unknown models. Statusline tests deploy/run only in temporary roots with synthetic input. Service tests mock system-management commands and run fake proxies on random non-8082 ports; VM/e2e tests inject a fake service. Project Code Memory tests use temporary CLI roots, fake dependency/model calls, and isolated Python `pcm.py` runs in temporary repositories, covering exact-file recognition, explicit backup replacement, known-older automatic upgrades, symlink/path safety, first-start enablement, explicit off, serialized installation/removal, empty-target races, publication-failure recovery, backup/cache retention, local JSON/SSE replies, record validation, and failed-write cleanup. Online Summary tests use temporary settings/archive roots and fake summary models. No real Statusline configuration, global skill installation, or launchd registration/restart is performed.

Capacity-launcher tests use temporary homes/config roots for adoption, path refresh, persistent opt-out, private digest backups, shell conflicts, permissions/symlinks, syntax failures, concurrent edits, fresh-zsh argument forwarding, and Node PATH/fallback behavior. Full-startup VM tests cover the branch after the inert legacy settings-sync boundary: launcher installation and maximum-capacity sync run only after listening succeeds, never block startup, and only warn on failure. The tests also check that startup does not add or overwrite subagent model settings. Post-login tests verify fresh GPT-only maximum-capacity discovery, Copilot-login isolation, and preserving old values on failure. GPT capacity sync tests inject a temporary config root, empty environment, mock credential store, and fake dynamic catalog into the real setup factory, covering absent/disappearing credentials, invalid capacities, superseded discoveries, exact backups, idempotent restarts, startup retries, unrelated-settings preservation, and credential-safe failure logging. They do not restart the current proxy or modify real user settings or `.zshrc`.

Historical installer upgrade tests read original Git blobs at `f3fab02` and `530542c^`; the checkout must include those objects (a history-free archive or overly shallow clone is insufficient).

Run `node --test test/provider-parity.test.js` to compare the current gateway against pre-Pi commit `3154dc1cbcf71756d5054747ac102b7bc48086a8`, which must be present in local Git history. It sends two-turn Claude and Codex conversations to each gateway on loopback with mocked upstreams. It compares the reconstructed client responses and captured upstream requests, including tool-result linkage, Claude signatures and cache controls, and byte-exact Codex replay. It records known wire differences rather than assuming they have identical behavior on a live provider.

`claude-cli.test.js` is skipped by default. Set `RUN_CLAUDE_CLI_TESTS=1` only when explicitly choosing to run isolated checks with the locally installed CLI. It still uses mocked gateways and does not validate real account authorization or real upstream access.

Windows PowerShell installation and wrapper execution are covered with temporary profiles: real PowerShell parsing, argument/standard-stream/exit-code preservation, Node fallback, backup/opt-out and isolated proxy-startup regressions. Optional installed-CLI tests use local mock upstreams. Real provider accounts and interactive terminal/profile-policy combinations are not covered by these tests; macOS execution tests still require zsh.

## License

The project retains the root [MIT LICENSE](LICENSE). `lib/device-login.js` preserves its Pi source attribution; the corresponding third-party MIT license is in [third-party/pi/LICENSE](third-party/pi/LICENSE). Project Code Memory retains its [MIT LICENSE](project-code-memory/LICENSE); source-owner authorization and pinned bundle provenance are recorded in [project-code-memory/SOURCE.md](project-code-memory/SOURCE.md).
