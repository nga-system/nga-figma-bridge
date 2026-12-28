# NGA Figma Bridge

A Claude Code plugin plus a Figma plugin that let Claude drive Figma directly. It replaces the DesignAgent Claude Bridge.

```
Claude Code ── stdio ──> mcp/server.js  (hub on 127.0.0.1:7777, started by Claude Code)
                               ⇅ WebSocket
          Figma desktop: NGA Figma Bridge plugin (keep the window open)
```

No server to run by hand. Claude Code starts `mcp/server.js` from `.claude-plugin/plugin.json` when a session opens.

## Why it exists

Figma runs only one plugin at a time per file. Under DesignAgent, variables and fonts needed a separate plugin, so the bridge kept disconnecting and every step needed a manual run. This plugin does everything:

- Works across pages (`documentAccess: dynamic-page`). Pages listed in `NGA_PROTECTED` are read-only (writes fail with `PAGE_PROTECTED`).
- Variables: create, bind, set modes. Fonts: family, weight and line height.
- Token presets (`presets/*.json`).
- `html`: renders an HTML page into Figma nodes. The layout is computed by the browser inside the plugin UI, so no headless browser is involved.
- **Live behavior changes:** edit `handlers/*.js` and the hub pushes the file to the plugin. No need to reopen the plugin.
- `exec`: runs any JS snippet in the plugin sandbox (an escape hatch).
- Progress for long jobs: `figma_status` shows the running jobs and their done/total counts. A job that times out or is interrupted stops in Figma too, and a stopped or failed `html` leaves no frame behind.

## Install

1. Claude Code (needs `node` on PATH):
   ```
   /plugin marketplace add nga-system/nga-figma-bridge   # or a local path to this folder
   /plugin install nga-figma-bridge@nextgenai
   ```
   Restart Claude Code. The `figma_*` tools appear.
2. Figma desktop → Plugins → Development → **Import plugin from manifest…** → `figma-plugin/manifest.json`.
3. Run Plugins → Development → **NGA Figma Bridge** and press **연결**. Keep the window open.
   - Do not run DesignAgent or other plugins at the same time (Figma rule).
   - The first time, the window shows a 6-digit code. Tell it to Claude, which approves the plugin with `figma_pair`. This is needed once per machine: web pages can reach `127.0.0.1` too, so the hub only talks to plugins you approved. To undo it, delete `~/.config/nga-figma-bridge/paired.json`.

Several Claude sessions share one hub: the first owns port 7777, later ones relay to it, and a relay takes over when the owner exits.

### Idle sessions

A server exits after 24 hours without a `figma_*` call (`NGA_IDLE_HOURS`), so sessions left open for days do not keep a process each. The hub also counts calls relayed from other sessions, and never exits while a job runs. To use Figma again in that session: `/mcp` → nga-figma-bridge → **Reconnect**. The Claude session itself stays open.

### Updating

After a plugin update, restart one Claude Code session. From 0.3.2 the new server then:

- **Replaces an older hub on the port**, so the plugin gets the new handlers. Other old sessions keep working through the new hub. A hub from before 0.3.2 cannot step down, so its process is ended and that one session loses the `figma_*` tools until it restarts. A hub that is running a job is replaced after the job ends. The new hub keeps the old one's `NGA_PROTECTED` pages.
- **Deletes older versions from Claude Code's plugin cache** when Claude Code marked them as replaced and no live session or process uses them. The rest go at a later start.

Not covered: hubs started with `serve` before 0.3.2, copies outside the plugin cache (for example one registered in Codex), and Windows for the hub replacement. The Figma plugin window itself updates when you close and reopen it.

One-step install (Claude Code 2.1.275+):

```
/plugin install nga-figma-bridge --marketplace nga-system/nga-figma-bridge
```

## MCP tools

`figma_status` `figma_pair` `figma_pages` `figma_find` `figma_spec` `figma_screenshot` `figma_html` (file / url / html) `figma_image` `figma_batch` `figma_audit` `figma_tokens_apply` `figma_command` (any command below) `figma_exec` `figma_reload_handlers`. Usage rules live in `skills/nga-figma-bridge/SKILL.md`.

## Figma on another machine

`./deploy.sh <ssh host>` builds, copies the Figma plugin to `~/nga-figma-bridge/plugin/` on that host, and starts the hub there (`bun mcp/server.js serve`, port 7777, static files from `NGA_ROOT`, default `~/nga-figma-bridge/files`). Example: `NGA_PROTECTED="Original" ./deploy.sh figma-host`. Then either:

- Use the CLI below over ssh, or
- Tunnel (`ssh -N -L 7778:127.0.0.1:7777 <host>`) and start Claude Code with `NGA_HUB=http://127.0.0.1:7778`.

Environment: `NGA_PORT` (7777; the Figma plugin connects to 7777) · `NGA_PROTECTED` (comma list of read-only page names, default none) · `NGA_ROOT` (static `/files` root) · `NGA_HUB` (use a remote hub) · `NGA_IDLE_HOURS` (default 24, 0 = never; see below).

## CLI (remote setup)

Set `NGA_HOST=<ssh host>` (or pass `--host`). `bun cli/selftest.ts` runs a live end-to-end check.


```sh
bun cli/fb.ts status                                    # connection, plugin version, jobs in progress
bun cli/fb.ts pair 123456                               # approve a new Figma plugin: the code its window shows
bun cli/fb.ts pages
bun cli/fb.ts find '{"page":"Design","name":"Home","deep":false}'
bun cli/fb.ts spec '{"id":"12:345","depth":2}'
bun cli/fb.ts screenshot '{"id":"12:345","scale":0.5}' --out home.png
bun cli/fb.ts html '{"url":"site/home.html","width":1440,"page":"Design","x":0,"y":0}' --timeout 600000
bun cli/fb.ts html '{"url":"site/home.html","width":1440,"replaceId":"12:345"}'
bun cli/fb.ts tokens.apply '{"ids":["12:345"]}' --preset example        # or --preset ./my-brand.json
bun cli/fb.ts audit '{"page":"Design"}' --timeout 600000
bun cli/fb.ts batch '{"ops":[{"cmd":"resize","args":{"id":"1:2","width":200}},{"cmd":"rename","args":{"id":"1:2","name":"x"}}]}'
bun cli/fb.ts exec '{"code":"return figma.currentPage.name"}'
bun cli/fb.ts put ./site/new.html site/new.html          # upload a file under the server root
```

## Commands

| Area | Commands |
|---|---|
| Read | `ping` `pages` `page.set` `nodes` `find` `spec` `select` `selection` `screenshot` `screenshots` `audit` |
| Edit | `resize` `move` `rename` `delete` `clone` `reparent` `radius` `fill` `stroke` `text` `text.create` `autolayout` `frame` `set` `style.apply` `image` |
| Components | `component.create` `instance.create` `instance.swapIn` `instance.props` |
| Variables | `vars.list` `vars.ensure` `vars.bind` `vars.mode` `tokens.values` `tokens.apply` `fit.textBoxes` |
| Render | `html` |
| Control | `batch` `exec` |

DesignAgent mapping:

| DesignAgent | NGA Figma Bridge |
|---|---|
| `list_page_nodes` | `nodes` |
| `get_spec` | `spec` |
| `html_to_design` | `html` |
| `take_screenshot` | `screenshot` |
| `set_corner_radius` | `radius` |
| `set_text_style` | `text` |
| `list_variables_and_styles` | `vars.list` |

## Contract

- Envelope: `mcp/src/protocol.ts` (single owner). `figma-plugin/core.js` repeats the same `ERROR_CODES`. The hub logs any mismatch at connect time.
- Error codes:
  - `INVALID_INPUT`, `UNKNOWN_COMMAND`: CLI exit code 2.
  - `PLUGIN_OFFLINE`, `TIMEOUT`, `CANCELLED`: exit code 3.
  - `PAGE_PROTECTED`, `FILE_CHANGED`: exit code 4.
  - `NOT_FOUND`: exit code 5.
  - `EXEC_UNSUPPORTED`: exit code 6.
  - `FONT_MISSING`: exit code 7.
  - `UI_FAILED`, `INTERNAL`: exit code 1.
- `TIMEOUT` means the hub stopped waiting and sent `cancel` to the plugin. The message says whether the job never started, stopped, or is still running.
  - A handler stops only at `await ctx.checkpoint(note)`; put one in every long loop. `note` tells the caller what the stop leaves behind.
  - A job that cannot stop stays in `status` as `stopping`, then moves to `late`. An identical write call within 60 seconds of a late success gets that result once instead of running again.
  - The same cancel is sent when a relaying session goes away. When the plugin loses the hub, it stops its jobs by itself.
- The plugin runs one command at a time. A second command waits in the queue.
- `FILE_CHANGED`: a session stays with the Figma file it started with (compared by file name). When another window connects, its next call is refused until `figma_status` is called. Two files with the same name cannot be told apart.
- Every command that can change the file is one undo step in Figma (`batch`, `html` and `exec` count as one), also when it failed half way.

## Limits (v0.3)

- `spec` lists non-default values only, returns 300 nodes by default (`maxNodes`), and skips children of hidden nodes (`hidden: true` includes them). `bound` maps each field to its variable name.
- `image` takes PNG, JPG and GIF up to 4096px per side.
- `html`:
  - Not converted: `::before`/`::after` pseudo-elements, CSS `transform`, `grid` (placed with absolute coordinates), and inset shadows.
  - A flex container becomes auto-layout when it has no margins and no per-child `align-self`. Otherwise its children get absolute coordinates.
- The hub only accepts requests whose Host is `127.0.0.1` or `localhost`. Control routes (`/rpc`, `/status`, `/reload`, `/mount`, `/pair`, `/handoff`) reject any request with an `Origin` header. `/plugin` and `/files` also allow `Origin: null`, which is the plugin UI.
- `/files` serves page assets only (html, css, js, json, images, fonts) from folders shared for a call, under a random id. Hidden files such as `.env` and `.git`, other file types, and links out of the folder are refused.
- Other programs running as you on this machine are trusted: they can call the control routes.
- `exec` can bypass the protected-page guard. Use the dedicated commands for anything that touches the original.
- `exec` refuses synchronous Figma APIs that `documentAccess: dynamic-page` forbids (`node.mainComponent`, `figma.getNodeById`, `figma.currentPage = …` and others). Use their `*Async` forms. Figma would otherwise show a "Plugin error" toast. Pass `lint:false` for a false positive.

## Edit → apply

- `bun test` runs the handler logic against a fake `figma`, and the hub with the plugin core over a real WebSocket (no Figma needed).
- After the first **연결**, the plugin reconnects by itself when it is reopened or reloaded, until you press **연결 해제**.
- `bun build.ts` rebuilds `figma-plugin/code.js` and `mcp/server.js` (commit both; users run the bundle, no `node_modules`).
- `handlers/*.js`: the hub watches the folder and pushes changes live (remote: `./deploy.sh`).
- `figma-plugin/core.js` · `ui.html` · `manifest.json`: rebuild, then close and reopen the plugin in Figma.
- `mcp/src/*`: rebuild, then restart Claude Code (remote: `./deploy.sh` restarts the hub; the plugin reconnects on its own).

## License

MIT — see `LICENSE`.
