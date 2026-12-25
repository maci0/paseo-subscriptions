import { HIDDEN } from "../../shared/model";

// Proxy environment variables: reading them, matching targets against no_proxy, and checking and masking
// a proxy URL. In `storage/` so building an account's environment doesn't import `runtime/proxy`'s network code.

/** Node clients' read order (undici's `EnvHttpProxyAgent`, used by Pi): the first set wins. */
export const PROXY_KEYS = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"] as const;

/** The environment's proxy, by `PROXY_KEYS` order; null without one. */
export function proxyFromEnv(env: Record<string, string | undefined>): string | null {
  for (const key of PROXY_KEYS) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return null;
}

export const NO_PROXY_KEYS = ["no_proxy", "NO_PROXY"] as const;

/**
 * An entry in the form `URL` stores its host: ASCII (punycode), lowercased, so a Unicode
 * spelling, its NFD form and its `xn--` form compare equal. A `*.`/`.` prefix, `:port`
 * suffix and trailing dot ride along; an IPv6 literal keeps its colons (already ASCII).
 */
function asciiHost(entry: string): string {
  const prefix = entry.startsWith("*.") ? "*." : entry.startsWith(".") ? "." : "";
  let rest = entry.slice(prefix.length);
  let port = "";
  const colon = rest.lastIndexOf(":");
  const bracket = rest.indexOf("]");
  // A `:port` suffix rides on a bracketed IPv6 literal or a colon-free host; a bare IPv6
  // entry (`::1`) has several colons and no port to strip.
  if (
    colon >= 0 &&
    (bracket >= 0 ? colon > bracket : rest.split(":").length <= 2) &&
    /^\d*$/.test(rest.slice(colon + 1))
  ) {
    port = rest.slice(colon);
    rest = rest.slice(0, colon);
  }
  let host = rest.toLowerCase();
  // `URL.hostname` brackets an IPv6 literal, a bare entry (`::1`) does not: one spelling for both.
  if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
  if (host && !host.includes(":")) {
    try {
      host = new URL(`https://${rest}/`).hostname;
    } catch {
      // Not a host `URL` can parse (a pattern, an address range): keep the lowercased entry.
    }
  }
  return `${prefix}${host.replace(/\.$/, "")}${port}`;
}

/** Hosts kept direct when Paseo Subscriptions gives a process a proxy: this machine, which may run a local gateway. */
export const REQUIRED_NO_PROXY = ["localhost", "127.0.0.1", "::1"] as const;

/** For Claude Code, its updater's host as well. */
const CLAUDE_REQUIRED_NO_PROXY = [...REQUIRED_NO_PROXY, "downloads.claude.ai"] as const;

/** The no-proxy list in an environment: `*` if either variable is, else both when they differ. */
export function noProxyFromEnv(env: Record<string, string | undefined>): string | null {
  const { no_proxy: lower, NO_PROXY: upper } = env;
  if (lower === "*" || upper === "*") return "*";
  if (lower && upper && lower !== upper) return `${lower},${upper}`;
  return lower || upper || null;
}

/**
 * Whether `noProxy` sends `target` direct: a lone `*` matches all, `host:port`, `.suffix` or
 * `*.suffix` (the domain or any subdomain) with an optional port, a trailing dot ignored, else
 * the exact host. A `*` among other entries is literal, as Claude Code reads it.
 */
export function bypassesProxy(noProxy: string | null, target: string): boolean {
  if (!noProxy) return false;
  if (noProxy === "*") return true;
  if (!URL.canParse(target)) return false;
  const url = new URL(target);
  const host = asciiHost(url.hostname);
  const port = url.port || (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80");
  return noProxy
    .split(/[,\s]+/)
    .filter(Boolean)
    .some((raw) => {
      let entry = asciiHost(raw);
      let ported = false;
      const close = entry.indexOf("]");
      const colon = entry.lastIndexOf(":");
      if (colon > close && (close >= 0 || !entry.slice(0, colon).includes(":"))) {
        if (entry.slice(colon + 1) !== port) return false;
        entry = entry.slice(0, colon);
        ported = true;
      }
      entry = entry.replace(/\.$/, "");
      // `*` with the target's port matches all (as undici reads it); a bare `*` entry among
      // others is literal: only a lone `*` matches everything (above).
      if (entry === "*") return ported;
      if (entry.startsWith(".") || entry.startsWith("*.")) {
        const suffix = entry.replace(/^\*?\./, ".");
        return host === suffix.slice(1) || host.endsWith(suffix);
      }
      return host === entry;
    });
}

/** The proxy a CLI run with `env` would use for `target`; null when it goes direct. */
export function proxyFor(env: Record<string, string | undefined>, target: string): string | null {
  const proxy = proxyFromEnv(env);
  return proxy && !bypassesProxy(noProxyFromEnv(env), target) ? proxy : null;
}

/** Where Claude Code signs in, reads usage and sends an account's requests. */
const CLAUDE_DOMAINS = ["anthropic.com", "claude.ai", "claude.com"];

/** `noProxy` without anything that could send Anthropic or Claude traffic past the proxy (see `withoutDomains`). */
export function withoutClaudeDomains(noProxy: string | null): string {
  return withoutDomains(noProxy, CLAUDE_DOMAINS);
}

/**
 * `noProxy` minus any entry that could send a request to `domains` past the proxy, in any form HTTP
 * clients accept (`*`, `*.domain`, `.domain`, `domain`, with or without a port), for those domains,
 * their subdomains (`api.anthropic.com`) or parents (`.com`). Other entries (`localhost`, an
 * intranet domain, address ranges) are kept.
 */
export function withoutDomains(noProxy: string | null, domains: readonly string[]): string {
  const wanted = domains.map((domain) => asciiHost(domain)).filter(Boolean);
  return (noProxy ?? "")
    .split(/[,\s]+/)
    .filter((entry) => {
      if (!entry) return false;
      // Parsed as the loosest client does. undici (Pi's) drops a port, a leading `*.` or `.` and a
      // trailing dot, and from 8.12 (Pi 1.5.0+) treats `*`, alone or with a port (`*:443`), anywhere
      // in the list, as every host.
      const host = asciiHost(entry)
        .replace(/:\d*$/, "")
        .replace(/^\*?\.?/, "");
      if (!host || host === "*") return false;
      return !wanted.some((domain) => host === domain || domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`));
    })
    .join(",");
}

/** Adds this machine's addresses, without duplicating entries. */
export function withRequiredNoProxy(noProxy: string | null, required: readonly string[] = REQUIRED_NO_PROXY): string {
  const entries = (noProxy ?? "").split(/[\s,]+/).filter(Boolean);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of [...required, ...entries]) {
    const key = asciiHost(entry);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(entry);
    }
  }
  return result.join(",");
}

/** Adds this machine's addresses and Claude's updater host, as Claude Code's processes need. */
export function withClaudeNoProxy(noProxy: string | null): string {
  return withRequiredNoProxy(noProxy, CLAUDE_REQUIRED_NO_PROXY);
}

/** `value` with each `%` that starts no escape written as `%25`: the CLIs throw on a password they can't decode. */
function escapePercents(value: string): string {
  const escaped = value.replace(/%(?![0-9a-f]{2})/gi, "%25");
  try {
    decodeURIComponent(escaped);
    return escaped;
  } catch {
    return value.replaceAll("%", "%25"); // `%FF` and the like: no UTF-8, so not an escape either.
  }
}

/**
 * Validates a user-typed proxy and returns its canonical form. Only http:// and https:// are
 * accepted: all Claude Code, Pi and the plugin's requests can use. A proxy still
 * holding the masked password (see `maskProxy`) is rejected.
 */
export function normalizeProxy(input: string): string {
  const value = input.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject header injection via control characters.
  if (/[\s\u0000-\u001f\u007f]/.test(value)) throw new Error("The proxy can't contain spaces or control characters");
  if (value.includes(HIDDEN)) throw new Error(`${HIDDEN} hides the proxy's password: type it in full`);
  let url: URL;
  try {
    url = new URL(escapePercents(value));
  } catch {
    throw new Error("Enter the proxy as a URL, like http://127.0.0.1:7890");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${url.protocol.replace(/:$/, "")} proxies aren't supported; use an http:// or https:// proxy`);
  }
  if (!url.hostname) throw new Error("The proxy needs a host, like http://127.0.0.1:7890");
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw new Error("The proxy is just scheme, host and port, like http://127.0.0.1:7890");
  }
  const auth = url.username || url.password ? `${url.username}${url.password ? `:${url.password}` : ""}@` : "";
  return `${url.protocol}//${auth}${url.host}`;
}

/**
 * The proxy for display, hiding the password and a user name without one (often a token). No
 * scheme reads as http://; an unparsable proxy shows only what follows its last `@`.
 */
export function maskProxy(proxy: string): string {
  const value = proxy.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  let url: URL;
  try {
    url = new URL(scheme ? value : `http://${value}`);
  } catch {
    const at = value.lastIndexOf("@");
    return at === -1 ? HIDDEN : `${HIDDEN}${value.slice(at)}`;
  }
  if (!url.username && !url.password) {
    // `ada:12/secret@host` parses as host `ada`, port 12, with the rest of the password in the path.
    const at = value.lastIndexOf("@");
    return at === -1 ? value : `${HIDDEN}${value.slice(at)}`;
  }
  const prefix = scheme ? `${url.protocol}//` : "";
  const credentials = url.password ? `${url.username}:${HIDDEN}` : HIDDEN;
  return `${prefix}${credentials}@${url.host}`;
}
