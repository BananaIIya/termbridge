import { DaemonClient } from "../../packages/ipc-client/index.js";
import { listWorkerMetas } from "../../packages/worker-meta/index.js";
import { processExists } from "../../packages/process-control/index.js";
import { readPidFile } from "../../packages/fs-safe/index.js";

/** Recover detached workers before removing their only management entry point. */
export async function stopForUninstall(options: { force?: boolean } = {}): Promise<void> {
  const client = new DaemonClient();
  const workers = listWorkerMetas();
  try {
    // ensureDaemon re-adopts workers left by a normal daemon stop.
    await client.ensureDaemon({ explicitStart: true });
    const daemon = readPidFile();
    const result = await client.request("daemon.shutdown", { kill_workers: true }, 8000);
    if (!result.ok) throw new Error(result.message || "Daemon refused shutdown");
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const remaining = workers.concat(listWorkerMetas()).some((meta) => processExists(meta.pid) || (meta.ptyPid != null && processExists(meta.ptyPid)));
      if (!remaining && (!daemon || !processExists(daemon.pid))) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Worker/daemon termination could not be confirmed; uninstall and purge were not performed.");
  } catch (error) {
    if (!options.force) throw error;
  } finally { client.close(); }
}
