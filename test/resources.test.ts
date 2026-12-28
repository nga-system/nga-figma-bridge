// What the server holds on to: its process, open files, and its own life when a request goes wrong.
// Runs the real server under node. usage: bun test
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER = join(import.meta.dir, "../mcp/server.js"); // the bundle: run `bun build.ts` first
let port = 31000 + Math.floor(Math.random() * 8000);
let dir: string, procs: Bun.Subprocess<"pipe", "ignore", "ignore">[];
const status = async () => { try { return ((await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as any).server; } catch { return null; } };
const until = async (ok: () => unknown, ms = 4000) => { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await ok()) return true; return false; };
function run(env: Record<string, string> = {}) {
  const p = Bun.spawn(["node", SERVER], { env: { ...process.env, NGA_PORT: String(port), NGA_CONFIG_DIR: join(dir, "config"), ...env }, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  procs.push(p);
  return p;
}
const mount = async () => ((await (await fetch(`http://127.0.0.1:${port}/mount`, { method: "POST", body: JSON.stringify({ dir }) })).json()) as any).data.prefix;
beforeEach(() => { port++; procs = []; dir = mkdtempSync(join(tmpdir(), "nga-res-")); });
afterEach(() => { for (const p of procs) p.kill(); rmSync(dir, { recursive: true, force: true }); });

test("the server exits when its session closes stdin, and a relay takes the port", async () => {
  const owner = run();
  expect(await until(status)).toBe(true);
  const relay = run();
  await Bun.sleep(700);
  owner.stdin.end();
  expect(await until(async () => (await status())?.pid === relay.pid)).toBe(true);
  expect(owner.exitCode).toBe(0);
  relay.stdin.end();
  expect(await until(() => relay.exitCode === 0)).toBe(true);
});

test("an interrupted download closes its file, and an unreadable file does not end the hub", async () => {
  const hub = run();
  expect(await until(status)).toBe(true);
  writeFileSync(join(dir, "big.png"), Buffer.alloc(30e6));
  writeFileSync(join(dir, "locked.png"), "x");
  chmodSync(join(dir, "locked.png"), 0);
  const base = `http://127.0.0.1:${port}/files/${await mount()}`;
  for (let i = 0; i < 3; i++) {
    const stop = new AbortController();
    await (await fetch(`${base}big.png`, { signal: stop.signal })).body!.getReader().read();
    stop.abort();
  }
  const open = async () => (await new Response(Bun.spawn(["lsof", "-p", String(hub.pid)], { stderr: "ignore" }).stdout).text()).includes("big.png");
  expect(await until(async () => !(await open()))).toBe(true);
  expect((await fetch(`${base}locked.png`)).status).toBe(500);
  expect((await (await fetch(`${base}big.png`)).arrayBuffer()).byteLength).toBe(30e6);
  expect((await status())?.pid).toBe(hub.pid);
});

test("an idle server exits; calls relayed through it, a running job, or 0 keep it", async () => {
  const idle = { NGA_IDLE_HOURS: String(1.5 / 3600) }; // 1.5s
  const rpc = () => fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", body: JSON.stringify({ cmd: "exec", args: {}, timeoutMs: 4000 }) }).catch(() => {});
  mkdirSync(join(dir, "config"));
  writeFileSync(join(dir, "config/paired.json"), JSON.stringify({ plugins: [{ hash: new Bun.CryptoHasher("sha256").update("d".repeat(32)).digest("hex"), at: "" }] }));
  const hub = run(idle);
  expect(await until(status)).toBe(true);
  for (let i = 0; i < 5; i++) { await rpc(); await Bun.sleep(500); }
  expect(hub.exitCode).toBe(null); // 2.5s old, but in use
  const plugin = new WebSocket(`ws://127.0.0.1:${port}/plugin`); // takes the job and never answers
  await new Promise((r) => { plugin.onopen = r; });
  const accepted = new Promise((r) => { plugin.onmessage = r; });
  plugin.send(JSON.stringify({ type: "auth", key: "d".repeat(32) }));
  await accepted;
  void rpc();
  await Bun.sleep(2500);
  expect(hub.exitCode).toBe(null);
  plugin.close();
  port++;
  const quiet = run(idle), never = (port++, run({ NGA_IDLE_HOURS: "0" }));
  expect(await until(() => quiet.exitCode === 0)).toBe(true);
  expect(never.exitCode).toBe(null);
}, 15_000);
