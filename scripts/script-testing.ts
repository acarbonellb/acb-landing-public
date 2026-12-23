// For the tests of the check scripts: stub servers on a local port, and a run
// of a script with its exit code and everything it printed.
import { execFile } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";

const servers: Server[] = [];

/** Starts a server on a free local port and gives its URL. */
export async function listen(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Closes every server started, for `afterEach`. */
export async function closeServers(): Promise<void> {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
}

/** Runs a script with no wait between tries: its exit code and all it printed. */
export async function runScript(script: string, args: string[], env: Record<string, string> = {}) {
  const { code, stdout, stderr } = await promisify(execFile)("bash", [script, ...args], {
    env: { ...process.env, CHECK_RETRY_DELAY: "0", ...env },
  }).then(
    (done) => ({ code: 0, ...done }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );
  return { code, output: stdout + stderr };
}
