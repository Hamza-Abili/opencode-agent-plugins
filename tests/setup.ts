/**
 * Test preload: isolate every test run from the developer's real data.
 *
 * The v2 adapter keeps plugin data (and data-directory owner records) under
 * `$XDG_DATA_HOME/opencode-agent-plugins`. Point it at a private temp
 * directory so tests can never create, claim or read real plugin data.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (process.env.AGENT_PLUGINS_TEST_KEEP_XDG !== "1") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocap-test-xdg-"));
  process.env.XDG_DATA_HOME = path.join(root, "data");
  process.on("exit", () => fs.rmSync(root, { recursive: true, force: true }));
}
