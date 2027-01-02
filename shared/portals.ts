import type { AccountView } from "./model";

type Portal = [label: string, url: string];
const anthropic: Portal[] = [
  ["API spending", "https://platform.claude.com/spending/api-usage"],
  ["API spending limits", "https://platform.claude.com/spending/spend-limits"],
  ["API billing and credits", "https://platform.claude.com/spending/billing"],
];
const openai: Portal[] = [
  ["API spending", "https://platform.openai.com/usage"],
  ["API spending limits", "https://platform.openai.com/settings/organization/limits"],
  ["API billing and credits", "https://platform.openai.com/settings/organization/billing/overview"],
];
const deepseek: Portal[] = [
  ["DeepSeek usage", "https://platform.deepseek.com/usage"],
  ["Balance and billing", "https://platform.deepseek.com/"],
];

export function portals(
  account: Pick<AccountView, "family" | "auth" | "api" | "azure" | "bedrock" | "vertex">,
): Portal[] {
  if (account.azure || account.bedrock || account.vertex) return [];
  const base = account.api?.baseUrl?.trim();
  if (base) {
    if (/^https:\/\/api\.deepseek\.com(?:\/|$)/i.test(base)) return deepseek;
    if (/^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(base)) return anthropic;
    if (/^https:\/\/api\.openai\.com(?:\/|$)/i.test(base)) return openai;
    return [];
  }
  if (account.auth === "api" || account.api) {
    if (account.family === "codex") return openai;
    if (account.family === "claude" || account.family === "pi") return anthropic;
    return [];
  }
  switch (account.family) {
    case "claude":
      return [
        ["Manage plan and invoices", "https://claude.ai/settings/billing"],
        ["Usage and spending limits", "https://claude.ai/settings/usage"],
        ...anthropic,
      ];
    case "codex":
      return [
        ["Manage ChatGPT plan", "https://chatgpt.com/#settings/Account"],
        ["Codex usage and credits", "https://chatgpt.com/codex/settings/usage"],
        ...openai,
      ];
    case "antigravity":
      return [["Manage Google One plan", "https://one.google.com/settings"]];
    case "grok":
      return [["Grok account settings", "https://grok.com/"]];
    default:
      return [];
  }
}

export function isApiPortal(input: string): boolean {
  return [anthropic, openai, deepseek].some((links) => links.some(([, url]) => url === input));
}
