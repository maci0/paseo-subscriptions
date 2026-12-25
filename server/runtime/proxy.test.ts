import { EventEmitter } from "node:events";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { request as secureRequest } from "node:https";
import { type AddressInfo, createConnection, createServer, type Server } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { required } from "../../shared/required.test-support";
import {
  bypassesProxy,
  maskProxy,
  noProxyFromEnv,
  normalizeProxy,
  proxyFromEnv,
  withClaudeNoProxy,
  withoutClaudeDomains,
  withoutDomains,
  withRequiredNoProxy,
} from "../storage/proxy-env";
import { openTunnel, proxiedFetch } from "./proxy";

const servers: (Server | HttpServer)[] = [];

vi.mock("node:https", async (load) => {
  const actual = await load<typeof import("node:https")>();
  return { ...actual, request: vi.fn(actual.request) };
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

function listen<T extends Server | HttpServer>(server: T, host = "127.0.0.1"): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/** A TCP server that answers every line with "echo:" + line. */
async function echoServer(): Promise<number> {
  return listen(createServer((socket) => socket.on("data", (chunk) => socket.write(`echo:${chunk}`))));
}

/** A minimal CONNECT proxy that records requests and can refuse, or route every tunnel `to` one local port. */
async function connectProxy(
  options: { refuse?: number; to?: number } = {},
): Promise<{ port: number; seen: { url?: string; auth?: string }[] }> {
  const seen: { url?: string; auth?: string }[] = [];
  const server = createHttpServer();
  server.on("connect", (req, client, head) => {
    seen.push({ url: req.url, auth: req.headers["proxy-authorization"] });
    if (options.refuse) {
      client.end(`HTTP/1.1 ${options.refuse} Nope\r\n\r\n`);
      return;
    }
    const [host, port] = (req.url ?? "").split(":");
    const upstream = createConnection(
      options.to ? { host: "127.0.0.1", port: options.to } : { host, port: Number(port) },
      () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      },
    );
    upstream.on("error", () => client.destroy());
  });
  return { port: await listen(server), seen };
}

function firstReply(socket: import("node:net").Socket): Promise<string> {
  return new Promise((resolve) => socket.once("data", (chunk) => resolve(String(chunk))));
}

describe("proxyFromEnv", () => {
  it("follows Claude Code's order and skips empty values", () => {
    expect(proxyFromEnv({ HTTPS_PROXY: "http://upper:1", https_proxy: "http://lower:2" })).toBe("http://lower:2");
    expect(proxyFromEnv({ https_proxy: "", HTTPS_PROXY: "http://upper:1", HTTP_PROXY: "http://plain:3" })).toBe(
      "http://upper:1",
    );
    expect(proxyFromEnv({ http_proxy: "http://plain-lower:4", HTTP_PROXY: "http://plain:3" })).toBe(
      "http://plain-lower:4",
    );
    expect(proxyFromEnv({})).toBeNull();
  });
});

describe("normalizeProxy", () => {
  it("accepts http(s) proxies with optional credentials, in canonical form", () => {
    expect(normalizeProxy(" http://127.0.0.1:7890/ ")).toBe("http://127.0.0.1:7890");
    expect(normalizeProxy("https://user:p%40ss@proxy.example:8443")).toBe("https://user:p%40ss@proxy.example:8443");
    expect(normalizeProxy("HTTP://Proxy.Example")).toBe("http://proxy.example");
  });

  it.each([
    ["50%off", "50%off"],
    ["p@ss%1", "p@ss%1"],
    ["a%40b%", "a@b%"],
    ["p%FF", "p%FF"],
  ])("stores the password %s so that every CLI can decode it", (typed, password) => {
    const proxy = normalizeProxy(`http://ada:${typed}@proxy.example:8080`);
    expect(decodeURIComponent(new URL(proxy).password)).toBe(password);
    expect(normalizeProxy(proxy)).toBe(proxy);
  });

  it("refuses anything Claude Code, Pi and Paseo Subscriptions can't all use", () => {
    expect(() => normalizeProxy("socks5://127.0.0.1:1080")).toThrow("socks5 proxies aren't supported");
    expect(() => normalizeProxy("127.0.0.1:7890")).toThrow();
    expect(() => normalizeProxy("http://127.0.0.1:7890/path")).toThrow("scheme, host and port");
    expect(() => normalizeProxy("not a proxy")).toThrow(/spaces or control/);
    expect(() => normalizeProxy("http://127.0.0.1:7890\nhttp://evil.example:9")).toThrow(/spaces or control/);
  });

  it("refuses a proxy whose password is still the one shown hidden", () => {
    expect(() => normalizeProxy("http://me:•••@proxy.example:8443")).toThrow("type it in full");
    expect(() => normalizeProxy("http://•••@proxy.example:8443")).toThrow("type it in full");
  });
});

describe("maskProxy", () => {
  it("hides only the password", () => {
    expect(maskProxy("http://user:secret@127.0.0.1:7890")).toBe("http://user:•••@127.0.0.1:7890");
    expect(maskProxy("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
  });

  it.each(["/", "#", "?"])("hides a password that reads as a port up to its %s", (mark) => {
    expect(maskProxy(`http://ada:12${mark}hunter2@proxy.example:8080`)).toBe("•••@proxy.example:8080");
    expect(maskProxy(`ada:12${mark}hunter2@proxy.example:8080`)).toBe("•••@proxy.example:8080");
  });
});

describe("openTunnel", () => {
  it("keeps tunnel data that arrives before the client starts reading", async () => {
    const port = await listen(
      createServer((socket) => {
        socket.once("data", () => socket.end("HTTP/1.1 200 Connection Established\r\n\r\nhello"));
      }),
    );
    const socket = await openTunnel(`http://127.0.0.1:${port}`, "example.com", 443);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      let received = "";
      for await (const chunk of socket) received += String(chunk);
      expect(received).toBe("hello");
    } finally {
      socket.destroy();
    }
  });

  it("accepts a successful CONNECT response other than 200", async () => {
    const proxy = await listen(
      createServer((socket) => socket.once("data", () => socket.end("HTTP/1.1 204 No Content\r\n\r\n"))),
    );
    const socket = await openTunnel(`http://127.0.0.1:${proxy}`, "example.com", 443);
    try {
      expect(socket.remotePort).toBe(proxy);
    } finally {
      socket.destroy();
    }
  });

  it("rejects a malformed CONNECT status with extra digits", async () => {
    const proxy = await listen(
      createServer((socket) => socket.once("data", () => socket.end("HTTP/1.1 2000 Invalid\r\n\r\n"))),
    );
    await expect(openTunnel(`http://127.0.0.1:${proxy}`, "example.com", 443)).rejects.toThrow("unreadable reply");
  });

  it("reaches a proxy on an IPv6 address and brackets an IPv6 CONNECT destination", async ({ skip }) => {
    let request = "";
    const port = await listen(
      createServer((socket) => {
        socket.once("data", (chunk) => {
          request = String(chunk);
          socket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
        });
      }),
      "::1",
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") skip("IPv6 loopback is unavailable");
      throw error;
    });
    (await openTunnel(`http://[::1]:${port}`, "::1", 443)).destroy();
    expect(request).toContain("CONNECT [::1]:443 HTTP/1.1\r\nHost: [::1]:443\r\n");
  });

  it("rejects oversized CONNECT headers even if the delimiter arrives in the same chunk", async () => {
    const port = await listen(
      createServer((socket) =>
        socket.once("data", () => {
          socket.end(`HTTP/1.1 200 Connection Established\r\nX-Fill: ${"a".repeat(16_384)}\r\n\r\n`);
        }),
      ),
    );
    await expect(openTunnel(`http://127.0.0.1:${port}`, "example.com", 443)).rejects.toThrow("oversized reply");
  });

  it("tunnels to the target through the proxy and sends proxy credentials", async () => {
    const target = await echoServer();
    const proxy = await connectProxy();
    const socket = await openTunnel(`http://user:p%40ss@127.0.0.1:${proxy.port}`, "127.0.0.1", target);
    try {
      const answer = firstReply(socket);
      socket.write("hi");
      expect(await answer).toBe("echo:hi");
    } finally {
      socket.destroy();
    }
    expect(proxy.seen).toEqual([
      { url: `127.0.0.1:${target}`, auth: `Basic ${Buffer.from("user:p@ss").toString("base64")}` },
    ]);
  });

  it.each([
    ["p%zz", "p%zz"],
    ["p%40ss%1", "p@ss%1"],
    ["p%FF%", "p%FF%"],
  ])("sends the proxy password %s, decoded where its escapes are valid", async (password, sent) => {
    const target = await echoServer();
    const proxy = await connectProxy();
    const socket = await openTunnel(`http://user:${password}@127.0.0.1:${proxy.port}`, "127.0.0.1", target);
    try {
      const answer = firstReply(socket);
      socket.write("hi");
      expect(await answer).toBe("echo:hi");
    } finally {
      socket.destroy();
    }
    expect(proxy.seen).toEqual([
      { url: `127.0.0.1:${target}`, auth: `Basic ${Buffer.from(`user:${sent}`).toString("base64")}` },
    ]);
  });

  it("fails when the proxy refuses the tunnel", async () => {
    const proxy = await connectProxy({ refuse: 407 });
    await expect(openTunnel(`http://127.0.0.1:${proxy.port}`, "example.com", 443)).rejects.toThrow("HTTP 407");
  });

  it("fails rather than going direct when the proxy is unreachable", async () => {
    const closed = await listen(createServer());
    await new Promise((resolve) => required(servers.pop()).close(resolve));
    await expect(openTunnel(`http://127.0.0.1:${closed}`, "example.com", 443)).rejects.toThrow(
      "Proxy connection failed",
    );
  });

  it("takes a proxy given without a scheme, as one may be set in the environment or settings, as http://", async () => {
    const target = await echoServer();
    const proxy = await connectProxy();
    const socket = await openTunnel(`127.0.0.1:${proxy.port}`, "127.0.0.1", target);
    try {
      const answer = firstReply(socket);
      socket.write("hi");
      expect(await answer).toBe("echo:hi");
    } finally {
      socket.destroy();
    }
    expect(proxy.seen.map((entry) => entry.url)).toEqual([`127.0.0.1:${target}`]);
    const named = await connectProxy();
    (await openTunnel(`localhost:${named.port}`, "127.0.0.1", target)).destroy();
    expect(named.seen.map((entry) => entry.url)).toEqual([`127.0.0.1:${target}`]);
  });

  it("refuses proxy schemes it can't speak", async () => {
    await expect(openTunnel("socks5://127.0.0.1:1080", "example.com", 443)).rejects.toThrow("socks5:");
    await expect(openTunnel("not a url", "example.com", 443)).rejects.toThrow("valid URL");
  });

  it("gives up when the proxy accepts the connection but never answers the CONNECT", async () => {
    const accepted: import("node:net").Socket[] = [];
    const silent = await listen(createServer((socket) => accepted.push(socket)));
    void silent;
    await expect(openTunnel(`http://127.0.0.1:${silent}`, "example.com", 443, undefined, 100)).rejects.toThrow(
      "didn't answer in time",
    );
    for (const socket of accepted) socket.destroy();
  });
});

describe("proxiedFetch", () => {
  it("represents a 205 response without a body", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const port = await listen(
      createServer((socket) => {
        sockets.add(socket);
        socket.once("data", () => socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"));
      }),
    );
    vi.mocked(secureRequest).mockImplementationOnce(((_options: unknown, respond: (reply: unknown) => void) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        end: () => {
          const reply = Object.assign(new EventEmitter(), { statusCode: 205, headers: {} });
          respond(reply);
          reply.emit("end");
        },
      });
    }) as typeof secureRequest);
    try {
      const response = await proxiedFetch(`http://127.0.0.1:${port}`, "https://example.com/");
      expect(response.status).toBe(205);
      expect(response.body).toBeNull();
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  });

  it("sends an https request through the proxy's tunnel, never straight to the host", async () => {
    // A host only the proxy reaches: it doesn't resolve, so a direct connection fails.
    let hello = "";
    const target = await listen(
      createServer((socket) =>
        socket.once("data", (chunk: Buffer) => {
          hello = chunk.toString("latin1");
          socket.destroy();
        }),
      ),
    );
    const proxy = await connectProxy({ to: target });
    await expect(
      proxiedFetch(`http://127.0.0.1:${proxy.port}`, "https://usage.zerosub.test/api", {
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow();
    expect(proxy.seen.map((entry) => entry.url)).toEqual(["usage.zerosub.test:443"]);
    // The TLS handshake went through the tunnel: the host's name is in its hello.
    expect(hello).toContain("usage.zerosub.test");
  });

  it("rejects a tunneled response larger than the cap instead of buffering it whole", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const port = await listen(
      createServer((socket) => {
        sockets.add(socket);
        socket.once("data", () => socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"));
      }),
    );
    vi.mocked(secureRequest).mockImplementationOnce(((_options: unknown, respond: (reply: unknown) => void) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        end: () => {
          const reply = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, destroy: vi.fn() });
          respond(reply);
          reply.emit("data", Buffer.alloc(1024 * 1024 + 1, "x"));
        },
      });
    }) as typeof secureRequest);
    try {
      await expect(proxiedFetch(`http://127.0.0.1:${port}`, "https://example.com/")).rejects.toThrow(
        "exceeded 1048576 bytes",
      );
    } finally {
      for (const socket of sockets) socket.destroy();
    }
  });

  it("never sends a plain-http request through the tunnel path", async () => {
    await expect(proxiedFetch("http://127.0.0.1:1", "http://example.com/")).rejects.toThrow("https://");
  });

  it("drops an oversized direct response instead of buffering it whole", async () => {
    const direct = vi.fn(
      async () =>
        new Response("x".repeat(1024 * 1024 + 1), {
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", direct);
    try {
      await expect(proxiedFetch(null, "https://usage.zerosub.test/api")).rejects.toThrow("exceeded 1048576 bytes");
      expect(direct).toHaveBeenCalledExactlyOnceWith(
        "https://usage.zerosub.test/api",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never follows a redirect on a direct request, so credential headers can't be forwarded onward", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    try {
      await proxiedFetch(null, "https://usage.zerosub.test/api", {
        headers: { "api-key": "secret" },
        method: "POST",
        body: "{}",
      });
      expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", method: "POST" });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("drops an oversized tunneled response by content-length before reading it", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const port = await listen(
      createServer((socket) => {
        sockets.add(socket);
        socket.once("data", () => socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"));
      }),
    );
    vi.mocked(secureRequest).mockImplementationOnce(((_options: unknown, respond: (reply: unknown) => void) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        end: () => {
          const reply = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: { "content-length": String(2 * 1024 * 1024) },
            destroy: vi.fn(),
          });
          respond(reply);
          reply.emit("data", Buffer.alloc(8, "x"));
        },
      });
    }) as typeof secureRequest);
    try {
      await expect(proxiedFetch(`http://127.0.0.1:${port}`, "https://example.com/")).rejects.toThrow(
        "exceeded 1048576 bytes",
      );
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
    }
  });

  it("bounds a direct request the caller gave no signal, instead of waiting on it forever", async () => {
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          controller.abort();
        }),
    );
    try {
      await expect(proxiedFetch(null, "https://example.com/")).rejects.toThrow("aborted");
      expect(deadline).toHaveBeenCalledWith(30_000);
    } finally {
      deadline.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it("bounds a tunneled request the caller gave no signal, after the tunnel opens", async () => {
    const controller = new AbortController();
    const sockets = new Set<import("node:net").Socket>();
    const proxyServer = createServer((socket) => {
      sockets.add(socket);
      socket.once("data", () => {
        // Expire the deadline only after the client starts TLS through the tunnel.
        socket.once("data", () => controller.abort());
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      });
    });
    const port = await listen(proxyServer);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
    try {
      await expect(proxiedFetch(`http://127.0.0.1:${port}`, "https://example.com/")).rejects.toMatchObject({
        code: "ABORT_ERR",
      });
      expect(deadline).toHaveBeenCalledWith(30_000);
    } finally {
      deadline.mockRestore();
      for (const socket of sockets) socket.destroy();
    }
  });

  it("keeps the caller's own signal on a direct request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    try {
      const signal = AbortSignal.timeout(5_000);
      await proxiedFetch(null, "https://example.com/", { signal });
      // Bun's fetch clones the signal it is handed, so identity won't hold; only that a
      // signal reached fetch at all is what this pins.
      expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("maskProxy, for proxies not typed in the app", () => {
  it("hides credentials without a scheme, a lone user name, and anything it can't read", () => {
    expect(maskProxy("user:secret@proxy.example:8080")).toBe("user:•••@proxy.example:8080");
    expect(maskProxy("proxy.example:8080")).toBe("proxy.example:8080");
    expect(maskProxy("http://token@proxy.example:8080")).toBe("http://•••@proxy.example:8080");
    expect(maskProxy("http://us er:sec ret@proxy.example:8080")).not.toContain("sec");
    expect(maskProxy("http://user:secret@proxy example")).toBe("•••@proxy example");
    expect(maskProxy("http://[bad-secret")).toBe("•••");
  });
});

describe("no-proxy lists", () => {
  it("are read the way Claude Code reads them", () => {
    expect(noProxyFromEnv({ no_proxy: "a", NO_PROXY: "b" })).toBe("a,b");
    expect(noProxyFromEnv({ no_proxy: "a", NO_PROXY: "a" })).toBe("a");
    expect(noProxyFromEnv({ no_proxy: "", NO_PROXY: "b" })).toBe("b");
    expect(noProxyFromEnv({ no_proxy: "a", NO_PROXY: "*" })).toBe("*");
    expect(noProxyFromEnv({})).toBeNull();
  });

  it("send a host past the proxy the way Claude Code does", () => {
    const usage = "https://api.anthropic.com/api/oauth/usage";
    expect(bypassesProxy("*", usage)).toBe(true);
    expect(bypassesProxy(".anthropic.com", usage)).toBe(true);
    expect(bypassesProxy("localhost, API.anthropic.com", usage)).toBe(true);
    expect(bypassesProxy("api.anthropic.com:443", usage)).toBe(true);
    expect(bypassesProxy("api.anthropic.com:8443", usage)).toBe(false);
    expect(bypassesProxy("anthropic.com", usage)).toBe(false);
    expect(bypassesProxy("localhost,*", usage)).toBe(false);
    expect(bypassesProxy(null, usage)).toBe(false);
    // Forms every no-proxy reader accepts (`withoutDomains` strips the same ones): `*.suffix`
    // matches subdomains like `.suffix`, `*` with the target's port matches all, and a trailing
    // dot names the same host. A `*` among other entries stays literal: only a lone `*` is all.
    expect(bypassesProxy("*.anthropic.com", usage)).toBe(true);
    expect(bypassesProxy("*:443", usage)).toBe(true);
    expect(bypassesProxy("*:8443", usage)).toBe(false);
    expect(bypassesProxy(".anthropic.com:443", usage)).toBe(true);
    expect(bypassesProxy("api.anthropic.com.", usage)).toBe(true);
    // A Unicode host spelled as typed, in NFD, or as punycode is the same entry to `URL`.
    expect(bypassesProxy("xn--mnchen-3ya.example.com", "https://m\u00fcnchen.example.com/")).toBe(true);
    expect(bypassesProxy("m\u00fcnchen.example.com:443", "https://xn--mnchen-3ya.example.com/")).toBe(true);
    expect(bypassesProxy("cafe\u0301.example.com", "https://caf\u00e9.example.com/")).toBe(true);
    expect(bypassesProxy("xn--caf-dma.example.com", "https://cafe\u0301.example.com/")).toBe(true);
  });

  it("matches a bare IPv6 no-proxy entry against a bracketed target", () => {
    expect(bypassesProxy("::1", "http://[::1]:8080/")).toBe(true);
    expect(bypassesProxy("[::1]", "http://[::1]:8080/")).toBe(true);
    expect(bypassesProxy("::1:8080", "http://[::1]:8080/")).toBe(false);
  });

  it("lose only the entries that could send Anthropic or Claude traffic past the proxy", () => {
    expect(
      withoutClaudeDomains(
        "localhost, 127.0.0.1,.anthropic.com,anthropic.com,api.anthropic.com:443,*.claude.ai,claude.com,.com,10.0.0.0/8,corp.example,notanthropic.com",
      ),
    ).toBe("localhost,127.0.0.1,10.0.0.0/8,corp.example,notanthropic.com");
    expect(withoutClaudeDomains("*")).toBe("");
    expect(withoutClaudeDomains(null)).toBe("");
    // undici from 8.12 (Pi 1.5.0 on) takes `*` with a port for every host on that port, anywhere in
    // the list; a trailing dot names the same host to every version.
    expect(withoutClaudeDomains("corp.example,*:443,*:8443")).toBe("corp.example");
    expect(withoutClaudeDomains("anthropic.com.,api.anthropic.com.:443,.claude.ai.,corp.example.")).toBe(
      "corp.example.",
    );
    // Nor any entry that is `*` after dropping a port, a leading `*.` or `.`, and a trailing dot.
    for (const entry of [".*", "*.*", ".*.", "*.*:443"])
      expect(withoutClaudeDomains(`corp.example,${entry}`), entry).toBe("corp.example");
    expect(withoutDomains("gw.example.com.,other.example", ["gw.example.com"])).toBe("other.example");
    // The wanted domain in Unicode or punycode still drops its other spelling.
    expect(withoutDomains("xn--mnchen-3ya.example.com,corp.example", ["m\u00fcnchen.example.com"])).toBe(
      "corp.example",
    );
    expect(withoutDomains("m\u00fcnchen.example.com,corp.example", ["xn--mnchen-3ya.example.com"])).toBe(
      "corp.example",
    );
  });

  it("keeps local callbacks and Claude downloads direct when a proxy is installed", () => {
    expect(withClaudeNoProxy("corp.example,localhost,::1,DOWNLOADS.CLAUDE.AI")).toBe(
      "localhost,127.0.0.1,::1,downloads.claude.ai,corp.example",
    );
    expect(withRequiredNoProxy("corp.example,localhost,::1")).toBe("localhost,127.0.0.1,::1,corp.example");
  });
});
