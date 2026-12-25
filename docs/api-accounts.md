# Paid API accounts

[All guides](../README.md#guides)

- [Anthropic API accounts](#anthropic-api-accounts)
- [OpenAI API-key accounts](#openai-api-key-accounts)
- [Azure OpenAI accounts](#azure-openai-accounts)
- [AWS Bedrock accounts](#aws-bedrock-accounts)
- [Antigravity gateway accounts](#antigravity-gateway-accounts)

Paid requests can cost more than your credits cover. Select an account for an agent or make it the default. A paid account never becomes the default just because the CLI login is missing. [Automatic fallback](failover.md#when-every-account-of-a-provider-is-out) uses one only if you turned it on, no subscription can be used and, with **Use banked resets** on, no banked reset can be spent.

A CLI login that runs on an API key is a paid account too, so automatic routing uses it only with that setting on. Its card shows **API key** as the plan. It has no usage windows, banked resets or Fast mode. The plugin counts these:

- **Claude:** a Console sign-in, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, an `apiKeyHelper`, an Anthropic profile or workload identity, or a cloud provider chosen in the environment (such as `CLAUDE_CODE_USE_BEDROCK`).
- **Codex:** `codex login --with-api-key`.
- **Antigravity:** a Gemini key that `agy`'s settings select, `AGY_ADC_AUTH` or `AGY_LLM_GATEWAY_URL`. Like a [gateway account](#antigravity-gateway-accounts), it never gets agents automatically, also with the setting on.

## Anthropic API accounts

Choose **Claude → Add → API key or token**. Select the type of key and enter it. Leave the base URL empty for Anthropic, or enter a compatible endpoint. Only accounts that use Anthropic directly can take over automatically. A [budget](usage.md#api-budgets) estimates your spend and doesn't limit it.

## OpenAI API-key accounts

ChatGPT (Codex) agents can use an OpenAI API key. OpenAI bills each request.

Under ChatGPT (Codex), choose **Add → OpenAI API key** and enter a name and a key. Codex writes the key to the account's `auth.json` with its own API-key login (`account/login/start` with `type: "apiKey"`, as in `codex login --with-api-key`). The plugin can't check the key in advance. If OpenAI refuses it, the first turn shows that, and the card asks for another. The key goes only to OpenAI's API. For another endpoint, add an [Azure OpenAI account](#azure-openai-accounts). To change the key, use the key button on the card. An empty field keeps the present one. The registry keeps only a short hash (`api|openai|<hash>`), and the app shows only the last four characters.

Routing works as for [Azure OpenAI accounts](#routing). The timeline says when an agent moves to an OpenAI API key that is billed per use. The account has no usage windows, banked resets or Fast mode.

## Antigravity gateway accounts

On Linux, Antigravity agents can use a model gateway that is compatible with Gemini. Choose **Antigravity → Add → Gateway API key** and enter a name, the gateway's base URL, its API key and, if you need one, an HTTP or HTTPS proxy. A remote gateway needs `https://`. Plain `http://` is accepted only for `localhost`, `127.x.x.x` and `[::1]`, which don't go through the proxy. A `/v1beta` at the end is dropped.

`gateway.json` (`0600`) in the account home holds the base URL, key and proxy. Each session gets them as `AGY_LLM_GATEWAY_URL`, `AGY_LLM_GATEWAY_API_KEY` (which `agy` sends as a bearer token) and `AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`. The plugin clears other Antigravity credential and gateway variables. The registry keeps only a short hash, and the app shows only the last four characters. The key button on the card changes the URL or the key. A key you keep can't move to another URL. The proxy button changes the proxy.

The gateway manages usage and billing, so the account has no usage windows and never gets agents automatically. Choose it for an agent or make it the default. As the default it gets every new agent, also with a strategy that spreads them over several accounts. Tested with `agy` 1.5.18.

Paseo reads the provider's model list before the plugin routes a session. Keep the CLI login signed in so that this works. If a gateway model is missing when you start an agent, add its exact ID to `agents.providers.antigravity.additionalModels` in [Paseo's provider configuration](https://paseo.sh/docs/custom-providers#adding-or-relabeling-models).

## Azure OpenAI accounts

A ChatGPT (Codex) account can run agents on your own deployments with an Azure OpenAI resource and key. Azure bills per token. Otherwise Paseo Subscriptions manages it like any other account.

Under ChatGPT (Codex), choose **Add → Azure OpenAI (API key)** and enter:

- **Name**, as for any account.
- **Endpoint**, which must use `https://`, for example `https://<resource>.openai.azure.com/openai/v1`. The plugin removes slashes at the end. It completes a URL that is only the resource, or ends in `/openai`, to `/openai/v1`.
- **API key**: Key 1 or Key 2 of the resource.

There is no sign-in. When you add the account or change its endpoint or key, the daemon checks the key with `GET {endpoint}/models` and an `api-key` header. HTTP 401 or 403 prevents saving. With an endpoint it can't reach, or any other response, the plugin saves and warns you. A different key ends the account's cooldown. To change the endpoint, key or price table, use the key button on the card. Leave the key empty to keep it, unless you change the endpoint.

Before you remove the account, archive the ChatGPT conversations on it. To carry on with one, continue it on another account first. Removing the account deletes its token counts and moves the home with its key to the trash (see [Key storage](#key-storage)).

### Models

Name Azure deployments after their models (`gpt-5.1-codex`, for example). Paseo sends the agent's model name unchanged as the name of the deployment.

### Routing

Azure bills each use. Unless you change it, an agent uses the account only when you choose it with the account button, `/account <name>` or the next-agent pick, or make it the default for new agents. Automatic routing skips it at a limit, for new agents, when the default can't be used and in **Fork when all accounts are out**.

To change that, turn on **Use paid APIs as a last resort** in **Accounts → Account settings → Limits → Paid fallback** or in plugin preferences. It applies to the whole host and is off by default. Charges can continue after your credits run out.

- Automatic routing then uses Azure only when every ChatGPT subscription is limited, disabled or signed out. If **Use banked resets** is on, a limited agent first spends an available reset, its own account's or another subscription's. Otherwise it continues in its Azure tab, as it would with another ChatGPT account, and the timeline says that it uses paid Azure because the subscriptions are used up. A stopped Claude chat forked by **Fork when all accounts are out** can also use Azure when no ChatGPT subscription has room, with a note that says so. Forks to OpenCode use no Paseo Subscriptions account.
- If **Use banked resets** is on too, a new ChatGPT agent, including the fork of a Claude chat, prefers a limited subscription whose latest reading shows a reset that can be used. Its first turn spends the reset. Azure is used only when no reset can be spent.
- New agents return to subscriptions once one has room. Existing Azure conversations stay where they are.

Azure has no 5-hour or weekly limits. A failed turn can put the account on a cooldown. HTTP 429 sets one minute, or the time in Azure's "retry after", up to 10 minutes. `insufficient_quota` or a spend limit sets 30 minutes. A warning in a completed turn, such as an MCP server's "HTTP 401 Unauthorized", never affects the account. After a failed turn with 401 or 403, the plugin checks the key. It marks the account signed out until you repair it only if Azure refuses the key too. If it can't reach the endpoint, the account stays as it is.

### Key storage

`$PASEO_HOME/paseo-subscriptions/data/homes/codex-<id>/azure.json` holds the key, endpoint and prices, and only the owner can read it. The home stays in `homes/` and has no terminal script. When you remove the account, it moves with the key to `data/trash/` for 7 days once no open agent uses it. **A folder that's signed in already** accepts only Claude Code folders, so to bring an Azure account back, add it again with its key. `azure.json` is never linked into or out of a Codex home. The registry marks the account as an Azure one and stores a short hash of the key to recognize duplicates. The app gets only the last four characters. The plugin never logs the key.

### Session setup

Sessions, `AGENTS.md`, skills and other shared entries are links to `~/.codex`. There is no `auth.json`. The plugin generates `config.toml` from `~/.codex/config.toml`: it removes the top-level `model_provider`, puts `model_provider = "zerosub_azure"` first and adds this table at the end.

```toml
[model_providers.zerosub_azure]
name = "Azure OpenAI"
base_url = "https://<resource>.openai.azure.com/openai/v1"
env_key = "ZEROSUB_AZURE_OPENAI_API_KEY_<endpoint SHA-256>"
wire_api = "responses"
```

If `~/.codex/config.toml` has changed, the plugin generates the file again when a session opens. It sets `CODEX_HOME` to the account home and the variable named by `env_key` to the key from `azure.json`. That name contains a hash of the endpoint, so an edit at the same moment can't send the old key to the new endpoint. Codex sends `Authorization: Bearer`, which Azure's v1 API accepts.

### Usage

Instead of bars, the card shows the input, cached input and output tokens of the UTC calendar month and an estimated cost. After each turn, the plugin reads `~/.codex/sessions/…/rollout-…-<thread>.jsonl` and adds what was used since the last count. It stores monthly totals per model in `$PASEO_HOME/paseo-subscriptions/data/api-usage.json`. The estimate uses Codex's counts and the account's prices in USD per million input, cached input and output tokens of each model. Cache writes, and cached input without a price, use the input price. Without any prices, the card says "cost unknown". Azure's bill is separate.

### Limitations

- As in Codex itself, a `profile` in `~/.codex/config.toml` can override `model_provider`. If that file has an inline `model_providers = { … }`, Codex refuses the account's config. Write those providers as `[model_providers.<id>]` tables. What Codex itself writes to its config (which projects you trust, for example) goes to the generated copy and is lost when that is generated again. Set it in `~/.codex/config.toml`.
- Codex gets the key in the session's environment, which other processes of the same user can read.
- Counting needs Codex's session file. If the file is missing (older than 120 days, or somewhere else) or a completed turn has no count in it, the card says "couldn't be counted" and marks the total as incomplete. Turns in a terminal are counted only if the thread runs in Paseo again.
- Existing Azure conversations keep their tabs. Only new agents return to subscriptions when one has room.

## AWS Bedrock accounts

A Claude account can run Claude Code on Amazon Bedrock in your AWS account. AWS bills per token. Otherwise Paseo Subscriptions manages it like any other account.

Under Claude, choose **Add → AWS Bedrock** and enter:

- **Name**, as for any account.
- **AWS region** code, for example `us-east-1` or `eu-central-1`. When you open the form, the plugin looks for one in the daemon's `AWS_REGION` or `AWS_DEFAULT_REGION`, then in its profile in `~/.aws/config` (or `AWS_CONFIG_FILE`), then in the EC2 instance's metadata (IMDSv2). This takes at most 1.5 seconds and never runs at startup.
- **Credentials**, one of:
  - **Host's AWS credentials**: the AWS default chain where the daemon runs (its environment, `~/.aws`, the role of an EC2 instance or ECS task). The plugin stores nothing.
  - **AWS profile**: a profile in the host's `~/.aws/config`. The plugin stores only its name.
  - **Access key**: an access key ID and secret, with a session token for temporary credentials. The plugin stores them in the account's home (see below).
- **Models** (optional): the IDs of models or inference profiles that are enabled in your AWS account, for `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` and `ANTHROPIC_DEFAULT_HAIKU_MODEL`. An empty field keeps Claude Code's default for Bedrock. Claude Code translates Paseo's IDs (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`). Its names `opus`, `sonnet` and `haiku` can stand for older models you can't use (a Sonnet 4.5 profile for `sonnet` in `eu-central-1`, for example). If one fails, set Opus, Sonnet and Haiku to enabled inference profiles such as `global.anthropic.claude-sonnet-5-5`.

There is no sign-in. When you add the account or change its credentials or region, the daemon runs `aws sts get-caller-identity` and then `aws bedrock list-inference-profiles` in the region, if `aws` is installed. With **Host's AWS credentials** and `AWS_BEARER_TOKEN_BEDROCK` set, only the second command runs, and a refusal allows saving with a warning.

- Missing, invalid or expired credentials, and a profile that doesn't exist, prevent saving.
- Without the CLI, without a network, or if AWS refuses to list the profiles, the plugin saves and warns you. The first turn shows whether you have access.

To change the region, credentials, models or prices, use the key button on the card. If the account is marked signed out, **Save** checks AWS again even when you changed nothing, for example after `aws sso login`. Changing only prices doesn't. Another region, credential source, profile or access key ID ends the account's cooldown. A new secret or session token for the same key ID doesn't. Leave the secret empty to keep the one saved for the same key ID.

Removing the account moves its agents to the default and deletes its token counts. Once no open agent uses the home, it moves with its settings and access key to `data/trash/` for 7 days.

### Routing Bedrock agents

As with [Azure OpenAI accounts](#routing), you choose the account by hand or make it the default, and automatic routing skips it unless **Use paid APIs as a last resort** is on. With that on:

- Automatic fallback needs every Claude subscription to be limited, disabled or signed out. A limited agent first tries another subscription with room, then a banked reset if **Use banked resets** is on. Only then does it switch to Bedrock, in place, and the timeline says that paid Bedrock took over because the subscriptions are used up.
- With **Use banked resets** on, a limited subscription whose latest reading shows a reset that can be used comes first. New agents start there. An existing agent stays there when it resumes and at the 30-second check, and its next turn spends the reset. Without such a reset, agents can start on Bedrock or switch to it.
- Bedrock fallback doesn't pin agents. When their own subscription or another has room, or a banked reset that can be used with **Use banked resets** on, the 30-second check moves them back and notes it in the timeline. New agents also return to subscriptions. This includes continued ChatGPT chats that **Fork when all accounts are out** or **Continue on Claude (new agent)…** put on Bedrock. Agents you put on Bedrock yourself, and those that follow a Bedrock default, stay. If you change the default from Bedrock to another account with **Move agents to the new default** off, open agents stay on Bedrock.

### Limits and refusals

Bedrock has no 5-hour or weekly limits. After a failed turn, the plugin reads the error, the error rows and, among the last two replies, Claude Code's own failure messages ("API Error: …", "AWS authentication failed · …", "AWS credentials expired or invalid · …"). It ignores replies that only quote an error. It also ignores warnings, error rows and tool output of completed turns, such as an MCP server's "HTTP 401 Unauthorized" or a command's `AccessDenied`. The one message it also reads from completed turns is the refusal of a model in the region (the last item below).

- Throttling (`ThrottlingException`, HTTP 429, "Too many tokens") sets a cooldown of one minute. `ServiceQuotaExceededException` sets five minutes. While every subscription is used up, switches at a limit, idle moves and the 30-second check leave agents on Bedrock. The agent that was refused says that every account is limited.
- After `AccessDeniedException`, HTTP 401 or 403, an invalid or expired security token, an expired SSO session or missing credentials, the plugin checks with `aws sts get-caller-identity` and then `aws bedrock list-inference-profiles`. It marks the account signed out until its settings change only if AWS refuses these too, and the card shows AWS's reply. If the check passes or can't run (no CLI, or AWS can't be reached), the account stays in use and the log has the result.
- When Bedrock refuses a model ("You don't have access to the model with the specified model ID", "The provided model identifier is invalid", or an inference profile is needed), the account is marked signed out without checking the credentials, which are valid. Change its models. Editing only prices leaves the account as it is.
- When Claude Code says that a model isn't offered in the region ("The model … is not available on your bedrock deployment"), the account stays available for other models. The timeline names the model and suggests setting the account's models (see **Models**) or choosing another model for the agent.

### Credential storage

`$PASEO_HOME/paseo-subscriptions/data/homes/claude-<id>/bedrock.json` holds the region, the credential source, the profile's name, the models and the prices. With an access key, it also holds the key ID, secret and session token. Only the owner can read it. The home stays in `homes/`. It never moves to `~/.claude-config` or the Claude folder you selected, and has no terminal script, because sessions get the access key in their environment. When you remove the account, the home moves with `bedrock.json` to `data/trash/` for 7 days.

**A folder that's signed in already** refuses a folder with a `bedrock.json`. Add the account again with **AWS Bedrock**. `bedrock.json` is never linked into or out of a Claude home. The registry records `provider: "bedrock"`, the region, the source and a short hash of the access key ID. Claude API-key accounts don't have that entry and keep their own form. The app gets only the ID's last four characters. The plugin never logs secrets, and removes them from `aws` output before it shows it.

### Bedrock session setup

Shared entries are links to `~/.claude`, and the home has no sign-in. The plugin sets `CLAUDE_CONFIG_DIR` to the home, `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION` and `AWS_DEFAULT_REGION`. So that no other endpoint or sign-in applies, it blanks `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_PROFILE`, `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS` and the switches for Vertex and Foundry. The credential source decides the rest:

- Host: the daemon's own AWS variables stay as they are.
- Profile: `AWS_PROFILE` is set. `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and `AWS_BEARER_TOKEN_BEDROCK` are blanked, because they would take precedence.
- Access key: the first three of those are set from `bedrock.json`, read at that moment. `AWS_PROFILE` and `AWS_BEARER_TOKEN_BEDROCK` are blanked.

The variables for models are set from the account's settings, or blanked so that the models of a subscription don't apply. `ANTHROPIC_SMALL_FAST_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION` are blanked, so the Haiku model uses the account's region too.

`settings.json` is generated from `~/.claude/settings.json` and the account's `settings.account.json`. Its `env` matches the session's, without secrets. The plugin removes `apiKeyHelper` and, unless the account uses the host's credentials, `awsAuthRefresh` and `awsCredentialExport`. It keeps a proxy set with the globe button on the card.

### Bedrock usage

Instead of bars, the card shows the input, cache read, cache write and output tokens of the UTC calendar month and an estimated cost. After each turn, the plugin counts each assistant message written since the turn started once, from the shared Claude Code files `~/.claude/projects/<project>/<session>.jsonl` and `~/.claude/projects/<project>/<session>/subagents/*.jsonl`. It stores monthly totals per model beside Azure's in `$PASEO_HOME/paseo-subscriptions/data/api-usage.json`. The estimate uses Claude Code's counts and prices in USD per million input, cache read, cache write and output tokens, by Claude Code's names for the models. Cache reads and writes without a price use the input price. Without any prices, the card says "cost unknown". AWS's bill is separate.

### Bedrock limitations

- Claude Code gets an access key in the session's environment, which other processes of the same user can read. Use the host's credentials or a profile to keep keys out of the plugin's files.
- A project's settings (`.claude/settings.json`) that set another provider or AWS credentials still apply, as in Claude Code itself.
- Counting needs Claude Code's session file. If it is missing, the card says "couldn't be counted" and marks the total as too low. Turns in a terminal, and what background subagents use between turns, aren't counted.
- The check when you save covers only the credentials. A model that isn't enabled in the AWS region fails on first use.
