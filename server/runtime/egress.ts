import { ANTHROPIC_API } from "../../shared/model";
import { proxiedFetch } from "./proxy";

/** Anthropic's edge (Cloudflare) answers this with the address it sees the request come from. */
export const TRACE_URL = `${ANTHROPIC_API}/cdn-cgi/trace`;

/** `ip=` and `loc=` from a `/cdn-cgi/trace` answer (one `key=value` a line). */
export function parseTrace(text: string): { ip: string; country: string | null } | null {
  let ip: string | undefined;
  let country: string | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("ip=")) ip = line.slice(3).trim();
    else if (line.startsWith("loc=")) country = line.slice(4).trim() || null;
  }
  return ip ? { ip, country } : null;
}

/** Host of `url` (lowercase, no port), or null when unparseable. */
export function hostOf(url: string | null | undefined): string | null {
  return url && URL.canParse(url) ? new URL(url).hostname.toLowerCase() : null;
}

/** Asks Anthropic's host, through `proxy`, what address requests come from. */
export async function anthropicEgress(proxy: string | null): Promise<{ ip: string; country: string | null }> {
  const response = await proxiedFetch(proxy, TRACE_URL, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }
  const seen = parseTrace(await response.text());
  if (!seen) throw new Error("The answer didn't say");
  return seen;
}
