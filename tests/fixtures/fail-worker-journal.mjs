import fs from "node:fs";

// Child-process fault injection only: index/checkpoint/exit writes still work.
// This lets the integration test distinguish the shell's exit from log loss.
if (process.env.TERMBRIDGE_WORKER_ID) {
  const open = fs.promises.open;
  fs.promises.open = async (...args) => {
    if (String(args[0]).endsWith(".tblog")) throw Object.assign(new Error("test storage full"), { code: "ENOSPC" });
    return open(...args);
  };
}
