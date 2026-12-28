// Which Figma plugins may connect. Web pages can open a socket to 127.0.0.1, so a plugin has to be approved once:
// its window shows a code and the user gives it to Claude. Only a hash of the plugin's key is kept.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// one place for every hub on this machine (Claude Code, Codex, serve), so approving once is enough
const dir = () => process.env.NGA_CONFIG_DIR || join(homedir(), ".config", "nga-figma-bridge");
const file = () => join(dir(), "paired.json");
const hash = (key: string) => createHash("sha256").update(key).digest("hex");
type Paired = { hash: string; at: string }[];

function read(): Paired {
  try { const p = JSON.parse(readFileSync(file(), "utf8")).plugins; return Array.isArray(p) ? p : []; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}
export const isKey = (key: unknown): key is string => typeof key === "string" && /^[0-9a-f]{32}$/.test(key);
export function isPaired(key: string): boolean { try { return read().some((p) => p.hash === hash(key)); } catch { return false; } }
// throws when the file exists but cannot be read, instead of replacing it
export function addPaired(key: string): void {
  const plugins = [...read().filter((p) => p.hash !== hash(key)), { hash: hash(key), at: new Date().toISOString() }];
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const tmp = `${file()}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ plugins }, null, 2), { mode: 0o600 });
  renameSync(tmp, file());
}
