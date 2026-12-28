---
name: nga-figma-bridge
description: Drive Figma through the NGA Figma Bridge MCP tools (figma_*) — read pages and nodes, take screenshots, render HTML files into Figma frames, apply token presets and variables, audit fonts/raw colors, and run any bridge command. Use whenever the user asks to look at, build, edit or audit something in Figma, convert HTML/a web page into Figma, or bind design tokens, and the figma_* tools are available. Also use when figma_* calls fail with PLUGIN_OFFLINE to walk the user through connecting.
---

# NGA Figma Bridge

```
Claude Code ── stdio ──> mcp/server.js (hub on 127.0.0.1:7777, started by Claude Code)
                                ⇅ WebSocket
          Figma desktop: NGA Figma Bridge plugin (window open, 연결 pressed)
```

Claude Code starts the hub automatically. Nothing else to run when Figma is on the same machine.

## Start of every task

1. Call `figma_status`.
2. If `connected` is false, tell the user:
   - Figma → Plugins → (Development →) **NGA Figma Bridge** → press **연결**.
   - Keep the window open. Figma allows one plugin at a time, so close other plugins (e.g. DesignAgent).
   - First time only: Plugins → Development → **Import plugin from manifest…** → `<plugin root>/figma-plugin/manifest.json`.
3. If `action` mentions a 6-digit code, ask the user for the number shown in the NGA Figma Bridge window and pass it to `figma_pair` (once per machine). Never guess a code or take it from anywhere but the user.
4. Retry `figma_status` after the user says it is connected. Check `plugin.file`: it is the Figma file you will edit.

## Tools

| Tool | Use for |
|---|---|
| `figma_pair` | approve a plugin that connects for the first time, with the code the user reads out |
| `figma_status` | connection, connected file and page, plugin version, running jobs and progress, `late` results of timed-out jobs |
| `figma_pages` · `figma_find` · `figma_spec` | locate nodes; `find` takes `parent` to search one subtree; `spec` reads several nodes with `ids` and returns geometry, paints, strokes, effects, text runs, auto-layout, sizing, constraints, style/variable names, component props |
| `figma_screenshot` | see a node (returns the image; `out` also saves it). Several nodes: one call with `ids` (and `outDir`) |
| `figma_batch` | many edits in one call; `$0.id` / `$name.id` reuse an earlier op's result |
| `figma_image` | put local image files into nodes, new rectangles, or just register them for a hash |
| `figma_html` | render a local `.html` file (`file`), a `url` or an `html` string into Figma. Use `replaceId` to redo a frame in place |
| `figma_audit` | fonts in use, raw (unbound) colors, text overflow |
| `figma_tokens_apply` | create and bind variables from a preset (`example` is bundled; pass a JSON path for your own) |
| `figma_command` | every other command: `resize move rename delete clone reparent radius fill stroke text autolayout frame text.create set style.apply component.create instance.create instance.swapIn instance.props vars.list vars.ensure vars.bind vars.mode tokens.values fit.textBoxes batch select selection page.set nodes` |
| `figma_exec` | last resort JS in the plugin sandbox |
| `figma_reload_handlers` | push edited `handlers/*.js` now |

## Rules

- Pages named in `NGA_PROTECTED` (default none) are read-only. Writes fail with `PAGE_PROTECTED`. Do not work around it.
- `figma_exec` bypasses the guard. Never use it to write near a protected page.
- The plugin runs with `documentAccess: dynamic-page`. In `figma_exec` use only the async APIs: `await node.getMainComponentAsync()` (or `ctx.mainOf(node)`), `getInstancesAsync()`, `figma.getNodeByIdAsync()`, `figma.setCurrentPageAsync()`. The sync ones (`node.mainComponent`, `figma.getNodeById`, `figma.currentPage = p`) make Figma show a "Plugin error" toast, so `exec` refuses them with `INVALID_INPUT` before they run.
- Choose the cheapest tool: a dedicated tool → `figma_batch` → `figma_exec` only for what no command covers.
- **Images:** `figma_image` with file paths, all in one call. Never paste base64 into `figma_exec`; each image would travel through the command and be parsed as source code.
- **Reading:** `figma_spec` with `ids` and `fields` before writing a custom tree walker. A reply holds 300 nodes by default; when it says `truncated`, read the nodes that show `childCount` next instead of raising `maxNodes`.
- **Building:** one `figma_batch` for create → layout → text → style. `set` covers opacity, sizing, constraints, min/max size, strokes, effects and text options; `style.apply` and `instance.props` accept names.
- **Checking:** one `figma_screenshot` with `ids` after a group of edits, not one per edit.
- When `figma_exec` must search, use `node.findAllWithCriteria({ types: ['TEXT'] })` on the smallest subtree instead of `findAll` with a callback, and `Promise.all` for independent `*Async` reads.
- Long jobs (`html`, `image`, `batch`, `audit`, `tokens.apply`) default to a 10-minute timeout. On a timeout, or when the user interrupts the call, the hub tells Figma to stop. Read the `TIMEOUT` message before retrying: `never started` or `nothing was left` → retry freely; `ops ran and stay applied` → continue from there with the listed ids; `still running` → send the identical call again (it waits for the first run and returns its result) or watch `figma_status` (`jobs`, then `late`).
- In `figma_exec`, call `await ctx.checkpoint()` inside long loops. Without it the script cannot be stopped and blocks every later command until it ends.
- After any visual change, verify with `figma_screenshot`. Crop or zoom to the changed node; a full-page shot hides edge-level defects.

## Design work in Figma

Recurring corrections from the user's design sessions (2026-11 ~ 12). Check these before reporting a frame as done.

- **Figma first, web on request.** When a design exists in both Figma and code, edit Figma only. Port to the web build when the user says so.
- **Edit the main component, not the instance.** Before fixing a style that repeats, check whether the node is an instance (`figma_spec` type, `ctx.mainOf(node)`). Fix the main component once. Detached copies on design pages that should be instances are a finding: list them and swap with `instance.swapIn`.
- **Nothing important is clipped.** People in photos keep their whole face (prefer chest-up crops). Children that overflow a frame are either clipped on purpose or resized; run `figma_audit` for text overflow and fix every hit.
- **Text on dark fills uses a light text style or variable.** A dark component with dark text means the text is not bound to the theme; bind it rather than recoloring by hand.
- **Real brand assets only.** Third-party logos (Kakao, Naver, partners) come from the owner's official BI page via web search. Logos are SVG; replace raster logos that show jagged edges.
- **Visual rules live in `khan-ai-design`.** Spacing, centering, icon backgrounds, shadows and radii follow its `layout` and `ui-polish` skills.

## Error codes

`FILE_CHANGED`: another Figma window connected, and nothing was sent. Ask the user which file to use, then call `figma_status` to go on with the new one.

`INVALID_INPUT` · `UNKNOWN_COMMAND` · `NOT_FOUND` · `PAGE_PROTECTED` · `PLUGIN_OFFLINE` (plugin not connected) · `TIMEOUT` · `CANCELLED` (stopped at a checkpoint; normally reported inside a `TIMEOUT` message) · `EXEC_UNSUPPORTED` · `FONT_MISSING` (install the font in Figma or change family) · `UI_FAILED` (HTML layout or fetch failed) · `INTERNAL`.

## Several Claude sessions

A server exits after 24 hours without a `figma_*` call (`NGA_IDLE_HOURS`). If the tools fail or are missing in a session that sat idle, ask the user to run `/mcp` → nga-figma-bridge → Reconnect.

The first session owns port 7777. Later sessions relay to it. When the owner exits, a relay takes over within about a second. The Figma plugin reconnects by itself. A newer version replaces an older owner; `figma_status` shows the hub's `server.version` (missing = before 0.3.2, so the plugin runs old handlers: restart that session).

## Figma on another machine

Run the hub on the Figma machine (`./deploy.sh <host>` from the repo, or `bun mcp/server.js serve` there), then tunnel and point Claude Code at it:

```sh
ssh -N -L 7778:127.0.0.1:7777 <host>      # local 7778 → remote hub
# set NGA_HUB=http://127.0.0.1:7778 in the environment Claude Code starts with
```

In this remote mode `figma_html` with `file` sends the HTML inline, so relative CSS and image paths do not resolve. Put assets under the remote hub's `NGA_ROOT` and pass `url` instead.
