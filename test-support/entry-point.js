import { spawnSync } from "node:child_process";

// Shared by the entry-point tests. Each action's script runs only when it is
// the process entry point. The old guard checked NODE_ENV, so a job that set
// NODE_ENV=test got a green step that did nothing. These tests run the script
// the way the action does, with NODE_ENV=test and no inputs, and expect the
// missing-input failure instead of silence.
//
// Spawns "node" by name, not process.execPath, because the notifications
// tests run under bun and the action runs under node.

/**
 * Runs a script as a fresh node process with only PATH and NODE_ENV=test set,
 * plus any extra env given.
 * @param {string} file - absolute path to the script
 * @param {Record<string, string>} [env]
 * @param {string} [cwd] - working directory; give a temp dir to scripts that write files
 * @returns {{ status: number | null, output: string }} exit code and stdout + stderr
 */
export function runAsEntryPoint(file, env = {}, cwd = undefined) {
  const result = spawnSync("node", [file], {
    env: { PATH: process.env.PATH, NODE_ENV: "test", ...env },
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  });

  // A null status means node never ran or was killed (missing binary, timeout).
  // Checking result.error alone breaks under bun 1.1.34, CI's notifications
  // runner, which also sets it when the child exits non-zero.
  if (result.status === null) {
    throw result.error ?? new Error(`${file} exited on signal ${result.signal}`);
  }

  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}
