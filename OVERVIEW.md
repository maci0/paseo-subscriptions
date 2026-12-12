Manage Claude, Codex, Antigravity, Grok, Cursor and Pi accounts from the Paseo sidebar. Choose an account in the composer, check usage and switch when a quota runs out.

## Getting started

Use Paseo 0.21.1 or later on the daemon and clients. Install the provider CLI on the daemon host and enable the provider in Paseo. Added Antigravity and Cursor accounts currently require Linux. Start with the CLI login or add another account from the sidebar.

## Usage and billing

Record renewal dates, mark estimates and see expiring reset credits. Claude and Codex API budgets use local token readings and rates you supply. They warn about estimated spend and do not enforce a billing limit. Optional Vertex AI discovery lists deployed models through the host's gcloud account.

## Access and account switching

The plugin reads CLI sign-ins, usage reports, session files and Paseo history. It creates account directories, writes configuration and launchers, and contacts providers for login, usage and account actions. Each host keeps its own data. This plugin shares the zerosub runtime ID and account directory with ZeroSub. Use one installation per host.

When switching accounts, conversation history can be copied to another account home. A continuation may send conversation content and tool results to another account or provider. Cross-provider fallback and automatic paid API fallback are optional. Paid requests incur provider charges.
