const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const zlib = require("node:zlib");
process.env.COMIC_MANAGEMENT_TOKEN = "server-test-management-token-0001";
const {
  server,
  isLoopbackAddress,
  isAllowedHost,
  publicConfigForRequest,
  requestPermissions,
  normalizeThumbnailWidth
} = require("../server");

let baseUrl = "";

function request(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}${path}`, { headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.on("error", reject);
  });
}

function send(method, path, { headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${baseUrl}${path}`);
    const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function jsonBody(response) {
  const encoding = response.headers["content-encoding"];
  const body = encoding === "br"
    ? zlib.brotliDecompressSync(response.body)
    : encoding === "gzip"
      ? zlib.gunzipSync(response.body)
      : response.body;
  return JSON.parse(body.toString("utf8"));
}

test.before(async () => {
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test("library response is compact, compressed, and cacheable", async () => {
  const response = await request("/api/library", { "accept-encoding": "br, gzip" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-encoding"], "br");
  assert.ok(response.headers.etag);
  assert.ok(response.headers["last-modified"]);

  const data = jsonBody(response);
  assert.ok(Array.isArray(data.comics));
  if (data.comics.length) {
    assert.equal(Object.hasOwn(data.comics[0], "pages"), false);
    assert.equal(typeof data.comics[0].seriesKey, "string");
    assert.equal(typeof data.comics[0].searchText, "string");
  }

  const cached = await request("/api/library", { "if-none-match": response.headers.etag });
  assert.equal(cached.statusCode, 304);

  const cachedByTime = await request("/api/library", { "if-modified-since": response.headers["last-modified"] });
  assert.equal(cachedByTime.statusCode, 304);
});

test("security helpers distinguish loopback clients and sanitize remote configuration", () => {
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("192.168.31.20"), false);
  const config = {
    libraryRoot: "L:\\Comic",
    libraryRoots: ["L:\\Comic"],
    rootModes: { "L:\\Comic": "library" },
    categoryCovers: { NTR: "comic-id" },
    accessMode: "lan"
  };
  const result = publicConfigForRequest({ headers: { host: "192.168.31.159:9000" }, socket: { remoteAddress: "192.168.31.20" } }, config);
  assert.deepEqual(result.libraryRoots, []);
  assert.equal(result.libraryRoot, "");
  assert.deepEqual(result.rootModes, {});
  assert.deepEqual(result.categoryCovers, config.categoryCovers);
  assert.equal(result.permissions.canManage, false);
});

test("configured public hosts are allowed but always read-only", () => {
  const config = {
    libraryRoot: "L:\\Comic",
    libraryRoots: ["L:\\Comic"],
    rootModes: {},
    categoryCovers: {},
    accessMode: "lan",
    publicAccess: { enabled: true, allowedHosts: ["comic.example.com", "134.175.69.232"] }
  };
  const tunneled = {
    headers: { host: "comic.example.com" },
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" }
  };
  assert.equal(isAllowedHost(tunneled, config), true);
  assert.deepEqual(requestPermissions(tunneled, config), { canManage: false, readOnly: true, access: "public" });
});

test("thumbnail widths are restricted to cache-safe presets", () => {
  assert.equal(normalizeThumbnailWidth("359.75"), 360);
  assert.equal(normalizeThumbnailWidth("612"), 720);
  assert.equal(normalizeThumbnailWidth("999999"), 720);
});

test("invalid hosts and cross-origin writes are rejected", async () => {
  const invalidHost = await request("/api/sync-progress", { host: "example.invalid" });
  assert.equal(invalidHost.statusCode, 421);
  const missingHeader = await send("POST", "/api/sync");
  assert.equal(missingHeader.statusCode, 403);
  const crossOrigin = await send("POST", "/api/sync", { headers: { origin: "https://example.invalid", "x-comic-management-token": process.env.COMIC_MANAGEMENT_TOKEN } });
  assert.equal(crossOrigin.statusCode, 403);
});

test("management writes require the independent token", async () => {
  const invalidRoots = JSON.stringify({ libraryRoots: Array.from({ length: 65 }, (_, index) => `Z:\\missing-${index}`) });
  const missing = await send("POST", "/api/config", {
    headers: { "content-type": "application/json" },
    body: invalidRoots
  });
  assert.equal(missing.statusCode, 403);
  const allowed = await send("POST", "/api/config", {
    headers: {
      "content-type": "application/json",
      "x-comic-management-token": process.env.COMIC_MANAGEMENT_TOKEN
    },
    body: invalidRoots
  });
  assert.equal(allowed.statusCode, 400);
});

test("oversized JSON bodies are rejected before mutation", async () => {
  const body = JSON.stringify({ categoryCovers: { test: "x".repeat(70 * 1024) } });
  const response = await send("PUT", "/api/category-covers", {
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-comic-management-token": process.env.COMIC_MANAGEMENT_TOKEN },
    body
  });
  assert.equal(response.statusCode, 413);
});
