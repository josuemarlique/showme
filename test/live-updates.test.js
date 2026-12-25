import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { WebSocket } from "ws";

process.env.SHOWME_HOST = "127.0.0.1";
process.env.SHOWME_LINK_HOST = "127.0.0.1";

import { serve } from "../src/server.js";
import { SessionStore } from "../src/session-store.js";

// Open review pages hear about replies, reloads, and endings over a WebSocket at /events/:key.
// It replaced an EventSource because browsers allow only six ordinary HTTP connections to one
// address and an EventSource holds one for as long as its page is open, so the seventh open
// review never loaded. test/many-reviews.browser.test.js proves that end to end.

async function withServer(options, run) {
  const dir = await mkdtemp(path.join(tmpdir(), "showme-live-"));
  const server = await serve({ port: 0, stateFile: path.join(dir, "state.json"), version: "9.9.9-test", ...options });
  const base = `http://127.0.0.1:${server.port}`;
  const post = (route, body) =>
    fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const openSession = async (name = "artifact") => {
    const file = path.join(dir, `${name}.html`);
    await writeFile(file, "<!doctype html><html><body></body></html>");
    const { key } = await (await post("/api/sessions", { file })).json();
    return { file, key };
  };
  try {
    await run({ server, base, post, openSession });
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function within(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function connect(server, key, { origin = `http://127.0.0.1:${server.port}`, headers = {}, route = "/events/" } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}${route}${key}`, {
    ...(origin === null ? {} : { origin }),
    headers,
  });
  const frames = [];
  const waiting = new Set();
  socket.on("message", (data) => {
    frames.push(JSON.parse(String(data)));
    for (const check of waiting) check();
  });
  const closed = new Promise((resolve) => socket.on("close", (code) => resolve(code)));
  const opened = new Promise((resolve, reject) => {
    socket.on("open", () => resolve(undefined));
    socket.on("error", reject);
  });
  opened.catch(() => {});
  return {
    socket,
    frames,
    opened,
    closed,
    async next(event) {
      const found = new Promise((resolve) => {
        const check = () => {
          const index = frames.findIndex((frame) => frame.event === event);
          if (index === -1) return;
          waiting.delete(check);
          resolve(frames.splice(index, 1)[0].data);
        };
        waiting.add(check);
        check();
      });
      return within(found, 2000, `timed out waiting for a ${event} event`);
    },
  };
}

async function handshakeStatus(server, key, options) {
  const { socket, opened } = connect(server, key, options);
  try {
    await within(opened, 2000, "the handshake was never answered");
    return 101;
  } catch (error) {
    return Number(/Unexpected server response: (\d+)/.exec(String(error))?.[1]) || String(error);
  } finally {
    socket.terminate();
  }
}

test("a review page's WebSocket opens with the session snapshot and then carries live events", async () => {
  await withServer({}, async ({ server, post, openSession }) => {
    const { key } = await openSession();
    const other = await openSession("other");
    const page = connect(server, key);
    const bystander = connect(server, other.key);
    assert.deepEqual(await page.next("chat-sync"), { chat: [] });
    assert.deepEqual(await page.next("agent-presence"), { state: "waiting" });
    await bystander.next("agent-presence");

    await post(`/api/${key}/agent-reply`, { text: "Renamed the payment step." });
    assert.deepEqual(await page.next("agent-reply"), { text: "Renamed the payment step." });

    await post("/api/end", { file: (await openSession()).file });
    assert.equal((await page.next("ended")).ended_by, "agent");
    assert.equal(
      bystander.frames.some((frame) => frame.event === "agent-reply" || frame.event === "ended"),
      false,
      "one session's events must not reach another session's page",
    );
  });
});

test("a WebSocket attached after the session ended still learns that it ended", async () => {
  await withServer({}, async ({ server, post, openSession }) => {
    const { key, file } = await openSession();
    await openSession("keeps-the-server-up");
    await post("/api/end", { file });
    assert.equal((await connect(server, key).next("ended")).ended_by, "agent");
  });
});

// A browser lets ANY website open a WebSocket to 127.0.0.1 and read what comes back: unlike an
// EventSource, there is no cross-origin read block. Express middleware never sees an upgrade
// either, so the Host and Origin rules have to be enforced on the upgrade path itself.
test("a WebSocket is refused unless it comes from this server's own page", async () => {
  await withServer({}, async ({ server, openSession }) => {
    const { key } = await openSession();
    assert.equal(await handshakeStatus(server, key), 101);
    assert.equal(await handshakeStatus(server, key, { origin: "https://evil.example" }), 403, "foreign site");
    assert.equal(await handshakeStatus(server, key, { origin: "null" }), 403, "sandboxed artifact frame");
    assert.equal(await handshakeStatus(server, key, { origin: null }), 403, "no Origin at all");
    assert.equal(
      await handshakeStatus(server, key, { origin: `http://127.0.0.1:${server.port + 1}` }),
      403,
      "another local server",
    );
    assert.equal(
      await handshakeStatus(server, key, {
        origin: `http://rebound.example:${server.port}`,
        headers: { host: `rebound.example:${server.port}` },
      }),
      403,
      "DNS rebinding: Origin and Host agree but the host is not ours",
    );
    assert.equal(await handshakeStatus(server, key, { route: "/api/" }), 404, "only live updates upgrade");
  });
});

test("a WebSocket through an allowed reverse proxy is accepted on its public origin", async () => {
  await withServer({ allowedHosts: ["review.example"] }, async ({ server, openSession }) => {
    const { key } = await openSession();
    const headers = { "x-forwarded-host": "review.example", "x-forwarded-proto": "https" };
    assert.equal(await handshakeStatus(server, key, { origin: "https://review.example", headers }), 101);
    assert.equal(await handshakeStatus(server, key, { origin: "https://evil.example", headers }), 403);
  });
});

test("an open WebSocket keeps the server alive past the idle timeout, and closing it releases it", async () => {
  await withServer({ idleTimeoutMs: 300 }, async ({ server, base, openSession }) => {
    const { key } = await openSession();
    const page = connect(server, key);
    await page.opened;
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal((await fetch(`${base}/health`)).status, 200);
    page.socket.close();
    await within(server.done, 2000, "server stayed up after its last page left");
  });
});

test("a WebSocket that drops during the initial session read is released", async () => {
  const originalFindByKey = SessionStore.prototype.findByKey;
  try {
    await withServer({ idleTimeoutMs: 100 }, async ({ server, openSession }) => {
      const { key } = await openSession();
      const { promise: released, resolve: release } = Promise.withResolvers();
      const { promise: reading, resolve: startedReading } = Promise.withResolvers();
      SessionStore.prototype.findByKey = async function (sessionKey) {
        startedReading();
        await released;
        return originalFindByKey.call(this, sessionKey);
      };
      const page = connect(server, key);
      await reading;
      page.socket.terminate();
      release();
      await within(server.done, 2000, "server retained a disconnected page");
    });
  } finally {
    SessionStore.prototype.findByKey = originalFindByKey;
  }
});

test("a version-driven shutdown tells each page why before closing its WebSocket", async () => {
  await withServer({}, async ({ server, post, openSession }) => {
    const opened = connect(server, (await openSession("opened")).key);
    const other = connect(server, (await openSession("other")).key);
    await opened.next("chat-sync");
    await other.next("chat-sync");
    await post("/shutdown", { reload_key: (await openSession("opened")).key, reason: "upgrade" });

    assert.deepEqual(await opened.next("chrome-reload"), { reason: "upgrade" });
    assert.deepEqual(await other.next("chrome-outdated"), { reason: "upgrade" });
    assert.equal(await within(opened.closed, 2000, "the page's socket was left open"), 1001);
    await within(server.done, 2000, "server did not shut down");
  });
});

// closeAllConnections() does not know about upgraded sockets, so a page that never answers the
// close frame (a frozen tab) would otherwise keep the old server process alive forever.
test("a page that never answers the close cannot hold a shutdown open", async () => {
  await withServer({}, async ({ server, post, openSession }) => {
    const { key } = await openSession();
    const socket = netConnect(server.port, "127.0.0.1");
    socket.on("error", () => {});
    const upgraded = new Promise((resolve) => socket.once("data", (data) => resolve(String(data))));
    socket.write(
      [
        `GET /events/${key} HTTP/1.1`,
        `Host: 127.0.0.1:${server.port}`,
        `Origin: http://127.0.0.1:${server.port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "\r\n",
      ].join("\r\n"),
    );
    assert.match(await within(upgraded, 2000, "no upgrade response"), /^HTTP\/1\.1 101 /);
    await post("/shutdown", { reason: "stop" });
    await within(server.done, 2000, "an unresponsive page held the server open");
    socket.destroy();
  });
});

test("dozens of open pages attach without a listener-leak warning", async () => {
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning.name);
  process.on("warning", onWarning);
  try {
    await withServer({}, async ({ server, post, openSession }) => {
      const { key } = await openSession();
      const pages = Array.from({ length: 40 }, () => connect(server, key));
      await Promise.all(pages.map((page) => page.next("chat-sync")));
      await post(`/api/${key}/agent-reply`, { text: "hello" });
      for (const page of pages) assert.deepEqual(await page.next("agent-reply"), { text: "hello" });
    });
  } finally {
    process.off("warning", onWarning);
  }
  assert.deepEqual(warnings, []);
});
