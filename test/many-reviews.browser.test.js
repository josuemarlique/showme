import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { WebSocket } from "ws";

import { serve } from "../src/server.js";

// Browsers allow only six ordinary HTTP connections to one address, shared by every tab. When
// each open review held one for its live updates, the seventh never loaded and a reply or a Send
// in the first six could stall too. Only a real browser enforces that, so this drives one.
const REVIEWS = 12;

async function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return "";
}

async function launchChrome(executable, userDataDir) {
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const stop = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  let stderr = "";
  let timer;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Chrome did not start in time\n${stderr}`)), 30_000);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`Chrome exited before it was ready (${code})\n${stderr}`)));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        if (match) resolve(match[1]);
      });
    });
    return { endpoint, stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// The few DevTools calls this needs, so the suite takes on no browser-automation dependency.
async function connectDevTools(endpoint) {
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.once("open", () => resolve(undefined));
    socket.once("error", reject);
  });
  const pending = new Map();
  let nextId = 0;
  socket.on("message", (data) => {
    const message = JSON.parse(String(data));
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      const id = (nextId += 1);
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return {
    close: () => socket.terminate(),
    async openPage(url) {
      const { targetId } = await send("Target.createTarget", { url });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      return async (expression) => {
        const { result } = await send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
        return result.value;
      };
    },
  };
}

async function eventually(check, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

test(`${REVIEWS} reviews open at once all load and all stay live`, { timeout: 120_000 }, async (t) => {
  const executable = await chromePath();
  if (!executable) {
    t.skip("Chrome or Chromium is required for the open-review regression");
    return;
  }
  const dir = await mkdtemp(path.join(tmpdir(), "showme-many-reviews-"));
  const server = await serve({ port: 0, stateFile: path.join(dir, "state.json"), version: "9.9.9-test" });
  const base = `http://127.0.0.1:${server.port}`;
  const post = (route, body) =>
    fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  let chrome;
  let devtools;
  try {
    chrome = await launchChrome(executable, path.join(dir, "chrome"));
    devtools = await connectDevTools(chrome.endpoint);
    const reviews = [];
    for (let index = 1; index <= REVIEWS; index += 1) {
      const file = path.join(dir, `review-${index}.html`);
      await writeFile(file, `<!doctype html><html><body><h1>Review ${index}</h1></body></html>`);
      const { key } = await (await post("/api/sessions", { file })).json();
      const evaluate = await devtools.openPage(`${base}/session/${key}`);
      reviews.push({ index, key, evaluate });
      assert.ok(
        await eventually(() => evaluate("window.__showmeChromeReady === true"), 10_000),
        `review ${index} never loaded with ${index - 1} already open`,
      );
    }
    for (const { index, key } of reviews) await post(`/api/${key}/agent-reply`, { text: `live reply ${index}` });
    for (const { index, evaluate } of reviews) {
      assert.ok(
        await eventually(
          () => evaluate(`document.getElementById("chatLog").textContent.includes("live reply ${index}")`),
          10_000,
        ),
        `review ${index} did not receive its live reply`,
      );
    }
  } finally {
    devtools?.close();
    await chrome?.stop();
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
