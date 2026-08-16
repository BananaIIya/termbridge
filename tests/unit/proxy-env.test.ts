import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeWindowsProxyEnvironment, parseWindowsProxyServer } from "../../packages/terminal-core/index.js";

test("parseWindowsProxyServer expands one manual proxy for HTTP and HTTPS", () => {
  assert.deepEqual(parseWindowsProxyServer("127.0.0.1:7897"), {
    HTTP_PROXY: "http://127.0.0.1:7897",
    HTTPS_PROXY: "http://127.0.0.1:7897"
  });
});

test("parseWindowsProxyServer supports per-protocol Windows proxy values", () => {
  assert.deepEqual(parseWindowsProxyServer("http=127.0.0.1:8080;https=proxy.example:8443;socks=127.0.0.1:1080"), {
    HTTP_PROXY: "http://127.0.0.1:8080",
    HTTPS_PROXY: "http://proxy.example:8443",
    ALL_PROXY: "socks5://127.0.0.1:1080"
  });
});

test("mergeWindowsProxyEnvironment fills missing values without overriding explicit proxy env", () => {
  const merged = mergeWindowsProxyEnvironment(
    {
      HTTP_PROXY: "http://explicit.proxy:9000",
      NO_PROXY: "localhost"
    },
    true,
    "127.0.0.1:7897"
  );

  assert.equal(merged.HTTP_PROXY, "http://explicit.proxy:9000");
  assert.equal(merged.HTTPS_PROXY, "http://127.0.0.1:7897");
  assert.equal(merged.NO_PROXY, "localhost");
});

test("mergeWindowsProxyEnvironment ignores disabled Windows proxy settings", () => {
  assert.deepEqual(mergeWindowsProxyEnvironment({}, false, "127.0.0.1:7897"), {});
});
