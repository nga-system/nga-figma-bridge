// Handler logic that needs no Figma: runs handlers/*.js against a small fake `figma`.
// usage: bun test
import { beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
type Fn = (args: any, ctx: any) => Promise<any>;
let map: Record<string, Fn>, ctx: any, figma: any, nodes: Record<string, any>, fetched: string[];

const node = (id: string, extra: object = {}) => (nodes[id] = {
  id, name: id, type: "FRAME", x: 0, y: 0, width: 10, height: 10, fills: [], children: [] as any[], page: "Work",
  appendChild(c: any) { this.children.push(c); c.page = this.page; }, resize(w: number, h: number) { this.width = w; this.height = h; }, remove() {}, ...extra,
});

beforeEach(() => {
  map = {}; nodes = {}; fetched = [];
  let seq = 0;
  figma = {
    mixed: Symbol("mixed"),
    createRectangle: () => node(`r${++seq}`, { type: "RECTANGLE" }),
    createImage: (b: string) => { if (b.includes("huge")) throw new Error("Image is too large"); return { hash: `h:${b}`, getSizeAsync: async () => ({ width: 200, height: 100 }) }; },
  };
  const fail = (code: string, message: string) => { throw Object.assign(new Error(message), { code }); };
  const get = async (id: string) => nodes[id] ?? fail("NOT_FOUND", `node not found: ${id}`);
  const assertWritable = (n: any) => { if (n.page === "Locked") fail("PAGE_PROTECTED", "protected"); };
  ctx = {
    fail, progress() {}, rgb: () => ({ r: 0, g: 0, b: 0 }), loadFonts: async () => {}, node: get, assertWritable,
    writable: async (id: string) => { const n = await get(id); assertWritable(n); return n; },
    ui: async (_: string, { url }: { url: string }) => { fetched.push(url); await Bun.sleep(url.includes("slow") ? 20 : 0); return url; },
    call: (cmd: string, args: any) => map[cmd] ? map[cmd](args, ctx) : fail("UNKNOWN_COMMAND", cmd),
  };
  const H = { register: (n: string, f: Fn) => { map[n] = f; } };
  for (const f of ["00-read", "06-batch", "11-props", "12-image", "30-html"]) new Function("H", "ctx", "figma", readFileSync(join(ROOT, "handlers", `${f}.js`), "utf8"))(H, ctx, figma);
});

test("batch passes earlier results by index and by name", async () => {
  map.make = async () => ({ id: "9:1", list: [{ id: "9:2" }] });
  map.echo = async (a) => a;
  const r = await map.batch({ ops: [{ cmd: "make", as: "card" }, { cmd: "echo", args: { a: "$0.id", b: ["$card.list[0].id"], price: "$5.00" } }] }, ctx);
  expect(r.failed).toBe(0);
  expect(r.results[1].data).toEqual({ a: "9:1", b: ["9:2"], price: "$5.00" });
});

test("batch op that depends on a failed op fails without running", async () => {
  let ran = 0;
  map.boom = async () => ctx.fail("NOT_FOUND", "gone");
  map.write = async () => { ran++; };
  const r = await map.batch({ ops: [{ cmd: "boom" }, { cmd: "write", args: { id: "$0.id" } }] }, ctx);
  expect(r.results.map((x: any) => x.error.code)).toEqual(["NOT_FOUND", "INVALID_INPUT"]);
  expect(ran).toBe(0);
});

test("image keeps array order, loads a repeated file once, isolates failures", async () => {
  const p = node("p");
  const r = await map.image({ images: [{ url: "slow.png", parent: "p", name: "A", width: 100 }, { url: "b.png", parent: "p", name: "B" }, { url: "huge.png", parent: "p" }, { url: "b.png" }] }, ctx);
  expect(p.children.map((c: any) => c.name)).toEqual(["A", "B"]);
  expect([p.children[0].width, p.children[0].height]).toEqual([100, 50]);
  expect(fetched.filter((u) => u === "b.png").length).toBe(1);
  expect(r.failed).toBe(1);
  expect(r.results[2].error.code).toBe("INVALID_INPUT");
  expect(r.results[3].data.hash).toBe("h:b.png");
});

test("image refuses a protected page before loading", async () => {
  node("locked", { page: "Locked" });
  const r = await map.image({ images: [{ url: "a.png", id: "locked" }] }, ctx);
  expect(r.results[0].error.code).toBe("PAGE_PROTECTED");
  expect(fetched).toEqual([]);
});

test("spec reads only the requested fields, skips hidden children, reports the cut", async () => {
  const kid = (id: string, extra: object = {}) => node(id, { type: "RECTANGLE", opacity: 0.5, ...extra });
  const guarded = kid("a");
  Object.defineProperty(guarded, "fills", { get() { throw new Error("fills was read"); } });
  node("hid", { visible: false, children: [kid("x")] });
  node("root", { children: [guarded, nodes.hid, kid("c")] });
  const r = await map.spec({ id: "root", fields: ["opacity"] }, ctx);
  expect(r.children.map((c: any) => c.opacity)).toEqual([0.5, undefined, 0.5]);
  expect(r.children[1]).toMatchObject({ visible: false, childCount: 1 });
  expect(r.children[1].children).toBeUndefined();
  expect(r.truncated).toBeUndefined();
  const cut = await map.spec({ id: "root", fields: ["opacity"], maxNodes: 1 }, ctx);
  expect([cut.truncated, cut.childCount, cut.children.length]).toEqual([true, 3, 1]);
});

test("set rejects unknown properties before touching any node", async () => {
  const n = node("n", { opacity: 1 });
  await expect(map.set({ id: "n", props: { opacity: 0.5, characters: "x" } }, ctx)).rejects.toThrow("not settable: characters");
  expect(n.opacity).toBe(1);
});

// a tree as ui.html returns it: auto-layout frame > two images, the second one fails when "bad"
const htmlSetup = (bad: boolean) => {
  const appended: string[] = [];
  const kid = (name: string, url: string) => ({ k: "image", name, x: 0, y: 0, w: 10, h: 10, image: { url } });
  const tree = { k: "frame", name: "page", x: 0, y: 0, w: 100, h: 100, layout: { dir: "H" }, children: [kid("a", "a"), kid("b", bad ? "huge" : "b")] };
  const page = node("page", { insertChild(i: number, c: any) { this.children = this.children.filter((x: any) => x !== c); this.children.splice(i, 0, c); }, remove: undefined });
  const live = (n: any) => Object.assign(n, { parent: page, remove() { page.children = page.children.filter((c: any) => c !== n); n.removed = true; } });
  figma.createFrame = () => live(node("new", { layoutMode: "NONE", appendChild(c: any) { appended.push(this.layoutMode); this.children.push(c); } }));
  const old = live(node("old", { x: 7 }));
  page.children.push(old);
  ctx.ui = async () => ({ tree, images: { a: "a", b: "b", huge: "huge" } });
  ctx.checkpoint = async () => {};
  return { page, appended };
};

test("html that fails half way leaves nothing and keeps the frame it was replacing", async () => {
  const { page } = htmlSetup(true);
  await expect(map.html({ html: "x", replaceId: "old" }, ctx)).rejects.toThrow("too large");
  expect(page.children.map((c: any) => c.id)).toEqual(["old"]);
});

test("html replaces the frame in place and turns auto-layout on after the children are in", async () => {
  const { page, appended } = htmlSetup(false);
  const r = await map.html({ html: "x", replaceId: "old" }, ctx);
  expect(page.children.map((c: any) => [c.id, c.x])).toEqual([["new", 7]]);
  expect(appended).toEqual(["NONE", "NONE"]);
  expect([nodes.new.layoutMode, r.nodes]).toEqual(["HORIZONTAL", 3]);
});

test("a stopped batch names what stays applied", async () => {
  map.make = async () => ({ id: "9:1" });
  map.stop = async () => ctx.fail("CANCELLED", "stopped on request");
  await expect(map.batch({ ops: [{ cmd: "make" }, { cmd: "stop" }, { cmd: "make" }] }, ctx)).rejects.toThrow("op 1 (stop): stopped on request; 1 of 3 ops ran and stay applied ($0=9:1)");
});
