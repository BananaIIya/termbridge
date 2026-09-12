import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { sanitizeManagedEnv } from "../../packages/terminal-core/index.js";

test("sanitizeManagedEnv drops a host ZDOTDIR", () => {
  const env = sanitizeManagedEnv({
    HOME: "/Users/me",
    ZDOTDIR: "/Users/me/.cursor-zsh",
    PATH: "/usr/bin"
  });
  assert.equal(env.ZDOTDIR, undefined);
  assert.equal(env.PATH, "/usr/bin");
});

test("sanitizeManagedEnv keeps TERMBRIDGE_ZDOTDIR as ZDOTDIR", () => {
  const isolated = "/tmp/tb-zsh-test-abc";
  const env = sanitizeManagedEnv({
    HOME: "/Users/me",
    ZDOTDIR: "/Users/me/.cursor-zsh",
    TERMBRIDGE_ZDOTDIR: isolated,
    PATH: "/usr/bin"
  });
  assert.equal(env.ZDOTDIR, isolated);
  assert.equal(env.TERMBRIDGE_ZDOTDIR, isolated);
});

test("sanitizeManagedEnv keeps a ZDOTDIR that lives under TERMBRIDGE_HOME", () => {
  const home = "/tmp/tb-posix-abc";
  const nested = path.join(home, "dot-zsh");
  const env = sanitizeManagedEnv({
    TERMBRIDGE_HOME: home,
    ZDOTDIR: nested,
    PATH: "/usr/bin"
  });
  assert.equal(env.ZDOTDIR, nested);
});

test("TERMBRIDGE_ZDOTDIR wins over a ZDOTDIR under TERMBRIDGE_HOME", () => {
  const home = "/tmp/tb-posix-abc";
  const env = sanitizeManagedEnv({
    TERMBRIDGE_HOME: home,
    ZDOTDIR: path.join(home, "dot-zsh"),
    TERMBRIDGE_ZDOTDIR: "/tmp/explicit-zdot"
  });
  assert.equal(env.ZDOTDIR, "/tmp/explicit-zdot");
});
