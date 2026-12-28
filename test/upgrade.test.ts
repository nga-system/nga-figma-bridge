// Replacing an older hub and deleting old plugin folders. Old hubs are real processes on a test port.
// usage: bun test
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge } from "../mcp/src/hub";
import { cleanOldVersions, isOlder, planReplacement } from "../mcp/src/upgrade";

const handlersDir = join(import.meta.dir, "../handlers");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "nga-upgrade-")));
let port = 41000 + Math.floor(Math.random() * 8000);
const procs: Bun.Subprocess[] = [];
afterEach(() => { for (const p of procs.splice(0)) p.kill(); rmSync(tmp, { recursive: true, force: true }); });

// a hub from before 0.3.2: /status without version, no /handoff
async function legacyHub(folder: string, status: object = {}, args: string[] = []) {
  const file = join(tmp, folder, "mcp/server.js");
  mkdirSync(join(file, ".."), { recursive: true });
  const body = { server: { name: "nga-figma-bridge", protectedPages: ["Original"], root: null }, jobs: [], ...status };
  writeFileSync(file, `require("node:http").createServer((q, r) => r.end(${JSON.stringify(JSON.stringify(body))})).listen(${++port}, "127.0.0.1", () => console.log("up"));`);
  const p = Bun.spawn(["node", file, ...args], { stdout: "pipe" });
  procs.push(p);
  await p.stdout.getReader().read();
  return p;
}
const start = async (version: string, protectedPages: string[] = []) => (await startBridge({ version, port, handlersDir, protectedPages })).get;

test("versions compare by number", () => {
  expect(isOlder("0.3.9", "0.3.10")).toBe(true);
  expect(isOlder("0.3.2", "0.3.2")).toBe(false);
  expect(isOlder("1.0.0", "0.9.9")).toBe(false);
});

test("a hub without a version is ended and its protected pages stay protected", async () => {
  const old = await legacyHub("nga-figma-bridge/0.2.0");
  const hub = (await start("0.3.2", ["Mine"]))();
  expect(hub.mode).toBe("owner");
  await old.exited;
  expect(((await hub.status()) as any).server).toMatchObject({ version: "0.3.2", protectedPages: ["Mine", "Original"] });
});

test("an old hub that runs a job is left alone", async () => {
  const old = await legacyHub("nga-figma-bridge/0.2.0", { jobs: [{ id: "j1" }] });
  expect((await start("0.3.2"))().mode).toBe("relay");
  expect(old.exitCode).toBe(null);
});

test("a process that is not our server is never ended", async () => {
  const old = await legacyHub("tunnel");
  expect((await start("0.3.2"))().mode).toBe("relay");
  expect(old.exitCode).toBe(null);
  const serve = { pid: 1, command: "bun /x/nga-figma-bridge/mcp/server.js serve" };
  expect(planReplacement("0.3.2", { server: {} }, serve).how).toBe("keep");
});

test("a versioned hub steps down for a newer one and relays to it; same or older versions do not replace it", async () => {
  // the older hub is a separate process: the plan compares its pid with the port's listener
  port++;
  const file = join(tmp, "nga-figma-bridge/0.3.2/mcp/server.js");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `const { startBridge } = await import(${JSON.stringify(join(import.meta.dir, "../mcp/src/hub.ts"))});
const { get } = await startBridge({ version: "0.3.2", port: ${port}, handlersDir: ${JSON.stringify(handlersDir)}, protectedPages: [] });
console.log("up"); setInterval(() => console.log(get().mode), 50);`);
  const old = Bun.spawn(["bun", file], { stdout: "pipe" });
  procs.push(old);
  const out = old.stdout.getReader();
  await out.read();
  expect((await start("0.3.2"))().mode).toBe("relay");
  expect((await start("0.3.1"))().mode).toBe("relay");
  const hub = (await start("0.4.0"))();
  expect(hub.mode).toBe("owner");
  expect(old.exitCode).toBe(null);
  let seen = "";
  while (!seen.endsWith("relay\n")) seen += new TextDecoder().decode((await out.read()).value);
  await Bun.sleep(3500); // its next check must not take the port back
  expect(((await hub.status()) as any).server.version).toBe("0.4.0");
  expect(hub.mode).toBe("owner");
}, 10_000);

test("only replaced, unused, older versions in the plugin cache are deleted", async () => {
  const home = join(tmp, "plugins/cache/nextgenai/nga-figma-bridge");
  const add = (v: string, orphaned: boolean, pid?: number) => {
    mkdirSync(join(home, v, ".in_use"), { recursive: true });
    if (orphaned) writeFileSync(join(home, v, ".orphaned_at"), "1");
    if (pid) writeFileSync(join(home, v, ".in_use", String(pid)), "{}");
  };
  const gone = Bun.spawn(["true"]); await gone.exited;
  add("0.1.0", true); add("0.1.1", true, gone.pid); add("0.1.2", true, process.pid); add("0.1.3", false); add("0.3.2", true); add("0.4.0", true);
  mkdirSync(join(home, "notes"));
  add("0.1.4", true);
  const running = Bun.spawn(["sh", "-c", "sleep 5; true", join(home, "0.1.4/mcp/server.js")]); procs.push(running);
  expect((await cleanOldVersions(join(home, "0.3.2"))).sort()).toEqual(["0.1.0", "0.1.1"]);
  for (const v of ["0.1.2", "0.1.3", "0.1.4", "0.3.2", "0.4.0", "notes"]) expect(existsSync(join(home, v))).toBe(true);
  expect(await cleanOldVersions(join(tmp, "somewhere/0.3.2"))).toEqual([]);
});
