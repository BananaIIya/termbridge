import assert from "node:assert/strict";
import { test } from "node:test";

import { managedTerminalInScope } from "../../apps/daemon/sessions.js";

test("same project_root_key is in scope", () => {
  assert.equal(
    managedTerminalInScope({ project_root_key: "d:/proj", git_common_dir: null }, { key: "d:/proj", gitCommonDir: null }),
    true
  );
});

test("a different project is out of scope", () => {
  assert.equal(
    managedTerminalInScope({ project_root_key: "d:/proj-a", git_common_dir: null }, { key: "d:/proj-b", gitCommonDir: null }),
    false
  );
});

test("sibling worktrees that share a git common dir stay in scope", () => {
  assert.equal(
    managedTerminalInScope(
      { project_root_key: "d:/repo/main", git_common_dir: "d:/repo/.git" },
      { key: "d:/repo/wt", gitCommonDir: "d:/repo/.git" }
    ),
    true
  );
});

test("matching git dirs is not enough when either side is missing", () => {
  assert.equal(
    managedTerminalInScope({ project_root_key: "d:/a", git_common_dir: "d:/a/.git" }, { key: "d:/b", gitCommonDir: null }),
    false
  );
});
