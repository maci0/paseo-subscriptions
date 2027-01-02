Manage Claude, Codex, Antigravity, Grok and Pi accounts in the Paseo sidebar. Pick an account in the message box, see the usage each provider reports and switch accounts at limits where the provider allows it.

Subscriptions 3.0.0 adds isolated browser sign-in, local Claude auth import and portable account bundles. See [Moving accounts](docs/migration.md#moving-subscription-accounts-between-hosts).

## Getting started

The daemon must run Paseo 0.23.0 or newer, and desktop and mobile apps 0.20.2 or newer. Install the provider's CLI on the host, enable the provider in Paseo, then sign in or add accounts from the sidebar.

Added Antigravity accounts need Linux. Moving their conversations uses `sqlite3` on the daemon host, and finding the CLI login's desktop sign-in uses `secret-tool` and `gdbus`. On Debian and Ubuntu, install `sqlite3 libsecret-tools libglib2.0-bin`. On macOS, the plugin runs the system's `/bin/ps` to see which processes use an account's folder. Install `aws` for Bedrock checks and `gcloud` for Vertex AI accounts and discovery.

## Usage and billing

Cards show renewal dates, mark the estimated ones and list banked resets that are about to expire. The count of banked resets includes those that refill only Fable. Budgets for Claude and Codex API accounts estimate spend from local token counts and the rates you enter. Their alerts don't stop any spending. You can add a Vertex AI service account under Claude, Antigravity or Pi, and OpenCode can use it for Vertex models.

## Access and account switching

The plugin reads CLI sign-ins, usage reports, session files and Paseo's chat history. It creates account folders, writes configuration and terminal scripts, and contacts providers to sign in, read usage and carry out account actions. Install it once on each host. Migrate ZeroSub and Paseo Subscriptions 2.7 or earlier before installing. Since 2.8, the plugin ID is `paseo-subscriptions` and the RPCs are named `subscriptions.*`.

Switching an account can copy the chat's history to that account's folder. Continuing a chat in another agent can send the conversation and its tool results to another account or provider. Forking to another provider and automatic paid API fallback are both optional. Providers bill paid requests.
