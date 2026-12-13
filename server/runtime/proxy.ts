import { request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { HIDDEN } from "../../shared/model";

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
      // others is literal — only a lone `*` list matches everything above.
      if (entry === "*") return ported;
      if (entry.startsWith(".") || entry.startsWith("*.")) {
        const suffix = entry.replace(/^\*?\./, ".");
        return host === suffix.slice(1) || host.endsWith(suffix);
      }
      return host === entry;
    });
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
    url = new URL(value);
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
 * The proxy URLs embedded in free text (an error message, a CLI's stderr), masked at the password. Applied to
 * error text before it is logged or shown.
 */
export function maskProxyInText(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@"']+):[^/\s@"']+@/gi, `$1:${HIDDEN}@`);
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
  if (!url.username && !url.password) return value;
  const prefix = scheme ? `${url.protocol}//` : "";
  const credentials = url.password ? `${url.username}:${HIDDEN}` : HIDDEN;
  return `${prefix}${credentials}@${url.host}`;
}

/**
 * Opens a raw CONNECT tunnel to `host:port` through an HTTP(S) proxy. Other schemes are refused,
 * not skipped, so a misconfigured proxy never becomes a direct connection.
 */
/** How long opening a CONNECT tunnel may take before it is given up for lost. */
const TUNNEL_TIMEOUT_MS = 10_000;

export function openTunnel(
  proxy: string,
  host: string,
  port: number,
  signal?: AbortSignal,
  timeoutMs: number = TUNNEL_TIMEOUT_MS,
): Promise<Socket> {
  let url: URL;
  try {
    // No scheme (`127.0.0.1:7890`, as in an environment or settings file) means http://.
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(proxy.trim()) ? proxy.trim() : `http://${proxy.trim()}`);
  } catch {
    return Promise.reject(new Error("The account's proxy isn't a valid URL"));
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Promise.reject(
      new Error(`Proxy scheme ${url.protocol} isn't supported here; use an http:// or https:// proxy`),
    );
  }
  const proxyPort = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  const authority = `${host}:${port}`;
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (url.username || url.password) {
    // A malformed percent escape in a typed proxy password (`%FF`, `%zz`) made decodeURIComponent throw
    // URIError here, crashing the tunnel instead of sending the password as typed.
    const userinfo = (value: string): string => {
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    };
    const credentials = `${userinfo(url.username)}:${userinfo(url.password)}`;
    lines.push(`Proxy-Authorization: Basic ${Buffer.from(credentials, "utf8").toString("base64")}`);
  }

  return new Promise((resolve, reject) => {
    const socket: Socket =
      url.protocol === "https:"
        ? tlsConnect({ host: url.hostname, port: proxyPort, servername: url.hostname })
        : netConnect({ host: url.hostname, port: proxyPort });
    let head = Buffer.alloc(0);
    // A proxy that accepts the connection but never answers the CONNECT would otherwise hang the
    // caller forever when no signal was given; bound the handshake. Callers passing a signal get
    // their own (usually shorter) deadline instead.
    const timer = setTimeout(
      () => fail(new Error(`The proxy didn't answer in time while opening a tunnel to ${authority}`)),
      timeoutMs,
    );
    timer.unref();
    const fail = (error: Error) => {
      clearTimeout(timer);
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    const onError = (error: Error) => fail(new Error(`Proxy connection failed: ${error.message}`));
    const onClose = () => fail(new Error("The proxy closed the connection before the tunnel opened"));
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if ((end < 0 ? head.length : end + 4) > 16 * 1024) return fail(new Error("The proxy sent an oversized reply"));
      if (end < 0) return;
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString("latin1"));
      if (status?.[1] !== "200") {
        fail(new Error(`The proxy refused the tunnel (${status ? `HTTP ${status[1]}` : "unreadable reply"})`));
        return;
      }
      cleanup();
      const rest = head.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      resolve(socket);
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
    socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () =>
      socket.write(`${lines.join("\r\n")}\r\n\r\n`),
    );
  });
}

/** Largest response kept in memory; usage replies are small, anything past this is dropped. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * `fetch` with the same body cap the tunneled path applies: a provider or proxy answer past it is
 * not the small usage/profile JSON this plugin asks for, so it is dropped rather than buffered
 * whole and parsed as trusted state. A body already read by the caller (a live stream) is untouched.
 */
async function cappedFetch(target: string, init: ProxiedInit): Promise<Response> {
  // No redirect following: undici would re-send custom credential headers (`api-key`, and a POST
  // body on 307/308) to the redirected host, wherever it pointed, while the tunneled path below
  // returns the 3xx untouched. A usage/profile reply never legitimately redirects, so a 3xx here
  // is a failure the caller already handles (non-ok status), not a hop to chase with the key.
  const response = await fetch(target, { ...init, redirect: "error" });
  const type = response.headers.get("content-type") ?? "";
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Response from ${new URL(target).hostname} exceeded ${MAX_RESPONSE_BYTES} bytes`);
  }
  if (!response.body || !/\b(?:json|text\/plain)\b/i.test(type)) {
    // Nobody reads a non-JSON/text body here (every caller reads JSON): cancel it so the
    // connection is released now, not when undici's idle timeout reaps it.
    await response.body?.cancel().catch(() => undefined);
    return response;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.length;
    if (received > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`Response from ${new URL(target).hostname} exceeded ${MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(received);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

interface ProxiedInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** How long a request may take when the caller gave it no deadline of its own. */
const FETCH_TIMEOUT_MS = 30_000;

/**
 * `fetch` through `proxy` when set, as the account's CLI would reach the host. Only https://
 * targets, the only kind Paseo Subscriptions calls. Without a caller signal,
 * the request gets a deadline of its own: a peer that accepts the connection and never answers
 * would otherwise hang the caller forever (the tunnel path bounds its handshake the same way,
 * and every caller that passes a signal keeps its own, usually shorter, one). The deadline
 * covers the whole request — tunnel, TLS handshake, response — on both paths, so the
 * tunneled branch shares one signal with the handshake and the request it carries.
 */
export async function proxiedFetch(proxy: string | null, target: string, init: ProxiedInit = {}): Promise<Response> {
  const signal = init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS);
  if (!proxy) return cappedFetch(target, { ...init, signal });
  const url = new URL(target);
  if (url.protocol !== "https:") throw new Error("Only https:// requests go through the account's proxy");
  const port = Number(url.port) || 443;
  const tunnel = await openTunnel(proxy, url.hostname, port, signal);

  return new Promise<Response>((resolve, reject) => {
    const headers: Record<string, string> = { ...init.headers };
    if (init.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(init.body));
    const req = httpsRequest(
      {
        host: url.hostname,
        port,
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        headers,
        // No agent: Node uses `createConnection` only without one. `agent: false` makes a fresh
        // agent that connects straight to the host, bypassing the tunnel.
        servername: url.hostname,
        createConnection: () => tlsConnect({ socket: tunnel, servername: url.hostname }),
        signal,
      },
      (res) => {
        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
          res.destroy();
          reject(new Error(`Response from ${url.hostname} exceeded ${MAX_RESPONSE_BYTES} bytes`));
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          // Usage replies are small JSON; past this the peer is not an API we asked, so stop
          // instead of buffering an unbounded body into memory. Alignment with `run()`'s own cap.
          if (received > MAX_RESPONSE_BYTES) {
            res.destroy();
            reject(new Error(`Response from ${url.hostname} exceeded ${MAX_RESPONSE_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          try {
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (Array.isArray(value)) for (const entry of value) responseHeaders.append(name, entry);
              else if (value !== undefined) responseHeaders.set(name, value);
            }
            const status = res.statusCode ?? 502;
            const empty = status === 204 || status === 205 || status === 304;
            resolve(
              new Response(empty ? null : new Uint8Array(Buffer.concat(chunks)), { status, headers: responseHeaders }),
            );
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  }).catch((error: unknown) => {
    tunnel.destroy();
    throw error;
  });
}
