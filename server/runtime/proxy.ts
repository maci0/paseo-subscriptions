import { request as httpsRequest } from "node:https";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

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
  const proxyHost = url.hostname.replace(/^\[|\]$/g, "");
  const authority = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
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
        ? tlsConnect({ host: proxyHost, port: proxyPort, servername: isIP(proxyHost) ? undefined : proxyHost })
        : netConnect({ host: proxyHost, port: proxyPort });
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
    const onReadable = () => {
      const chunk = socket.read() as Buffer | null;
      if (!chunk) return;
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if ((end < 0 ? head.length : end + 4) > 16 * 1024) return fail(new Error("The proxy sent an oversized reply"));
      if (end < 0) return;
      const status = /^HTTP\/1\.[01] (\d{3})(?= |\r\n|$)/.exec(head.subarray(0, end).toString("latin1"));
      if (!status?.[1]?.startsWith("2")) {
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
      socket.off("readable", onReadable);
      socket.off("error", onError);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    // Keep buffered tunnel bytes available while ownership passes to the caller.
    socket.on("readable", onReadable);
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
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const servername = isIP(host) ? undefined : host;
  const tunnel = await openTunnel(proxy, host, port, signal);

  return new Promise<Response>((resolve, reject) => {
    const headers: Record<string, string> = { ...init.headers };
    if (init.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(init.body));
    const req = httpsRequest(
      {
        host,
        port,
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        headers,
        // No agent: Node uses `createConnection` only without one. `agent: false` makes a fresh
        // agent that connects straight to the host, bypassing the tunnel.
        servername,
        createConnection: () => tlsConnect({ socket: tunnel, host, servername }),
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
