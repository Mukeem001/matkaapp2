import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getAllowedCorsOrigins,
  isCorsOriginAllowed,
  parseCorsOrigins,
} from "./cors-config.js";

test("parses comma-separated origins and normalizes URL paths", () => {
  assert.deepEqual(
    [...parseCorsOrigins(" https://admin.example.com/path, http://localhost:5173/ ")],
    ["https://admin.example.com", "http://localhost:5173"],
  );
});

test("rejects malformed, non-HTTP, and credential-bearing origins", () => {
  assert.throws(() => parseCorsOrigins("not-a-url"), /valid HTTP or HTTPS URLs/);
  assert.throws(() => parseCorsOrigins("ftp://admin.example.com"), /valid HTTP or HTTPS URLs/);
  assert.throws(() => parseCorsOrigins("https://user:pass@example.com"), /without credentials/);
});

test("configured origins override legacy defaults and normalize to exact origins", () => {
  const origins = getAllowedCorsOrigins({
    CORS_ALLOWED_ORIGINS: "https://admin.example.com/app",
    FRONTEND_URL: "https://legacy.example.com",
  });
  assert.deepEqual([...origins], ["https://admin.example.com"]);
});

test("legacy origins remain the fallback when the new setting is unset", () => {
  const origins = getAllowedCorsOrigins({ FRONTEND_URL: "https://admin.example.com/" });
  assert.equal(origins.has("https://admin.example.com"), true);
  assert.equal(origins.has("https://kalyan-matka.online"), true);
});

test("only exact origins are allowed in production; development allows loopback hosts", () => {
  const origins = new Set(["https://admin.example.com"]);
  assert.equal(isCorsOriginAllowed("https://admin.example.com", origins, true), true);
  assert.equal(isCorsOriginAllowed("https://evil-localhost.example", origins, true), false);
  assert.equal(isCorsOriginAllowed("http://localhost:5173", origins, false), true);
  assert.equal(isCorsOriginAllowed("http://127.0.0.1:5173", origins, false), true);
});
