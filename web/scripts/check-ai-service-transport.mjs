import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { describe, it } from "node:test";

import { decodeHealthResponse, requestAiServiceJson } from "../src/ai-service/transport.ts";

const REQUEST_ID = "node-transport-fixture";
const API_KEY = "synthetic-key-do-not-disclose";
const BODY_CANARY = "synthetic-request-body-do-not-disclose";
const UPSTREAM_CANARY = "synthetic-upstream-detail-do-not-disclose";
const HEALTH_BODY = JSON.stringify({ status: "ok" });
const MAX_BYTES = 512;

function headers(extra = {}) {
  return { "Content-Type": "application/json", "X-Request-ID": REQUEST_ID, ...extra };
}

function json(response, value, status = 200, extra = {}) {
  response.writeHead(status, headers(extra));
  response.end(JSON.stringify(value));
}

async function eventually(predicate, message) {
  const until = performance.now() + 2000;
  while (!predicate() && performance.now() < until) await delay(10);
  assert.ok(predicate(), message);
}

// Every network endpoint in this check is an ephemeral IPv4 loopback fixture.
// No environment file, provider, application server or database is used.
async function withFixture(handler, work) {
  const sockets = new Set();
  const timers = new Set();
  let requests = 0;
  let closedResponses = 0;
  const state = {
    get requests() { return requests; },
    get closedResponses() { return closedResponses; },
    get activeTimers() { return timers.size; },
    get activeSockets() { return sockets.size; },
    repeat(response, callback, interval = 20) {
      const timer = setInterval(callback, interval);
      timers.add(timer);
      response.once("close", () => { clearInterval(timer); timers.delete(timer); });
    },
    later(response, callback, interval = 20) {
      const timer = setTimeout(() => { timers.delete(timer); callback(); }, interval);
      timers.add(timer);
      response.once("close", () => { clearTimeout(timer); timers.delete(timer); });
    },
  };
  const server = createServer((request, response) => {
    requests++;
    response.once("close", () => { closedResponses++; });
    Promise.resolve().then(() => handler(request, response, state)).catch(() => {
      response.destroy();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => { sockets.delete(socket); });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object", "Fixture did not bind loopback");
  const origin = new URL(`http://127.0.0.1:${address.port}`);
  const request = (overrides = {}) => requestAiServiceJson({
    url: new URL("/internal/health", origin),
    apiKey: API_KEY,
    requestId: REQUEST_ID,
    timeoutMs: 2000,
    maxResponseBytes: MAX_BYTES,
    decode: decodeHealthResponse,
    ...overrides,
  });
  try {
    return await work({ ...state, request, origin, state });
  } finally {
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
    timers.clear();
    const closed = new Promise((resolve, reject) => {
      server.close((error) => { if (error) reject(error); else resolve(); });
    });
    server.closeAllConnections();
    await closed;
    await eventually(() => sockets.size === 0, "Fixture retained an HTTP socket");
  }
}

async function failure(operation, code, properties = {}) {
  let captured;
  await assert.rejects(operation, (error) => {
    captured = error;
    return error instanceof Error && error.code === code;
  }, `Expected safe transport failure ${code}`);
  for (const [key, value] of Object.entries(properties)) assert.equal(captured[key], value);
  const rendered = inspect(captured, { depth: 8, getters: false });
  for (const canary of [API_KEY, BODY_CANARY, UPSTREAM_CANARY]) {
    assert.ok(!rendered.includes(canary), "Transport error disclosed synthetic private data");
  }
  return captured;
}

async function stopped(state) {
  await eventually(() => state.closedResponses === 1 && state.activeTimers === 0,
    "Rejected response kept a producer or response open");
  assert.equal(state.requests, 1, "Transport repeated an HTTP dispatch");
}

describe("AI service transport in ordinary Node over loopback HTTP", { concurrency: false, timeout: 15000 }, () => {
  it("loads native TypeScript without react-server and sends health credentials/correlation exactly once", async () => {
    let captured;
    await withFixture((request, response) => {
      captured = { method: request.method, url: request.url, headers: request.headers };
      json(response, { status: "ok" });
    }, async ({ request, state }) => {
      assert.deepEqual(await request(), { status: "ok" });
      assert.equal(state.requests, 1);
      assert.equal(captured.method, "GET");
      assert.equal(captured.url, "/internal/health");
      assert.equal(captured.headers["x-internal-api-key"], API_KEY);
      assert.equal(captured.headers["x-request-id"], REQUEST_ID);
      assert.equal(captured.headers["cache-control"], "no-store");
      assert.equal(captured.headers["accept-encoding"], "identity");
    });
  });

  it("supports a synthetic POST and caller decoder without rewriting the body", async () => {
    let received = "";
    await withFixture(async (request, response) => {
      for await (const chunk of request) received += chunk.toString("utf8");
      assert.equal(request.method, "POST");
      assert.match(request.headers["content-type"] ?? "", /^application\/json(?:;|$)/i);
      json(response, { count: 7 });
    }, async ({ request, state }) => {
      const body = JSON.stringify({ text: BODY_CANARY });
      const result = await request({ method: "POST", body, decode: (value) => ({ total: value.count }) });
      assert.deepEqual(result, { total: 7 });
      assert.equal(received, body);
      assert.equal(state.requests, 1);
    });
  });

  it("uses a strict health decoder", () => {
    assert.deepEqual(decodeHealthResponse({ status: "ok" }), { status: "ok" });
    for (const value of [null, [], {}, "ok", { status: "bad" }, { status: "ok", extra: true }]) {
      assert.throws(() => decodeHealthResponse(value));
    }
  });

  it("rejects invalid bounded options before dispatch", async () => {
    await withFixture((_request, response) => json(response, { status: "ok" }), async ({ request, state }) => {
      for (const field of ["timeoutMs", "maxResponseBytes"]) {
        for (const value of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]) {
          await assert.rejects(() => request({ [field]: value }));
        }
      }
      assert.equal(state.requests, 0);
    });
  });

  for (const [name, handler, code] of [
    ["unsupported success media type", (_request, response) => json(response, { status: "ok" }, 200,
      { "Content-Type": "text/plain" }), "UNSUPPORTED_CONTENT_TYPE"],
    ["unsupported error media type", (_request, response) => json(response, { error: UPSTREAM_CANARY }, 500,
      { "Content-Type": "text/html" }), "UNSUPPORTED_CONTENT_TYPE"],
    ["malformed JSON", (_request, response) => { response.writeHead(200, headers()); response.end(`{${UPSTREAM_CANARY}`); }, "INVALID_JSON"],
    ["invalid health schema", (_request, response) => json(response, { status: UPSTREAM_CANARY }), "INVALID_SCHEMA"],
    ["missing response correlation", (_request, response) => { response.writeHead(200, { "Content-Type": "application/json" }); response.end(HEALTH_BODY); }, "CORRELATION_MISMATCH"],
    ["mismatched response correlation", (_request, response) => json(response, { status: "ok" }, 200,
      { "X-Request-ID": "other-fixture" }), "CORRELATION_MISMATCH"],
    ["unexpected successful status", (_request, response) => json(response, { status: "ok" }, 201), "UNEXPECTED_RESPONSE"],
  ]) {
    it(`rejects ${name} without leaking data or retrying`, async () => {
      await withFixture(handler, async ({ request, state }) => {
        await failure(() => request(), code);
        assert.equal(state.requests, 1);
      });
    });
  }

  for (const [status, code] of [[401, "INTERNAL_API_KEY_MISSING"], [403, "INTERNAL_API_KEY_INVALID"],
    [422, "VALIDATION_ERROR"], [500, "INTERNAL_SERVER_ERROR"]]) {
    it(`preserves only safe metadata for a correlated ${status} application error`, async () => {
      await withFixture((_request, response) => json(response, {
        error: { code, message: UPSTREAM_CANARY, requestId: REQUEST_ID },
      }, status), async ({ request, state }) => {
        await failure(() => request(), "UPSTREAM_APPLICATION_ERROR", { upstreamStatus: status, upstreamCode: code });
        assert.equal(state.requests, 1);
      });
    });
  }

  it("rejects error-body correlation mismatch independently of the HTTP header", async () => {
    await withFixture((_request, response) => json(response, {
      error: { code: "VALIDATION_ERROR", message: UPSTREAM_CANARY, requestId: "another-operation" },
    }, 422), async ({ request, state }) => {
      await failure(() => request(), "CORRELATION_MISMATCH");
      assert.equal(state.requests, 1);
    });
  });

  for (const status of [307, 308]) {
    it(`does not follow a ${status} POST redirect or forward its credentials/body`, async () => {
      let targets = 0;
      await withFixture((request, response) => {
        if (request.url === "/target") { targets++; json(response, { status: "ok" }); return; }
        response.writeHead(status, headers({ Location: "/target" }));
        response.end(HEALTH_BODY);
      }, async ({ request, state }) => {
        await failure(() => request({ method: "POST", body: JSON.stringify({ private: BODY_CANARY }) }), "UNEXPECTED_RESPONSE");
        assert.equal(state.requests, 1);
        assert.equal(targets, 0);
      });
    });
  }

  it("dispatches a synthetic POST only once on HTTP 421", async () => {
    await withFixture((_request, response) => json(response, { error: {
      code: "HTTP_421", message: UPSTREAM_CANARY, requestId: REQUEST_ID,
    } }, 421), async ({ request, state }) => {
      await failure(() => request({ method: "POST", body: JSON.stringify({ private: BODY_CANARY }) }),
        "UPSTREAM_APPLICATION_ERROR", { upstreamStatus: 421, upstreamCode: "HTTP_421" });
      assert.equal(state.requests, 1, "HTTP 421 caused a hidden replay");
    });
  });

  for (const status of [200, 500]) {
    it(`bounds a chunked ${status} body and cancels its continuing producer`, async () => {
      await withFixture((_request, response, state) => {
        response.writeHead(status, headers());
        response.write(status === 200 ? '{"status":"' : '{"error":{"code":"INTERNAL_SERVER_ERROR","message":"');
        state.repeat(response, () => response.write("x".repeat(128)));
      }, async ({ request, state }) => {
        await failure(() => request({ maxResponseBytes: 256 }), "RESPONSE_TOO_LARGE");
        await stopped(state);
      });
    });
  }

  it("accepts an exact bounded response byte count", async () => {
    await withFixture((_request, response) => {
      response.writeHead(200, headers()); response.end(HEALTH_BODY);
    }, async ({ request }) => {
      assert.deepEqual(await request({ maxResponseBytes: Buffer.byteLength(HEALTH_BODY) }), { status: "ok" });
    });
  });

  it("rejects one byte over the limit even when Content-Length declares the real size", async () => {
    await withFixture((_request, response) => {
      response.writeHead(200, headers({ "Content-Length": Buffer.byteLength(HEALTH_BODY) })); response.end(HEALTH_BODY);
    }, async ({ request, state }) => {
      await failure(() => request({ maxResponseBytes: Buffer.byteLength(HEALTH_BODY) - 1 }), "RESPONSE_TOO_LARGE");
      assert.equal(state.requests, 1);
    });
  });

  for (const [encoding, compress] of [["gzip", gzipSync], ["deflate", deflateSync], ["br", brotliCompressSync]]) {
    it(`decodes a bounded ${encoding} health response with encoded Content-Length`, async () => {
      const encoded = compress(Buffer.from(HEALTH_BODY));
      await withFixture((_request, response) => {
        response.writeHead(200, headers({ "Content-Encoding": encoding, "Content-Length": encoded.length }));
        response.end(encoded);
      }, async ({ request }) => assert.deepEqual(await request(), { status: "ok" }));
    });

    it(`also limits incoming ${encoding} bytes when the decoded health body fits`, async () => {
      const encoded = compress(Buffer.from(HEALTH_BODY));
      const limit = Buffer.byteLength(HEALTH_BODY);
      assert.ok(encoded.length > limit, "Fixture must have a larger encoded body");
      await withFixture((_request, response) => {
        response.writeHead(200, headers({ "Content-Encoding": encoding, "Transfer-Encoding": "chunked" }));
        response.end(encoded);
      }, async ({ request, state }) => {
        await failure(() => request({ maxResponseBytes: limit }), "RESPONSE_TOO_LARGE");
        assert.equal(state.requests, 1);
      });
    });

    for (const status of [200, 500]) {
      it(`limits decoded ${encoding} bytes for a ${status} body whose encoded length is small`, async () => {
        const value = status === 200 ? { status: "ok", padding: "x".repeat(8192) }
          : { error: { code: "INTERNAL_SERVER_ERROR", message: "x".repeat(8192), requestId: REQUEST_ID } };
        const encoded = compress(Buffer.from(JSON.stringify(value)));
        assert.ok(encoded.length < MAX_BYTES, "Fixture must have a small encoded body");
        await withFixture((_request, response) => {
          response.writeHead(status, headers({ "Content-Encoding": encoding, "Content-Length": encoded.length }));
          response.end(encoded);
        }, async ({ request, state }) => {
          await failure(() => request(), "RESPONSE_TOO_LARGE");
          assert.equal(state.requests, 1);
        });
      });
    }
  }

  it("does not trust an oversized Content-Length when the framed body breaks early", async () => {
    await withFixture((_request, response, state) => {
      response.writeHead(200, headers({ "Content-Length": 100000 }));
      response.write(HEALTH_BODY);
      state.later(response, () => response.socket?.destroy());
    }, async ({ request, state }) => {
      await failure(() => request(), "NETWORK_ERROR");
      await stopped(state);
    });
  });

  for (const [name, handler] of [
    ["headers", () => {}],
    ["body completion", (_request, response) => { response.writeHead(200, headers()); response.write('{"status":"'); }],
    ["a progressing body", (_request, response, state) => {
      response.writeHead(200, headers()); response.write('{"status":"');
      state.repeat(response, () => response.write("x"), 25);
    }],
  ]) {
    it(`keeps one overall deadline while waiting for ${name} and releases resources`, async () => {
      await withFixture(handler, async ({ request, state }) => {
        await failure(() => request({ timeoutMs: 200 }), "TIMEOUT");
        await stopped(state);
      });
    });
  }

  it("reports a broken response stream safely without a retry", async () => {
    await withFixture((_request, response, state) => {
      response.writeHead(200, headers()); response.write('{"status":"');
      state.later(response, () => response.socket?.destroy());
    }, async ({ request, state }) => {
      await failure(() => request(), "NETWORK_ERROR");
      await stopped(state);
    });
  });

  it("reports an immediate peer disconnect safely without a retry", async () => {
    await withFixture((request) => request.socket.destroy(), async ({ request, state }) => {
      await failure(() => request(), "NETWORK_ERROR");
      await stopped(state);
    });
  });

  it("rejects synchronous decoder errors without exposing their message", async () => {
    await withFixture((_request, response) => json(response, { status: "ok" }), async ({ request }) => {
      await failure(() => request({ decode() { throw new Error(UPSTREAM_CANARY); } }), "INVALID_SCHEMA");
    });
  });

  for (const earlyFailure of [false, true]) {
    it(`clears its own deadline timer after ${earlyFailure ? "an early rejection" : "success"}`, async (context) => {
      await withFixture((_request, response) => json(response, { status: "ok" }, 200,
        earlyFailure ? { "Content-Type": "text/plain" } : {}), async ({ request }) => {
        const timeoutMs = 123456;
        const nativeClearTimeout = globalThis.clearTimeout;
        const scheduled = context.mock.method(globalThis, "setTimeout");
        const cleared = context.mock.method(globalThis, "clearTimeout");
        try {
          if (earlyFailure) await failure(() => request({ timeoutMs }), "UNSUPPORTED_CONTENT_TYPE");
          else assert.deepEqual(await request({ timeoutMs }), { status: "ok" });
          const deadlineCalls = scheduled.mock.calls.filter((call) => call.arguments[1] === timeoutMs);
          assert.equal(deadlineCalls.length, 1, "Transport must create exactly one overall deadline");
          assert.ok(cleared.mock.calls.some((call) => call.arguments[0] === deadlineCalls[0].result),
            "Transport retained its deadline timer after returning");
        } finally {
          // A failing assertion must not leave the intentionally long fixture deadline alive.
          for (const call of scheduled.mock.calls) {
            if (call.arguments[1] === timeoutMs) nativeClearTimeout(call.result);
          }
          context.mock.restoreAll();
        }
      });
    });
  }

  it("rechecks the absolute deadline after synchronous decoding blocks timer delivery", async () => {
    let decoded = false;
    await withFixture((_request, response) => json(response, { status: "ok" }), async ({ request, state }) => {
      await failure(() => request({ timeoutMs: 350, decode(value) {
        decoded = true;
        const until = performance.now() + 500;
        while (performance.now() < until) { /* Model a blocking synchronous decoder. */ }
        return decodeHealthResponse(value);
      } }), "TIMEOUT");
      assert.ok(decoded, "Fixture never reached synchronous decoding");
      assert.equal(state.requests, 1);
    });
  });
});
