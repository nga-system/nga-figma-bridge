// Hub: owns 127.0.0.1:PORT, holds the WebSocket to the Figma plugin, relays RPC, serves files for `html`.
// Node APIs only (runs under node via Claude Code, or under bun in standalone `serve` mode).
// If the port is already owned by another NGA hub (another Claude session), we become a relay client.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { pipeline } from "node:stream";
import { readdirSync, readFileSync, realpathSync, existsSync, statSync, createReadStream, watch, type FSWatcher } from "node:fs";
import { join, normalize, extname, dirname, basename, resolve, sep } from "node:path";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { addPaired, isKey, isPaired } from "./pairing";
import { isOlder, listenerOn, planReplacement, type HubState } from "./upgrade";
import { HTTP_STATUS, PROTOCOL_VERSION, ERROR_CODES, isErrorCode, type ErrorCode, type FromPlugin, type ToPlugin, type WireResult } from "./protocol";

export const HUB_NAME = "nga-figma-bridge";
export type HubOptions = { version: string; port: number; handlersDir: string; root?: string; protectedPages: string[]; remote?: string; onActivity?: () => void; log?: (m: string) => void };
export interface Bridge {
  readonly mode: "owner" | "relay";
  readonly remote?: boolean; // hub lives on another machine: local files cannot be mounted
  call(cmd: string, args: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal, expectFile?: string): Promise<WireResult>; // signal: the caller gave up; the job is told to stop · expectFile: refuse when another Figma file is connected
  pair(code: string): Promise<WireResult>; // approve the plugin whose window shows this code
  status(): Promise<unknown>;
  mount(dir: string): Promise<string>; // returns url prefix under /files/
  reload(): Promise<void>;
}
const fail = (code: ErrorCode, message: string): WireResult => ({ ok: false, error: { code, message } });
const CORS = { "access-control-allow-origin": "null", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST,OPTIONS" };
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".avif": "image/avif", ".ico": "image/x-icon", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2", ".json": "application/json" };

// Web pages can reach 127.0.0.1, so every request passes this one check before it does anything.
// Control routes come from local tools (no Origin). The plugin UI is a null-origin iframe, so it only gets /plugin and /files.
// Host blocks DNS rebinding: a rebound page sends a same-origin GET with no Origin, but its Host is the attacker domain.
type HubSurface = "control" | "plugin";
const LOCAL_HOSTNAMES = ["127.0.0.1", "localhost"];
const surfaceOf = (pathname: string): HubSurface => (pathname === "/plugin" || pathname.startsWith("/files/") ? "plugin" : "control");
function isRequestAllowed(surface: HubSurface, origin: string | undefined, host: string | undefined): boolean {
  if (!host || !LOCAL_HOSTNAMES.includes(host.split(":")[0])) return false;
  return origin === undefined || (surface === "plugin" && origin === "null");
}

// A job stays listed until the plugin answers, also after its caller stopped waiting (abandoned),
// because until then it still holds the plugin's one-at-a-time queue.
type Job = { id: string; cmd: string; key: string; startedAt: number; abandoned: boolean; progress?: { done: number; total: number; label?: string }; done: Promise<WireResult>; finish: (r: WireResult) => void };
type LateResult = { id: string; cmd: string; key: string; at: number; summary: { ok: boolean; result?: string; error?: unknown }; result?: WireResult }; // result is dropped once a retry can no longer use it

const STOP_GRACE_MS = 2000; // time for a stopped job to say what it left behind
const LATE_REUSE_MS = 60_000; // an identical retry within this time gets the late result instead of a second run
const LATE_KEEP = 10;
const RELAY_MARGIN_MS = 15_000;
const AUTH_MS = 5000; // a socket that has not introduced itself by then is closed
const PAIRING_MS = 10 * 60_000;
const PAIRING_MAX = 5; // sockets waiting at once, and wrong codes before all of them are closed
// repeating a read is harmless and must return fresh data
const READS: readonly string[] = ["ping", "pages", "nodes", "find", "spec", "selection", "screenshot", "screenshots", "audit", "vars.list"];

// undefined when ms pass or the signal aborts first
function waitFor<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  return new Promise((res) => {
    const end = (v?: T) => { clearTimeout(timer); signal?.removeEventListener("abort", stop); res(v); };
    const stop = () => end();
    const timer = setTimeout(stop, ms);
    if (signal?.aborted) return end();
    signal?.addEventListener("abort", stop);
    void p.then(end);
  });
}

class OwnerHub implements Bridge {
  readonly mode = "owner" as const;
  private plugin: WebSocket | null = null;
  private info: Extract<FromPlugin, { type: "hello" }> | null = null;
  private handlersState: { names: string[]; error?: string; at?: string } = { names: [] };
  private jobs = new Map<string, Job>();
  private mounts = new Map<string, string>();
  private late: LateResult[] = [];
  private seq = 0;
  private readonly boot = randomUUID().slice(0, 4); // a reply to a previous hub's job must not match one of ours
  private pairing = new Map<WebSocket, { key: string; code: string }>();
  private wrongCodes = 0;
  private outdatedPlugin = false; // a plugin from before 0.3.3 tried to connect
  private filesRoot?: string;
  private watcher: FSWatcher | null = null;
  private wss: WebSocketServer | null = null;
  constructor(private o: HubOptions, private server: http.Server, private onSteppedDown: () => void) {}

  attach() {
    if (this.o.root) this.filesRoot = this.mountSync(this.o.root);
    const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024 });
    this.wss = wss;
    this.server.on("upgrade", (req, sock, head) => {
      if (!req.url?.startsWith("/plugin") || !isRequestAllowed("plugin", req.headers.origin, req.headers.host)) return sock.destroy();
      wss.handleUpgrade(req, sock, head, (ws) => this.onSocket(ws));
    });
    this.server.on("request", (req, res) => this.onHttp(req, res).catch((e) => { if (res.headersSent) return res.destroy(); res.writeHead(500, CORS); res.end(String(e)); }));
    let t: NodeJS.Timeout | null = null;
    try { this.watcher = watch(this.o.handlersDir, () => { if (t) clearTimeout(t); t = setTimeout(() => this.pushHandlers(), 200); }); } catch {}
  }

  // a newer hub takes the port; the plugin reconnects to it by itself
  private stepDown() {
    this.onSteppedDown();
    this.watcher?.close();
    this.server.close();
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    this.server.closeAllConnections();
  }

  private send(m: ToPlugin) { if (this.plugin?.readyState === 1) this.plugin.send(JSON.stringify(m)); }
  private handlerFiles() {
    return readdirSync(this.o.handlersDir).filter((f) => f.endsWith(".js")).sort().map((name) => ({ name, src: readFileSync(join(this.o.handlersDir, name), "utf8") }));
  }
  private pushHandlers() { if (this.info?.evalSupported) this.send({ type: "handlers", files: this.handlerFiles() }); }

  private onSocket(ws: WebSocket) {
    ws.on("error", (e) => this.o.log?.(`plugin connection: ${String(e)}`)); // unhandled, it would end the hub; close follows
    const late = setTimeout(() => ws.close(4001, "no auth"), AUTH_MS);
    ws.once("message", (raw) => {
      clearTimeout(late);
      let m: Partial<Extract<FromPlugin, { type: "auth" }>> | null = null;
      try { m = JSON.parse(String(raw)); } catch {}
      if (m?.type !== "auth" || !isKey(m.key)) { this.outdatedPlugin = true; return ws.close(4001, "plugin 0.3.3 or newer required"); }
      if (isPaired(m.key)) return this.onPlugin(ws);
      if (this.pairing.size >= PAIRING_MAX) return ws.close(4003, "too many plugins waiting for approval");
      const code = String(randomInt(1_000_000)).padStart(6, "0");
      this.pairing.set(ws, { key: m.key, code });
      const expire = setTimeout(() => ws.close(4003, "code expired"), PAIRING_MS);
      expire.unref();
      ws.on("close", () => { clearTimeout(expire); this.pairing.delete(ws); });
      ws.send(JSON.stringify({ type: "pairing", code } satisfies ToPlugin));
    });
    ws.on("close", () => clearTimeout(late));
  }
  async pair(code: string): Promise<WireResult> {
    if (!this.pairing.size) return fail("NOT_FOUND", "no plugin is waiting for approval");
    const hit = [...this.pairing].find(([, p]) => p.code === code.replace(/\D/g, ""));
    if (!hit) {
      if (++this.wrongCodes >= PAIRING_MAX) { this.wrongCodes = 0; for (const ws of this.pairing.keys()) ws.close(4003, "too many wrong codes"); }
      return fail("INVALID_INPUT", "wrong code; ask the user for the 6 digits shown in the NGA Figma Bridge window now");
    }
    const [ws, { key }] = hit;
    try { addPaired(key); } catch (e) { return fail("INTERNAL", `could not save the approval: ${String(e)}`); }
    this.wrongCodes = 0;
    this.pairing.delete(ws);
    this.onPlugin(ws);
    return { ok: true, data: { paired: true } };
  }

  private config(): ToPlugin { return { type: "config", protectedPages: this.o.protectedPages, filesRoot: this.filesRoot }; }
  private offline(): string {
    if (this.pairing.size) return "a Figma plugin is waiting for approval: ask the user for the 6-digit code shown in the NGA Figma Bridge window, then call figma_pair with it";
    if (this.outdatedPlugin) return "the NGA Figma Bridge plugin open in Figma is older than 0.3.3: ask the user to close it and run it again (Plugins → NGA Figma Bridge)";
    return "NGA Figma Bridge plugin is not connected — open it in Figma (Plugins → NGA Figma Bridge) and press 연결";
  }

  private onPlugin(ws: WebSocket) {
    this.outdatedPlugin = false;
    if (this.plugin && this.plugin !== ws) this.plugin.close(4000, "replaced by a newer plugin connection");
    this.plugin = ws;
    this.send(this.config());
    ws.on("message", (raw) => {
      let m: FromPlugin;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (m.type === "hello") {
        this.info = m;
        const drift = ERROR_CODES.filter((c) => !m.errorCodes.includes(c));
        if (drift.length) this.o.log?.(`error code drift between hub and plugin: ${drift.join(",")}`);
        this.pushHandlers();
      } else if (m.type === "result") {
        const j = this.jobs.get(m.id);
        if (this.info) this.info = { ...this.info, file: m.file ?? this.info.file, page: m.page ?? this.info.page };
        if (!j) return;
        this.jobs.delete(m.id);
        const r = m.result.ok || isErrorCode(m.result.error?.code) ? m.result : fail("INTERNAL", JSON.stringify(m.result).slice(0, 500));
        if (j.abandoned) this.keepLate(j, r);
        j.finish(r);
      } else if (m.type === "progress") {
        const j = this.jobs.get(m.id);
        if (j) j.progress = { done: m.done, total: m.total, label: m.label };
      } else if (m.type === "handlersLoaded") {
        this.handlersState = { names: m.names, error: m.error, at: new Date().toISOString() };
      }
    });
    ws.on("close", () => {
      if (this.plugin !== ws) return;
      this.plugin = null; this.info = null;
      for (const j of this.jobs.values()) j.finish(fail("PLUGIN_OFFLINE", `plugin disconnected during ${j.cmd}; it may have changed the file before it stopped, so check before retrying`));
      this.jobs.clear();
    });
  }

  private keepLate({ id, cmd, key }: Job, result: WireResult) {
    if (!key) return;
    const summary = result.ok ? { ok: true, result: JSON.stringify(result.data ?? null).slice(0, 300) } : { ok: false, error: result.error };
    const entry: LateResult = { id, cmd, key, at: Date.now(), summary, result: result.ok ? result : undefined };
    this.late = [...this.late, entry].slice(-LATE_KEEP);
    setTimeout(() => { entry.result = undefined; }, LATE_REUSE_MS).unref();
  }
  private takeLate(key: string): WireResult | undefined {
    const hit = this.late.find((l) => l.key === key && l.result);
    if (hit) this.late = this.late.filter((l) => l !== hit); // once: a third identical call is meant to run
    return hit?.result;
  }

  async call(cmd: string, args: Record<string, unknown>, timeoutMs = 120_000, signal?: AbortSignal, expectFile?: string): Promise<WireResult> {
    this.o.onActivity?.(); // also for calls relayed from other sessions: they depend on this process
    if (!cmd) return fail("INVALID_INPUT", "cmd required");
    const file = this.info?.file;
    if (expectFile !== undefined && file !== undefined && file !== expectFile) return fail("FILE_CHANGED", `Figma is now connected to "${file}", not "${expectFile}" as before. Nothing was sent. Ask the user which file to use; to go on with "${file}", call figma_status first`);
    const deadline = Date.now() + timeoutMs;
    const key = READS.includes(cmd) ? "" : createHash("sha1").update(JSON.stringify([cmd, args])).digest("hex"); // hashed: args can hold megabytes of image data
    if (key) {
      // a retry of a call that timed out: let the first run end, and take its result if it succeeded after all
      const earlier = [...this.jobs.values()].find((j) => j.abandoned && j.key === key);
      if (earlier && !(await waitFor(earlier.done, timeoutMs, signal))) return fail("TIMEOUT", `the same call sent earlier (job ${earlier.id}) is still running in Figma, so it was not sent again`);
      const late = this.takeLate(key);
      if (late) return late;
    }
    if (!this.plugin) return fail("PLUGIN_OFFLINE", this.offline());
    const id = `j${this.boot}-${++this.seq}`;
    let finish: Job["finish"] = () => {};
    const done = new Promise<WireResult>((r) => { finish = r; });
    const job: Job = { id, cmd, key, startedAt: Date.now(), abandoned: false, done, finish };
    this.jobs.set(id, job);
    this.send({ type: "rpc", id, cmd, args });
    const reply = await waitFor(done, Math.max(0, deadline - Date.now()), signal);
    if (reply) return reply;

    this.send({ type: "cancel", id });
    const last = await waitFor(done, STOP_GRACE_MS);
    if (last && (last.ok || last.error.code !== "CANCELLED")) { // it ended by itself just now
      if (signal?.aborted) this.keepLate(job, last);
      return last;
    }
    const why = signal?.aborted ? "the caller gave up" : `no reply in ${timeoutMs}ms`;
    if (last && !last.ok) return fail("TIMEOUT", `${why}; job ${id} stopped: ${last.error.message}`);
    if (this.jobs.has(id)) job.abandoned = true;
    return fail("TIMEOUT", `${why}; job ${id} was told to stop but is still running in Figma. figma_status lists it under jobs, then under late when it ends. Sending the same call again waits for it instead of running twice`);
  }
  async status() {
    return {
      server: { name: HUB_NAME, version: this.o.version, pid: process.pid, mode: this.mode, port: this.o.port, root: this.o.root ?? null, protectedPages: this.o.protectedPages, protocol: PROTOCOL_VERSION, mounts: this.mounts.size },
      connected: !!this.plugin, ...(this.plugin && !this.pairing.size ? {} : { action: this.offline() }), plugin: this.info, handlers: this.handlersState,
      jobs: [...this.jobs.values()].map((j) => ({ id: j.id, cmd: j.cmd, state: j.abandoned ? "stopping" : "active", seconds: Math.round((Date.now() - j.startedAt) / 1000), progress: j.progress })),
      // jobs that ended after their caller had stopped waiting
      late: this.late.map((l) => ({ id: l.id, cmd: l.cmd, at: new Date(l.at).toISOString(), ...l.summary })),
    };
  }
  async mount(dir: string) { return this.mountSync(dir); }
  // the id is random because it is what keeps other local pages out of the folder
  private mountSync(dir: string) {
    const abs = resolve(dir);
    let id = [...this.mounts].find(([, d]) => d === abs)?.[0];
    if (!id) this.mounts.set(id = randomBytes(16).toString("hex"), abs);
    return `m/${id}/`;
  }
  async reload() { this.pushHandlers(); }

  private json(res: http.ServerResponse, body: unknown, status = 200) { res.writeHead(status, { "content-type": "application/json", ...CORS }); res.end(JSON.stringify(body)); }
  private async body(req: http.IncomingMessage) { const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer); return Buffer.concat(chunks).toString("utf8"); }
  private async onHttp(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!isRequestAllowed(surfaceOf(url.pathname), req.headers.origin, req.headers.host)) { res.writeHead(403); return res.end("forbidden"); }
    if (req.method === "OPTIONS") { res.writeHead(204, CORS); return res.end(); }
    if (url.pathname === "/rpc" && req.method === "POST") {
      let b: any; try { b = JSON.parse(await this.body(req)); } catch { return this.json(res, fail("INVALID_INPUT", "body must be JSON"), 400); }
      if (b?.v != null && b.v !== PROTOCOL_VERSION) return this.json(res, fail("INVALID_INPUT", `protocol v${b.v} unsupported`), 400);
      const gone = new AbortController();
      res.on("close", () => { if (!res.writableEnded) gone.abort(); });
      const r = await this.call(String(b?.cmd ?? ""), b?.args ?? {}, b?.timeoutMs, gone.signal, b?.expectFile);
      return this.json(res, r, r.ok ? 200 : HTTP_STATUS[r.error.code]);
    }
    if (url.pathname === "/status") return this.json(res, await this.status());
    if (url.pathname === "/handoff" && req.method === "POST") {
      const b = JSON.parse(await this.body(req));
      if (!isOlder(this.o.version, String(b?.version ?? ""))) return this.json(res, fail("INVALID_INPUT", `hub ${this.o.version} only steps down for a newer version`), 400);
      if (this.jobs.size) return this.json(res, fail("INVALID_INPUT", "a job is running"), 409);
      res.on("finish", () => this.stepDown());
      return this.json(res, { ok: true, data: {} });
    }
    if (url.pathname === "/pair" && req.method === "POST") return this.json(res, await this.pair(String(JSON.parse(await this.body(req))?.code ?? "")));
    if (url.pathname === "/reload" && req.method === "POST") { await this.reload(); return this.json(res, { ok: true, data: {} }); }
    if (url.pathname === "/mount" && req.method === "POST") {
      const b = JSON.parse(await this.body(req));
      return this.json(res, { ok: true, data: { prefix: await this.mount(String(b.dir)) } });
    }
    if (url.pathname.startsWith("/files/")) return this.serveFile(decodeURIComponent(url.pathname.slice(7)), res);
    res.writeHead(200, CORS); res.end(HUB_NAME);
  }
  private serveFile(rel: string, res: http.ServerResponse) {
    const refuse = (status: number, why: string) => { res.writeHead(status, CORS); res.end(why); };
    const m = /^m\/([0-9a-f]{32})\/(.*)$/.exec(rel);
    const base = m && this.mounts.get(m[1]);
    if (!m || !base) return refuse(404, "no such folder");
    const sub = normalize(m[2]);
    // the folder is often a project root: serve what a page is made of, not .env or .git
    if (sub.split(/[\\/]/).some((s) => s.startsWith("."))) return refuse(403, "hidden files are not served");
    if (!(extname(sub).toLowerCase() in TYPES)) return refuse(403, "only page assets (html, css, js, json, images, fonts) are served");
    const path = join(resolve(base), sub);
    if (!existsSync(path) || !statSync(path).isFile()) return refuse(404, "not found");
    const p = realpathSync(path);
    if (!p.startsWith(realpathSync(base) + sep)) return refuse(403, "links out of the folder are not served");
    const file = createReadStream(p);
    file.once("error", (e) => { if (!res.headersSent) { res.writeHead(500, CORS); res.end(String(e)); } });
    file.once("open", () => {
      res.writeHead(200, { "content-type": TYPES[extname(sub).toLowerCase()], ...CORS });
      pipeline(file, res, () => {}); // unlike pipe, closes the file when the client leaves early
    });
  }
}

// Relay: another Claude session already owns the port — forward everything over HTTP.
class RelayHub implements Bridge {
  readonly mode = "relay" as const;
  constructor(private base: string, readonly remote = false) {}
  private async post(path: string, body: unknown) {
    const r = await fetch(`${this.base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return r.json() as Promise<any>;
  }
  // Not fetch: Node's fetch gives up when no response header arrives within 300s, and html may take 600s.
  call(cmd: string, args: Record<string, unknown>, timeoutMs = 120_000, signal?: AbortSignal, expectFile?: string): Promise<WireResult> {
    return new Promise((res) => {
      const limit = AbortSignal.timeout(timeoutMs + RELAY_MARGIN_MS); // the hub answers by itself before this
      const req = (this.base.startsWith("https:") ? https : http).request(`${this.base}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, signal: signal ? AbortSignal.any([signal, limit]) : limit }, (r) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("error", lost);
        r.on("end", () => { try { res(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { lost(e as Error); } });
      });
      const lost = (e: NodeJS.ErrnoException) => res(
        e.code === "ECONNREFUSED" ? fail("PLUGIN_OFFLINE", `hub ${this.base} unreachable (${String(e)})`)
        : limit.aborted || signal?.aborted ? fail("TIMEOUT", `stopped waiting for hub ${this.base}; the job was told to stop`)
        : fail("PLUGIN_OFFLINE", `connection to hub ${this.base} lost during ${cmd} (${String(e)}); it may have changed the file, so check before retrying`));
      req.on("error", lost);
      req.end(JSON.stringify({ v: PROTOCOL_VERSION, cmd, args, timeoutMs, expectFile }));
    });
  }
  async status() {
    try { const r = await fetch(`${this.base}/status`, { signal: AbortSignal.timeout(5000) }); const s: any = await r.json(); return { ...s, via: this.remote ? `remote ${this.base}` : "relay" }; }
    catch (e) { return { connected: false, error: `hub ${this.base} unreachable (${String(e)})` }; }
  }
  async pair(code: string): Promise<WireResult> { try { return await this.post("/pair", { code }); } catch (e) { return fail("INTERNAL", `the hub could not check the code (${String(e)})`); } }
  async mount(dir: string) { return (await this.post("/mount", { dir: resolve(dir) })).data.prefix as string; }
  async reload() { await this.post("/reload", {}); }
}

async function hubOn(port: number): Promise<HubState | null> {
  try { const r = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1500) }); const s: any = await r.json(); return s?.server?.name === HUB_NAME ? s : null; } catch { return null; }
}

const RETRY_MS = 3000; // nothing to wait on: a busy older hub, or another program on the port
const OWNER_GONE_MS = 300; // lets a newer hub that is replacing the owner take the port first
const TAKE_PORT_MS = 2000;

// Start as owner; if the port is taken by our hub, relay. A relay takes over when the owner
// exits, and replaces an owner older than itself: an old owner would load its old handlers into the plugin.
// Only the owner is replaced; other old sessions keep working as relays of the new hub.
export async function startBridge(o: HubOptions): Promise<{ get: () => Bridge }> {
  if (o.remote) { o.log?.(`hub remote → ${o.remote}`); const r = new RelayHub(o.remote.replace(/\/$/, ""), true); return { get: () => r }; }
  const relay = new RelayHub(`http://127.0.0.1:${o.port}`);
  let current: Bridge = relay;
  const tryOwn = (opts = o) => new Promise<boolean>((res) => {
    const server = http.createServer();
    server.once("error", () => res(false));
    server.listen(o.port, "127.0.0.1", () => {
      const hub = new OwnerHub(opts, server, () => { current = relay; o.log?.("a newer hub took over; relaying to it"); setTimeout(follow, OWNER_GONE_MS).unref(); });
      hub.attach(); current = hub; o.log?.(`hub ${o.version} owner on 127.0.0.1:${o.port}`); res(true);
    });
  });

  let lastKept = "";
  // true: look again soon
  const replaceIfOlder = async (old: HubState): Promise<boolean> => {
    if (old.server.version && !isOlder(old.server.version, o.version)) return false;
    const listener = await listenerOn(o.port);
    const plan = planReplacement(o.version, old, listener);
    if (plan.how === "keep") { if (plan.why !== lastKept) o.log?.(`older hub kept for now: ${plan.why}`); lastKept = plan.why; return !!old.jobs?.length; }
    if (plan.how === "handoff") {
      const r = await fetch(`http://127.0.0.1:${o.port}/handoff`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version: o.version }), signal: AbortSignal.timeout(5000) });
      await r.arrayBuffer();
      if (!r.ok) return true;
    } else process.kill(listener!.pid, "SIGTERM");
    o.log?.(`replacing older hub (${plan.why}, pid ${listener!.pid})`);
    // keep what the old hub was told to protect: its settings came from another session's environment
    const opts = { ...o, root: o.root ?? old.server.root ?? undefined, protectedPages: [...new Set([...o.protectedPages, ...(old.server.protectedPages ?? [])])] };
    // no pause between tries: old relays also grab a free port
    for (const end = Date.now() + TAKE_PORT_MS; Date.now() < end; await new Promise((r) => setImmediate(r))) if (await tryOwn(opts)) return false;
    return true;
  };
  // A relay holds one idle connection to the owner instead of polling: it closes when the owner exits
  // (and about once a minute, when Node drops a connection that sent no request).
  const watchOwner = () => {
    const s = net.connect(o.port, "127.0.0.1").unref();
    s.on("error", () => {}).on("close", () => setTimeout(follow, OWNER_GONE_MS).unref()).resume();
  };
  async function follow() {
    let again = true;
    try {
      const hub = await hubOn(o.port);
      if (hub) again = await replaceIfOlder(hub); else await tryOwn();
    } catch (e) { o.log?.(`hub check failed: ${String(e)}`); }
    if (current.mode === "owner") return;
    if (again) setTimeout(follow, RETRY_MS).unref(); else watchOwner();
  }

  if (!(await tryOwn())) {
    await follow();
    if (current.mode === "relay") o.log?.(`port ${o.port} is taken; relaying to the hub there (if it is another program, set NGA_PORT)`);
  }
  return { get: () => current };
}

export const fileForHtml = (file: string) => ({ dir: dirname(resolve(file)), name: basename(file) });
