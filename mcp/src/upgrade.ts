// What a newer version does about older ones: which hub to replace, and which old plugin folders to delete.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const SEMVER = /^\d+\.\d+\.\d+$/;
// .../nga-figma-bridge/mcp/server.js or .../nga-figma-bridge/<version>/mcp/server.js, with its arguments
const OUR_SERVER = /nga-figma-bridge\/(?:\d+\.\d+\.\d+\/)?mcp\/server\.js(?:\s+(.*))?$/;

export function isOlder(a: string, b: string): boolean {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  return false;
}

export type HubState = { server: { version?: string; pid?: number; protectedPages?: string[]; root?: string | null }; jobs?: unknown[] };
export type Listener = { pid: number; command: string };
export type Replacement = { how: "keep" | "handoff" | "terminate"; why: string };

// Hubs before 0.3.2 report no version and cannot step down, so their process has to end.
export function planReplacement(mine: string, hub: HubState, listener: Listener | null): Replacement {
  const { version, pid } = hub.server;
  if (version && !isOlder(version, mine)) return { how: "keep", why: "not older" };
  if (hub.jobs?.length) return { how: "keep", why: "it is running a job" };
  // the port can also be an ssh tunnel to a hub on another machine: that one is not ours to replace
  const ours = listener && OUR_SERVER.exec(listener.command);
  if (!listener || !ours) return { how: "keep", why: "its process is not a local NGA hub" };
  if (version) return pid === listener.pid ? { how: "handoff", why: version } : { how: "keep", why: "its process is not a local NGA hub" };
  if (ours[1]?.trim() === "serve") return { how: "keep", why: "it was started by hand with serve; restart it" };
  return { how: "terminate", why: "before 0.3.2" };
}

export async function listenerOn(port: number): Promise<Listener | null> {
  try {
    const pid = Number((await execFileP("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"])).stdout.trim().split("\n")[0]);
    if (!pid) return null;
    return { pid, command: (await execFileP("ps", ["-ww", "-o", "command=", "-p", String(pid)])).stdout.trim() };
  } catch { return null; } // no lsof/ps (Windows): nothing is replaced
}

const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

// Deletes older versions next to this one in Claude Code's plugin cache. A folder goes only when Claude Code
// marked it as replaced (.orphaned_at), no live session holds it (.in_use/<pid>) and no process runs from it.
export async function cleanOldVersions(root: string, log: (m: string) => void = () => {}): Promise<string[]> {
  const mine = basename(root), home = dirname(root);
  if (!SEMVER.test(mine) || !home.includes(`${sep}plugins${sep}cache${sep}`)) return []; // a checkout or a manual copy
  const old = readdirSync(home, { withFileTypes: true }).filter((d) => d.isDirectory() && SEMVER.test(d.name) && isOlder(d.name, mine)).map((d) => d.name);
  if (!old.length) return [];
  const commands = (await execFileP("ps", ["-axww", "-o", "command="], { maxBuffer: 64 * 1024 * 1024 })).stdout;
  const removed: string[] = [];
  for (const name of old) {
    const dir = join(home, name), marks = join(dir, ".in_use");
    if (!existsSync(join(dir, ".orphaned_at")) || commands.includes(dir + sep)) continue;
    if (existsSync(marks) && readdirSync(marks).some((p) => !/^\d+$/.test(p) || isAlive(Number(p)))) continue;
    try { rmSync(dir, { recursive: true, force: true }); removed.push(name); } catch (e) { log(`could not delete old version ${name}: ${String(e)}`); }
  }
  if (removed.length) log(`deleted old versions: ${removed.join(", ")}`);
  return removed;
}
