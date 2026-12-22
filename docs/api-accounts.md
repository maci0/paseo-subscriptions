# Paid API accounts

[All guides](../README.md#guides)

- [Anthropic API accounts](#anthropic-api-accounts)
- [OpenAI API-key accounts](#openai-api-key-accounts)
- [Azure OpenAI accounts](#azure-openai-accounts)
- [AWS Bedrock accounts](#aws-bedrock-accounts)
- [Antigravity gateway accounts](#antigravity-gateway-accounts)

Paid requests can exceed credits. Select an account per agent or make it the default. A paid account never becomes the default just because the CLI login is missing. [Automatic fallback](failover.md#when-every-account-of-a-provider-is-out) requires opt-in, exhausted or unavailable subscriptions and no usable enabled banked reset.

## Anthropic API accounts

Choose **Claude → Add → API key or token**. Select the key type and enter the credential. Leave the base URL empty for Anthropic or enter a compatible endpoint. Only direct Anthropic accounts qualify for automatic fallback. [Local budgets](usage.md#api-budgets) estimate spend without enforcing a cap.

## OpenAI API-key accounts

ChatGPT (Codex) agents can use an OpenAI API key. OpenAI bills API requests per use.

Under ChatGPT (Codex), choose **Add → OpenAI API key** and enter a name and key. Codex uses its own API-key login (`account/login/start` with `type: "apiKey"`, as in `codex login --with-api-key`) to write the key to the account's `auth.json`. The first turn reveals a refused key and the card asks for a replacement. The key goes only to OpenAI's API. For another endpoint, add an [Azure OpenAI account](#azure-openai-accounts). Use the card's key button to change it. An empty field keeps the key. The registry keeps only a short hash (`api|openai|<hash>`) and the app shows only the last four characters.

See **Routing** under [Azure OpenAI accounts](#azure-openai-accounts) for the same rules. The timeline reports moves to a pay-per-use OpenAI API key. The account has no usage windows, banked resets or Fast mode.

## Antigravity gateway accounts

On Linux, Antigravity agents can use a Gemini-compatible model gateway. Choose **Antigravity → Add → Gateway API key** and enter a name, the gateway's base URL, its API key and an optional HTTP or HTTPS proxy. A remote gateway needs `https://`; plain `http://` is accepted only for `localhost`, `127.x.x.x` or `[::1]`, which bypass the proxy. A trailing `/v1beta` is dropped.

The home's `gateway.json` (`0600`) holds the base URL, key and proxy. Each session gets them as `AGY_LLM_GATEWAY_URL`, `AGY_LLM_GATEWAY_API_KEY` (sent by `agy` as a bearer token) and `AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`; other Antigravity credential and gateway variables are cleared. The registry keeps only a short hash and the app shows only the last four characters. The card's key button changes the URL or key; a kept key can't move to another URL. The card's proxy button changes the proxy.

The gateway manages usage and billing, so the account has no usage windows and never takes agents by itself. Pick it for an agent or make it the default; an explicit gateway default takes priority over balancing new agents. Tested with `agy` 1.5.18.

Paseo reads its provider catalog before Paseo Subscriptions routes a session. On Paseo 0.17.4, keep the CLI login signed in so this probe succeeds. If a gateway model is missing from the new-agent picker, add its exact gateway model ID to `agents.providers.antigravity.additionalModels` in [Paseo's provider configuration](https://paseo.sh/docs/custom-providers#adding-or-relabeling-models).

## Azure OpenAI accounts

A ChatGPT (Codex) account can use an Azure OpenAI resource and key to run agents on your deployments. Azure bills per token. Paseo Subscriptions manages it like any other account.

Under ChatGPT (Codex), choose **Add → Azure OpenAI (API key)** and enter the following.

- **Name**, as for any account.
- **Endpoint** must use `https://`, for example `https://<resource>.openai.azure.com/openai/v1`. The plugin removes trailing slashes and normalizes bare resource URLs or those ending in `/openai` to `/openai/v1`.
- **API key**: Key 1 or Key 2 of the resource.

No sign-in. On add or endpoint/key changes, the daemon checks the key with `GET {endpoint}/models` and an `api-key` header. A different key clears the account's cooldown. HTTP 401/403 prevents saving. Unreachable endpoints or other responses allow saving with a warning. Use the card's key button to edit the endpoint, key or price table. Leave the key empty to keep it, except when changing the endpoint. Removal requires continuing existing ChatGPT conversations elsewhere or archiving them and deletes the home, key and token counts.

### Models

Name Azure deployments after their models (for example `gpt-5.1-codex`). Paseo sends the agent's model name unchanged as the deployment name.

### Routing

Billed per use. By default, select it with the account button, `/account <name>` or the next-agent pick, or make it the default for new agents. Automatic routing skips it for limit failover, new-agent balancing, an unavailable default and **Fork the chat to the other provider**.

In **Accounts → Account settings → Limits → Paid fallback** or plugin preferences, enable **Use paid APIs as a last resort**. This host-wide switch defaults to off. Charges can continue after credits run out.

- Automatic routing uses Azure only when all ChatGPT subscriptions are limited, disabled or signed out. A limited agent spends an available banked reset first if **Use banked resets** is on. Otherwise it continues in its Azure tab, as with another ChatGPT account. The timeline cites paid Azure fallback and exhausted subscriptions. A stopped Claude chat forked via **Fork the chat to the other provider** can also land on Azure when no ChatGPT subscription has room, with a corresponding note. OpenCode forks use no Paseo Subscriptions account.
- With banked reset use also enabled, new ChatGPT agents, including Claude forks, prefer a limited subscription whose latest reading shows a usable reset. The first turn spends it. Azure is used only when no reset can be spent.
- New agents return to subscriptions once one has room. Existing Azure conversations stay there.

Azure has no 5-hour or weekly limits. Failed turns can impose a cooldown. HTTP 429 sets one minute or Azure's "retry after" (10 minutes max). `insufficient_quota` sets 30 minutes. Completed-turn warnings, such as an MCP server's "HTTP 401 Unauthorized", never affect the account. A failed turn with 401/403 triggers a key check. Mark it signed out until repaired only if Azure also refuses the key. An unreachable endpoint leaves the account unchanged.

### Key storage

Only the owner can read `$PASEO_HOME/paseo-subscriptions/data/homes/codex-<id>/azure.json`, which stores the key, endpoint and prices. The home stays in managed `homes/`, gets no terminal script and is deleted with the key once no open agent uses it. **A folder that's signed in already** only imports Claude Code folders. Re-add Azure with its key. Never link `azure.json` into or out of a Codex home. The registry marks the Azure account and stores a short key hash for duplicate detection. The app gets only the last four characters. The plugin never logs the key.

### Session setup

Sessions, `AGENTS.md`, skills and other shared entries link to `~/.codex`. There is no `auth.json`. Generate `config.toml` from `~/.codex/config.toml`, removing its top-level `model_provider`, inserting `model_provider = "zerosub_azure"` first and appending this table.

```toml
[model_providers.zerosub_azure]
name = "Azure OpenAI"
base_url = "https://<resource>.openai.azure.com/openai/v1"
env_key = "ZEROSUB_AZURE_OPENAI_API_KEY_<endpoint SHA-256>"
wire_api = "responses"
```

At session open, regenerate the config if `~/.codex/config.toml` changed. Set `CODEX_HOME` to the account home and the endpoint's `env_key` from `azure.json`. The endpoint hash keeps a concurrent edit from sending the old key to the new endpoint. Codex sends `Authorization: Bearer`, which Azure's v1 API accepts.

### Usage

Instead of bars, the card reports UTC calendar-month input, cached input and output tokens plus estimated cost. After each turn, read `~/.codex/sessions/…/rollout-…-<thread>.jsonl` and add usage since the last count. Store monthly totals by model in `$PASEO_HOME/paseo-subscriptions/data/api-usage.json`. Estimate from Codex counts using account rates in USD per million input, cached input and output tokens by model. Unpriced cached input uses the input rate. With no prices, show "cost unknown". Azure's bill is separate.

### Limitations


- As in Codex, a `profile` in `~/.codex/config.toml` can override `model_provider`. Leave inline `model_providers = { … }` unchanged. Codex writes (for example project trust) go to the generated copy and are lost on regeneration. Set them in `~/.codex/config.toml`.
- Paseo passes the key to Codex in the session environment. Anyone with process environment access can read it.
- Counts require the Codex session file. A missing file (more than 120 days back or stored elsewhere) counts as "couldn't be counted", and the card flags incomplete totals. Terminal turns are excluded.
- Existing Azure conversations keep their tabs. Only new agents return to subscriptions when room is available.

## AWS Bedrock accounts

A Claude account can run Claude Code on Amazon Bedrock in your AWS account. AWS bills per token. Paseo Subscriptions manages the account like any other.

Under Claude, choose **Add → AWS Bedrock** and enter the following. The same chooser offers a Claude subscription, an API key or token, and a signed-in folder.

- **Name**, as for any account.
- **AWS region** code, for example `us-east-1` or `eu-central-1`. On opening the form, look up the daemon's `AWS_REGION` or `AWS_DEFAULT_REGION`, its profile region in `~/.aws/config` (or `AWS_CONFIG_FILE`), or its EC2 instance region (IMDSv2). Lookup takes at most 1.5 seconds and never runs at startup.
- **Credentials**, from one of:
  - **Host's AWS credentials**: the AWS default chain where the daemon runs (its environment, `~/.aws`, an EC2 instance or ECS task role). Nothing is stored.
  - **AWS profile**: a profile in the host's `~/.aws/config`. Only its name is stored.
  - **Access key**: an access key ID and secret, with a session token for temporary credentials. Stored in the account's home (see below).
- **Models** (optional). Supply model or inference-profile IDs enabled in your AWS account for `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` and `ANTHROPIC_DEFAULT_HAIKU_MODEL`. Empty fields keep Claude Code's Bedrock defaults. Claude Code maps Paseo IDs (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`). Its `opus`, `sonnet` and `haiku` aliases can default to older, unavailable models (for example a Sonnet 4.5 profile for `sonnet` in `eu-central-1`). If an alias fails, set Opus, Sonnet and Haiku to enabled inference profiles such as `global.anthropic.claude-sonnet-5-5`.

No sign-in. On add or credential/region changes, the daemon runs `aws sts get-caller-identity`, then `aws bedrock list-inference-profiles` in the region if `aws` is installed. Missing, invalid or expired credentials and nonexistent profiles prevent saving. A missing CLI, offline host or refused profile listing permits saving with a warning. The first turn confirms access. Edit the region, credentials, models or rates with the card's key button. For an account marked signed out, **Save** checks AWS again even with nothing changed, for example after `aws sso login`; a rate change alone doesn't. New credentials or another region clear the account's cooldown. An empty secret keeps it for the same key ID. Removal moves agents to the default, deletes token counts and deletes the home, settings and access key once no open agent uses it.

### Routing

As for [Azure OpenAI accounts](#azure-openai-accounts): selected by hand or as the default, skipped by automatic routing unless the same **Use paid APIs as a last resort** switch is on. Then it takes over as a last resort:

- Automatic fallback requires every Claude subscription to be limited, disabled or signed out. A limited agent first tries another subscription with room, then a usable banked reset if **Use banked resets** is on. Only then does it switch to Bedrock in place, with a timeline note that paid Bedrock replaced exhausted subscriptions.
- With banked reset use enabled, a limited subscription whose latest reading shows a usable reset takes priority. New agents start there. Existing agents stay on resume or the 30-second check and spend the reset on their next turn. Without a usable reset, agents can start on or switch to Bedrock.
- Bedrock fallback does not pin agents. When their own or another subscription has room, or has a usable banked reset with reset use enabled, the 30-second check moves them back and notes it in the timeline. New agents also return to subscriptions. This includes ChatGPT continuations landed on Bedrock via **Fork the chat to the other provider** or **Continue on Claude (new agent)…**. Explicit picks and Bedrock defaults stay. Changing away from a Bedrock default with **Move agents to the new default** off keeps open agents pinned there.

### Claude's Auto mode

Paseo refuses Auto-mode turns on Bedrock ("Claude Auto mode requires the Anthropic API"). Auto is Paseo's default Claude mode. For Auto and unknown modes, failover, new and resumed agents, the 30-second check and ChatGPT forks skip Bedrock. Eligible direct Anthropic keys remain available with paid fallback enabled. If this leaves an agent limited, its timeline explains why and asks for a different mode, for example Accept File Edits. Paseo cannot supply the mode before creation. The plugin records `subscriptions.created-mode` when paid fallback is on and a Bedrock account exists, letting eligible new agents start on Bedrock. Explicit or default Auto-mode placement still receives Paseo's refusal. The timeline asks for another mode and the account stays unchanged.

Bedrock has no 5-hour or weekly limits. On failed turns, check the error, error rows and Claude Code's own "API Error: …" replies among the last two replies. Ignore replies that merely quote errors. Ignore warnings, error rows and tool output of completed turns, for example MCP "HTTP 401 Unauthorized" or a command's `AccessDenied`. Only the regional model refusal below is also read from completed turns.

- Throttling (`ThrottlingException`, HTTP 429, "Too many tokens") sets a one-minute cooldown. `ServiceQuotaExceededException` sets five minutes. While every subscription is exhausted, agents stay on Bedrock during failover, idle moves and the 30-second check. The refused agent reports that every account is limited.
- For `AccessDeniedException`, HTTP 401/403, invalid or expired security tokens or missing credentials, recheck with `aws sts get-caller-identity`, then `aws bedrock list-inference-profiles`. Mark signed out until settings change only if AWS also refuses, and show its reply on the card. If the check passes or cannot run (missing CLI or unreachable AWS), keep the account usable and log the result.
- Bedrock-specific model refusals ("You don't have access to the model with the specified model ID", "The provided model identifier is invalid", or a required inference profile) mark the account signed out without rechecking valid credentials. Update its model overrides. Editing prices alone leaves the refusal in place.
- Claude Code's regional model refusal ("The model … is not available on your bedrock deployment") leaves the account available for other models. The timeline names the model and suggests configuring model overrides (see **Models**) or choosing another agent model.

### Credential storage

The owner-only file `$PASEO_HOME/paseo-subscriptions/data/homes/claude-<id>/bedrock.json` stores the region, credential source, profile name, model overrides, prices and, for access-key authentication, the key ID, secret and session token. The home stays managed in `homes/`, never moves to `~/.claude-config` or the selected Claude folder, and has no terminal script because the access key is passed in the session environment. Removal deletes it and `bedrock.json`. **A folder that's signed in already** rejects folders containing `bedrock.json`. Re-add via **AWS Bedrock**. Never link `bedrock.json` into or out of a Claude home. The registry records `provider: "bedrock"`, region, source and a short hash of the access key ID. Claude API-key accounts lack the marker and keep their form. The app gets only the ID's last four characters. The plugin never logs secrets and redacts them in displayed `aws` output.

### Session setup

Shared entries link to `~/.claude`, and the home has no sign-in. Set `CLAUDE_CONFIG_DIR` to the home, `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION` and `AWS_DEFAULT_REGION`. Blank `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS` and the Vertex and Foundry switches to prevent other endpoints or sign-ins. Apply the credential source below.

- Host: the daemon's own AWS variables are left as they are.
- Profile: `AWS_PROFILE` is set, and `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and `AWS_BEARER_TOKEN_BEDROCK` are blanked, since they'd come before it.
- Access key: those three are set from `bedrock.json`, read right then, and `AWS_PROFILE` and `AWS_BEARER_TOKEN_BEDROCK` are blanked.

Set model variables from the overrides or blank them to exclude subscription models. Generate `settings.json` from `~/.claude/settings.json` plus the account's `settings.account.json`. Match the session `env` without secrets, remove `apiKeyHelper`, and remove `awsAuthRefresh` and `awsCredentialExport` unless using host credentials. Preserve any proxy set with the account's globe button.

### Usage

Instead of bars, the card reports UTC calendar-month input, cache read/write and output tokens plus estimated cost. After each turn, count assistant messages written since turn start once each from the shared Claude Code file `~/.claude/projects/<project>/<session>.jsonl` and `~/.claude/projects/<project>/<session>/subagents/*.jsonl`. Store monthly totals by model alongside Azure's in `$PASEO_HOME/paseo-subscriptions/data/api-usage.json`. Estimate from Claude Code counts using USD per million input, cache read/write and output tokens by Claude Code model name. Unpriced cache reads/writes use the input rate. With no prices, show "cost unknown". AWS's bill is separate.

### Limitations


- Paseo passes an access key to Claude Code in the session environment. Anyone with process environment access can read it. Use the host's credentials or a profile to keep it out of Paseo Subscriptions's files.
- Project settings (`.claude/settings.json` in a repository) that set another provider or AWS credentials still apply on top, as they would in Claude Code.
- Token counts need the Claude Code session file. A turn whose file isn't found is counted as "couldn't be counted", and the card says the totals are short. Turns run on the account from a terminal aren't seen, nor what a background subagent uses between turns.
- Validation checks credentials only. Models your AWS account hasn't enabled in the region fail on first use.
