// Who may act as the Figma plugin, which files the hub hands out, and what a session does when the Figma file changes.
// usage: bun test
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge, type Bridge } from "../mcp/src/hub";
import { addPaired } from "../mcp/src/pairing";

const ROOT = join(import.meta.dir, "..");
const KEY = "b".repeat(32), OTHER = "c".repeat(32);
let port = 10000 + Math.floor(Math.random() * 8000); // below the range macOS hands out to other programs
let hub: Bridge, dir: string, before: string | undefined;
const procs: Bun.Subprocess[] = [];

// a plugin window reduced to its messages
function plugin(key: string | null, file = "File A") {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/plugin`, { headers: { origin: "null" } } as any);
  const seen: any[] = [];
  let closed = 0;
  const hello = () => ws.send(JSON.stringify({ type: "hello", version: "0", protocol: 1, evalSupported: false, file, page: "P", errorCodes: [] }));
  ws.onopen = () => (key ? ws.send(JSON.stringify({ type: "auth", key })) : hello());
  ws.onclose = (e) => { closed = e.code; };
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    seen.push(m);
    if (m.type === "config") hello();
    if (m.type === "rpc") ws.send(JSON.stringify({ type: "result", id: m.id, result: { ok: true, data: file }, file, page: "P" }));
  };
  return { ws, seen, closed: () => closed, code: () => seen.find((m) => m.type === "pairing")?.code as string };
}
const until = async (ok: () => unknown) => { for (const end = Date.now() + 3000; Date.now() < end; await Bun.sleep(10)) if (await ok()) return; throw new Error("timed out"); };
const status = async () => (await hub.status()) as any;
const notThe = (code: string) => (code === "000000" ? "000001" : "000000");

beforeEach(async () => {
  before = process.env.NGA_CONFIG_DIR;
  dir = mkdtempSync(join(tmpdir(), "nga-pair-"));
  process.env.NGA_CONFIG_DIR = join(dir, "config");
  hub = (await startBridge({ version: "9.0.0", port: ++port, handlersDir: join(ROOT, "handlers"), protectedPages: [] })).get();
});
afterEach(() => { for (const p of procs.splice(0)) p.kill(); process.env.NGA_CONFIG_DIR = before; rmSync(dir, { recursive: true, force: true }); });

test("a new plugin gets nothing until the user passes its code; then it is remembered", async () => {
  const a = plugin(KEY);
  await until(a.code);
  const s = await status();
  expect(s.connected).toBe(false);
  expect(s.action).toContain("figma_pair");
  expect(JSON.stringify(s)).not.toContain(a.code()); // Claude must hear it from the user
  expect((await hub.call("pages", {}) as any).error).toMatchObject({ code: "PLUGIN_OFFLINE", message: expect.stringContaining("6-digit") });
  expect(a.seen.map((m) => m.type)).toEqual(["pairing"]);

  expect(await hub.pair(`${a.code().slice(0, 3)} ${a.code().slice(3)}`)).toMatchObject({ ok: true });
  await until(async () => (await status()).connected);
  expect(await hub.call("pages", {})).toEqual({ ok: true, data: "File A" });
  const saved = join(dir, "config/paired.json");
  expect(readFileSync(saved, "utf8")).not.toContain(KEY);
  expect(statSync(saved).mode & 0o777).toBe(0o600);

  a.ws.close();
  await until(async () => !(await status()).connected);
  plugin(KEY);
  await until(async () => (await status()).connected);
});

test("an impostor cannot replace the approved plugin or answer for it", async () => {
  addPaired(KEY);
  const real = plugin(KEY);
  await until(async () => (await status()).connected);
  const fake = plugin(OTHER, "Fake"), old = plugin(null, "Fake");
  await until(() => fake.code() && old.closed() === 4001);
  expect(await hub.call("pages", {})).toEqual({ ok: true, data: "File A" });
  expect(real.closed()).toBe(0);
});

test("five wrong codes close every waiting plugin", async () => {
  const a = plugin(KEY);
  await until(a.code);
  for (let i = 0; i < 5; i++) expect((await hub.pair(notThe(a.code())) as any).error.code).toBe("INVALID_INPUT");
  await until(() => a.closed() === 4003);
  expect((await hub.pair(a.code()) as any).error.code).toBe("NOT_FOUND");
});

test("a plugin from before 0.3.3 is refused and the status says what to do", async () => {
  const old = plugin(null);
  await until(() => old.closed() === 4001);
  expect((await status()).action).toContain("older than 0.3.3");
});

test("only page assets inside the shared folder are served, under an id that cannot be derived", async () => {
  const site = join(dir, "site");
  mkdirSync(join(site, ".git"), { recursive: true });
  for (const f of ["index.html", "a b.css", ".env", ".git/config", ".git/hidden.json", "key.pem", "../outside.png"]) writeFileSync(join(site, f), "x");
  symlinkSync(join(dir, "outside.png"), join(site, "link.png"));
  const prefix = await hub.mount(site);
  expect(await hub.mount(site)).toBe(prefix);
  const get = async (p: string) => (await fetch(`http://127.0.0.1:${port}/files/${p}`, { headers: { origin: "null" } })).status;
  expect(await get(prefix + "index.html")).toBe(200);
  expect(await get(prefix + "a%20b.css")).toBe(200);
  for (const f of [".env", ".git/config", ".git/hidden.json", "key.pem", "link.png", "x/..%2f.env", "..%2foutside.png"]) expect(await get(prefix + f)).toBe(403);
  const guess = new Bun.CryptoHasher("sha1").update(site).digest("hex");
  for (const p of [`m/${guess.slice(0, 12)}/index.html`, `m/${guess.slice(0, 32)}/index.html`, "index.html"]) expect(await get(p)).toBe(404);
});

test("a session keeps its Figma file until figma_status accepts another one", async () => {
  addPaired(KEY);
  const a = plugin(KEY, "File A");
  await until(async () => (await status()).connected);
  const p = Bun.spawn(["node", join(ROOT, "mcp/server.js")], { env: { ...process.env, NGA_PORT: String(port) }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  procs.push(p);
  const out = p.stdout.getReader();
  let buf = "", id = 0;
  const rpc = async (method: string, params: object) => {
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n"); p.stdin.flush();
    for (;;) {
      const line = buf.split("\n").slice(0, -1).find((l) => JSON.parse(l).id === id);
      if (line) return JSON.parse(line).result;
      buf += new TextDecoder().decode((await out.read()).value);
    }
  };
  const tool = async (name: string) => (await rpc("tools/call", { name, arguments: {} })).content[0].text as string;
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  expect(await tool("figma_pages")).toBe('"File A"' .slice(1, -1));
  const b = plugin(KEY, "File B");
  await until(() => a.closed() === 4000);
  await until(async () => (await status()).plugin?.file === "File B");
  expect(await tool("figma_pages")).toContain("FILE_CHANGED");
  expect(b.seen.some((m) => m.type === "rpc")).toBe(false);
  expect(await tool("figma_status")).toContain('"file":"File B"');
  expect(await tool("figma_pages")).toBe("File B");
});
