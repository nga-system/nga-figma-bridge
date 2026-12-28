// Hub + plugin core over a real WebSocket: timeouts, stopping, retries. Figma itself is faked.
// usage: bun test
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startBridge, type Bridge } from "../mcp/src/hub";

const ROOT = join(import.meta.dir, "..");
const core = readFileSync(join(ROOT, "figma-plugin/core.js"), "utf8");
let port = 20000 + Math.floor(Math.random() * 20000);
let hub: Bridge, H: any, ctx: any, ws: WebSocket, ran: string[];

// what ui.html does: pass messages between the socket and the plugin main thread
async function connectPlugin() {
  const figma: any = { showUI() {}, currentPage: { name: "Work" }, clientStorage: { getAsync: async () => false, setAsync: async () => {} }, ui: { postMessage: (m: any) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); } } };
  ({ H, ctx } = new Function("figma", "__html__", `${core}\nreturn { H, ctx };`)(figma, ""));
  ws = new WebSocket(`ws://127.0.0.1:${port}/plugin`);
  ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.type !== "handlers") figma.ui.onmessage(m); };
  ws.onclose = () => figma.ui.onmessage({ type: "cancel" });
  await new Promise((r) => { ws.onopen = r; });
  figma.ui.onmessage({ type: "uiReady" });
  H.register("slow", async ({ ms, tag }: any) => { ran.push(tag); const end = Date.now() + ms; while (Date.now() < end) { await Bun.sleep(5); await ctx.checkpoint("half done"); } return { id: tag }; });
  H.register("deaf", async ({ ms, tag }: any) => { ran.push(tag); await Bun.sleep(ms); return { id: tag }; }); // never checks
}
beforeEach(async () => {
  ran = []; port++;
  hub = (await startBridge({ version: "9.0.0", port, handlersDir: join(ROOT, "handlers"), protectedPages: [] })).get();
  await connectPlugin();
  await hub.call("ping", {});
});
afterEach(() => ws.close());
const errorOf = (r: any) => `${r.error?.code} ${r.error?.message}`;

test("a timed-out job stops, says what it left, and frees the queue", async () => {
  const r = await hub.call("slow", { ms: 5000, tag: "a" }, 300);
  expect(errorOf(r)).toMatch(/^TIMEOUT .*stopped: stopped on request; half done/);
  const t = Date.now();
  expect(await hub.call("ping", {})).toMatchObject({ ok: true });
  expect(Date.now() - t).toBeLessThan(200);
});

test("a job that was still waiting in the queue never runs", async () => {
  const first = hub.call("slow", { ms: 700, tag: "a" });
  expect(errorOf(await hub.call("slow", { ms: 1, tag: "b" }, 100))).toMatch(/^TIMEOUT .*never started; nothing was changed/);
  expect(await first).toMatchObject({ ok: true });
  expect(ran).toEqual(["a"]);
});

test("retrying a job that cannot stop returns its result instead of running twice", async () => {
  const args = { ms: 3000, tag: "a" };
  expect(errorOf(await hub.call("deaf", args, 100))).toMatch(/^TIMEOUT .*still running/);
  expect(((await hub.status()) as any).jobs).toMatchObject([{ cmd: "deaf", state: "stopping" }]);
  expect(await hub.call("deaf", args)).toEqual({ ok: true, data: { id: "a" } });
  expect(ran).toEqual(["a"]);
  await hub.call("deaf", { ...args, ms: 1 });
  expect(ran).toEqual(["a", "a"]); // different arguments run
});

test("a late success is listed and handed to one identical retry", async () => {
  const args = { ms: 2400, tag: "a" };
  await hub.call("deaf", args, 50);
  await Bun.sleep(600);
  expect(((await hub.status()) as any).late).toMatchObject([{ cmd: "deaf", ok: true }]);
  expect(await hub.call("deaf", args)).toEqual({ ok: true, data: { id: "a" } });
  expect(ran).toEqual(["a"]);
  expect(((await hub.status()) as any).late).toEqual([]);
});

test("a relay session that gives up stops the job in the owner hub", async () => {
  const relay = (await startBridge({ version: "9.0.0", port, handlersDir: join(ROOT, "handlers"), protectedPages: [] })).get();
  expect(relay.mode).toBe("relay");
  expect(await relay.call("slow", { ms: 1, tag: "a" })).toEqual({ ok: true, data: { id: "a" } });
  const stop = new AbortController();
  const pending = relay.call("slow", { ms: 5000, tag: "b" }, 10_000, stop.signal);
  await Bun.sleep(100);
  stop.abort();
  expect(errorOf(await pending)).toMatch(/^TIMEOUT/);
  await Bun.sleep(500);
  expect(((await hub.status()) as any).jobs).toEqual([]);
});

test("a stop reaches a job that waits for the plugin UI", async () => {
  H.register("page", async () => ctx.ui("layout", {}));
  expect(errorOf(await hub.call("page", {}, 100))).toMatch(/^TIMEOUT .*while loading/);
});

test("losing the connection stops the running job", async () => {
  const pending = hub.call("slow", { ms: 5000, tag: "a" });
  await Bun.sleep(50);
  ws.close();
  expect(errorOf(await pending)).toMatch(/^PLUGIN_OFFLINE/);
  await Bun.sleep(300);
  expect(ctx.job).toBe(null);
});
