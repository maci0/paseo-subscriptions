Manage Claude, Codex, Antigravity, Grok, Cursor and Pi accounts in the Paseo sidebar. Pick accounts in the composer, track reported usage and switch at quota limits where supported.

## Getting started

Use Paseo 0.21.1+ on the daemon and 0.20.2+ on desktop and mobile clients. Install the provider CLI on the host, enable the provider in Paseo, then use its login or add accounts in the sidebar. Added Antigravity and Cursor accounts currently require Linux; Antigravity on Linux also needs `sqlite3`, `secret-tool` and `gdbus` on the daemon host (Debian/Ubuntu: `sqlite3 libsecret-tools libglib2.0-bin`). On macOS, home-process checks spawn `/bin/ps` (stock macOS; no install needed). Install `aws` for Bedrock credential checks or `gcloud` for Vertex AI setup and discovery.

## Usage and billing

Track renewals, mark estimates and see expiring resets. Banked totals include Fable-only resets. Claude and Codex API budgets estimate spend from local token counts and your rates. Alerts impose no cap. Add a Vertex AI service account under Claude, Antigravity or Pi. You can also use it for OpenCode Vertex models.

## Access and account switching

The plugin reads CLI sign-ins, usage reports, session files and Paseo history, creates account directories, writes configuration and launchers, and contacts providers for login, usage and account actions. Use one installation per host. Migrate ZeroSub and Paseo Subscriptions through 2.7 before installing. Version 2.8 uses the `paseo-subscriptions` plugin ID and `subscriptions.*` RPCs.

Switches may copy history to another account home. Continuations may send conversations and tool results across accounts or providers. Cross-provider and automatic paid API fallback are optional. Providers bill paid requests.
