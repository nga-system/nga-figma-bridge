// Read-only commands: pages, nodes, find, spec, select, screenshot, audit.
// Runs inside the plugin (H, ctx, figma in scope). Hot-reloadable.

// run fn over items, at most `size` at a time; every item settles to { ok, data } | { ok, error }
if (!ctx.checkpoint) ctx.checkpoint = async () => {}; // plugin core older than 0.3.1 cannot cancel

ctx.pool = async (items, size, fn) => {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { ok: true, data: await fn(items[i], i) }; }
      catch (e) {
        if (e && e.code === 'CANCELLED') { next = items.length; throw e; }
        out[i] = { ok: false, error: { code: (e && e.code) || 'INTERNAL', message: String((e && e.message) || e).slice(0, 500) } };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
};

const box = (n) => ({ id: n.id, name: n.name, type: n.type, x: Math.round(n.x * 100) / 100, y: Math.round(n.y * 100) / 100, width: Math.round(n.width * 100) / 100, height: Math.round(n.height * 100) / 100 });

H.register('pages', async () => figma.root.children.map((p) => ({ id: p.id, name: p.name, current: p === figma.currentPage, protected: ctx.protectedPages.includes(p.name) })));

H.register('page.set', async (a) => {
  const p = await ctx.page(a.page);
  await figma.setCurrentPageAsync(p);
  return { id: p.id, name: p.name };
});

// children of a page (default current) or of a node
H.register('nodes', async (a) => {
  const parent = a.parent ? await ctx.node(a.parent) : await ctx.page(a.page);
  if (!('children' in parent)) ctx.fail('INVALID_INPUT', 'parent has no children');
  return { parent: { id: parent.id, name: parent.name }, nodes: parent.children.map(box) };
});

// find by name regex / type under a page or node; limit default 500
H.register('find', async (a) => {
  const root = a.parent ? await ctx.node(a.parent) : await ctx.page(a.page);
  const re = a.name ? new RegExp(a.name, a.flags || '') : null;
  const types = a.type ? [].concat(a.type) : null;
  const limit = a.limit || 500;
  const out = [];
  const hit = (n) => (!re || re.test(n.name)) && (!types || types.includes(n.type)) && (!a.text || (n.type === 'TEXT' && n.characters.includes(a.text)));
  // findAllWithCriteria is the engine's own type index; a findAll callback visits every node from JS
  const kids = a.deep === false ? root.children : types ? root.findAllWithCriteria({ types }).filter(hit) : root.findAll(hit);
  for (const n of kids) { if (a.deep === false && !hit(n)) continue; out.push(box(n)); if (out.length >= limit) break; }
  return { count: out.length, nodes: out };
});

function paintsOut(paints) {
  if (!paints || paints === figma.mixed) return paints === figma.mixed ? 'mixed' : [];
  return paints.filter((p) => p.visible !== false).map((p) => {
    if (p.type === 'SOLID') return { type: 'SOLID', hex: ctx.hexOf(p.color), opacity: p.opacity === 1 ? undefined : p.opacity, variable: p.boundVariables && p.boundVariables.color ? p.boundVariables.color.id : undefined };
    if (p.type === 'IMAGE') return { type: 'IMAGE', scaleMode: p.scaleMode, hash: p.imageHash };
    return { type: p.type };
  });
}

const round2 = (x) => Math.round(x * 100) / 100;
const isSet = (v) => v !== undefined && v !== null && v !== figma.mixed;

// id → name lookups shared by one spec call; caching the promise means each variable/style is read once
function nameLookup() {
  const memo = new Map();
  const get = (id, read) => {
    if (!memo.has(id)) memo.set(id, read(id).then((x) => (x ? x.name : id)).catch(() => id));
    return memo.get(id);
  };
  return {
    variable: (id) => get(id, (i) => figma.variables.getVariableByIdAsync(i)),
    style: (id) => get(id, (i) => figma.getStyleByIdAsync(i)),
  };
}

async function boundNames(bound, look) {
  const out = {};
  for (const [field, v] of Object.entries(bound || {})) {
    const ids = (Array.isArray(v) ? v : v && v.type === 'VARIABLE_ALIAS' ? [v] : Object.values(v || {})).filter((x) => x && x.id).map((x) => x.id);
    if (!ids.length) continue;
    const names = await Promise.all(ids.map(look.variable));
    out[field] = names.length === 1 ? names[0] : names;
  }
  return out;
}

function effectsOut(effects) {
  return effects.filter((e) => e.visible !== false).map((e) => ({ type: e.type, radius: e.radius, offset: e.offset ? [e.offset.x, e.offset.y] : undefined, spread: e.spread || undefined, hex: e.color ? ctx.hexOf(e.color) : undefined, alpha: e.color ? round2(e.color.a) : undefined }));
}

function layoutOut(n, mode) {
  const l = { mode, padding: [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft] };
  if (mode === 'GRID') return Object.assign(l, { rows: n.gridRowCount, columns: n.gridColumnCount, rowGap: n.gridRowGap, columnGap: n.gridColumnGap });
  Object.assign(l, { gap: n.itemSpacing, primary: n.primaryAxisAlignItems, counter: n.counterAxisAlignItems, primarySizing: n.primaryAxisSizingMode, counterSizing: n.counterAxisSizingMode });
  if (n.layoutWrap === 'WRAP') { l.wrap = 'WRAP'; l.crossGap = n.counterAxisSpacing; }
  return l;
}

// weight and slant repeat what the style name already says ("Bold", "Italic"); report axes that add something
const extraAxes = (axes) => { const x = Object.entries(axes).filter(([k, v]) => !((k === 'wght' && v % 100 === 0) || ((k === 'slnt' || k === 'ital') && v === 0))); return x.length ? Object.fromEntries(x) : null; };

function textOut(n) {
  const val = (v) => (v === figma.mixed ? 'mixed' : v);
  const chars = n.characters, font = n.fontName, size = n.fontSize, lh = n.lineHeight, ls = n.letterSpacing;
  const t = { chars: chars.slice(0, 400), fontSize: val(size), font: font === figma.mixed ? 'mixed' : font.family + ' ' + font.style, align: n.textAlignHorizontal, autoResize: n.textAutoResize };
  if (lh === figma.mixed || lh.unit !== 'AUTO') t.lineHeight = val(lh);
  if (chars.length > 400) t.length = chars.length;
  const axes = font !== figma.mixed && font.variationSettings ? extraAxes(font.variationSettings) : null;
  if (axes) t.axes = axes;
  if (ls === figma.mixed || (ls && ls.value)) t.letterSpacing = val(ls);
  const tc = n.textCase, deco = n.textDecoration, wrap = n.textWrapStyle;
  if (tc !== 'ORIGINAL') t.case = val(tc);
  if (deco !== 'NONE') t.decoration = val(deco);
  if (n.textTruncation === 'ENDING') t.maxLines = n.maxLines || 1;
  if (isSet(wrap) && wrap !== 'AUTO') t.wrapStyle = wrap;
  if (size === figma.mixed || font === figma.mixed || n.fills === figma.mixed) {
    t.runs = n.getStyledTextSegments(['fontName', 'fontSize', 'fills']).slice(0, 20).map((r) => ({ start: r.start, end: r.end, font: r.fontName.family + ' ' + r.fontName.style, fontSize: r.fontSize, fills: paintsOut(r.fills) }));
  }
  return t;
}

// run = { look, left: node budget, truncated, fields: Set | null, hidden }. Only non-default values are reported.
// Every property read crosses into the engine, so a field that was not asked for is never read, and values
// needed twice (parent layout mode, strokes, children) are read once and passed along.
async function specOf(n, depth, run, parentMode) {
  const want = (k) => !run.fields || run.fields.has(k);
  const type = n.type;
  const s = run.fields && !run.fields.has('width') ? { id: n.id, name: n.name, type } : box(n);
  const visible = n.visible !== false;
  if (!visible) s.visible = false;
  const isText = type === 'TEXT';
  const mode = !isText && (want('layout') || want('sizing') || want('constraints') || want('cell')) && 'layoutMode' in n ? n.layoutMode : 'NONE';
  const inAuto = parentMode !== 'NONE';
  const absolute = inAuto && want('absolute') && n.layoutPositioning === 'ABSOLUTE';
  if (absolute) s.absolute = true;
  if (want('opacity') && 'opacity' in n) { const o = n.opacity; if (o < 1) s.opacity = round2(o); }
  if (want('rotation') && 'rotation' in n) { const r = n.rotation; if (r) s.rotation = round2(r); }
  if (want('blendMode') && 'blendMode' in n) { const b = n.blendMode; if (b !== 'PASS_THROUGH' && b !== 'NORMAL') s.blendMode = b; }
  if (want('fills') && 'fills' in n) { const f = paintsOut(n.fills); if (f.length) s.fills = f; }
  if (want('strokes') && 'strokes' in n) {
    const strokes = n.strokes;
    if (strokes.length) {
      const weight = n.strokeWeight, dash = n.dashPattern;
      s.strokes = paintsOut(strokes);
      s.strokeWeight = weight === figma.mixed ? [n.strokeTopWeight, n.strokeRightWeight, n.strokeBottomWeight, n.strokeLeftWeight] : weight;
      s.strokeAlign = n.strokeAlign;
      if (dash && dash.length) s.dash = dash;
    }
  }
  if (want('radius') && !isText && 'cornerRadius' in n) {
    const r = n.cornerRadius;
    if (r === figma.mixed) s.radius = [n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius];
    else if (r) s.radius = [r, r, r, r];
  }
  if (want('effects') && 'effects' in n) { const e = n.effects; if (e.length) s.effects = effectsOut(e); }
  if (want('clips') && !isText && n.clipsContent) s.clips = true;
  if (want('layout') && mode !== 'NONE') s.layout = layoutOut(n, mode);
  if (want('sizing') && inAuto && 'layoutSizingHorizontal' in n) s.sizing = [n.layoutSizingHorizontal, n.layoutSizingVertical];
  if (want('cell') && parentMode === 'GRID' && 'gridRowAnchorIndex' in n) s.cell = { row: n.gridRowAnchorIndex, column: n.gridColumnAnchorIndex, rowSpan: n.gridRowSpan, columnSpan: n.gridColumnSpan };
  if (want('constraints') && (!inAuto || absolute) && 'constraints' in n) { const c = n.constraints; if (c.horizontal !== 'MIN' || c.vertical !== 'MIN') s.constraints = [c.horizontal, c.vertical]; }
  // min/max size only exists on auto-layout frames and their children
  if (want('sizing') && (inAuto || mode !== 'NONE')) for (const k of ['minWidth', 'maxWidth', 'minHeight', 'maxHeight']) { const v = n[k]; if (isSet(v)) s[k] = v; }
  if (want('text') && isText) s.text = textOut(n);

  const pending = [];
  if (want('bound')) {
    const bound = n.boundVariables;
    if (bound && Object.keys(bound).length) pending.push(boundNames(bound, run.look).then((b) => { if (Object.keys(b).length) s.bound = b; }));
  }
  if (want('styles')) for (const [key, kind] of STYLE_KEYS) {
    if (!(key in n)) continue;
    const id = n[key];
    if (typeof id === 'string' && id) pending.push(run.look.style(id).then((name) => { (s.styles = s.styles || {})[kind] = name; }));
  }
  if (type === 'INSTANCE') {
    s.instance = true;
    if (want('mainComponent')) pending.push(n.getMainComponentAsync().then((m) => {
      if (m) s.mainComponent = { id: m.id, name: m.name, set: m.parent && m.parent.type === 'COMPONENT_SET' ? m.parent.name : null };
    }));
    // a component set with conflicting variants throws here; the rest of the node is still readable
    if (want('props')) try { const p = Object.entries(n.componentProperties); if (p.length) s.props = Object.fromEntries(p.map(([k, v]) => [k, v.value])); } catch (e) { s.propsError = String(e && e.message || e).slice(0, 160); }
  }
  if (type === 'COMPONENT') s.component = true;
  if ('children' in n) {
    const all = n.children;
    const open = depth !== 0 && (visible || run.hidden);
    const kids = open ? all.slice(0, Math.max(0, run.left)) : [];
    run.left -= kids.length;
    if (kids.length < all.length) { s.childCount = all.length; if (open) run.truncated = true; }
    if (kids.length) pending.push(Promise.all(kids.map((c) => specOf(c, depth - 1, run, mode))).then((list) => { s.children = list; }));
  }
  if (pending.length) await Promise.all(pending);
  return s;
}
const STYLE_KEYS = [['fillStyleId', 'fill'], ['strokeStyleId', 'stroke'], ['effectStyleId', 'effect'], ['textStyleId', 'text']];

// node tree; depth -1 = full. { id } → one tree, { ids } → { nodes: [...] }.
// fields: read only these keys (id, name, type are always there; "width" adds x y width height).
// maxNodes caps the reply (default 300, about what one tool reply can carry); a cut node reports childCount.
// Children of hidden nodes are left out unless hidden: true.
H.register('spec', async (a) => {
  const ids = a.ids || [a.id];
  const run = { look: nameLookup(), left: a.maxNodes || 300, truncated: false, fields: a.fields ? new Set(a.fields) : null, hidden: !!a.hidden };
  const out = [];
  for (const id of ids) {
    const n = await ctx.node(id);
    out.push(await specOf(n, a.depth == null ? -1 : a.depth, run, n.parent && 'layoutMode' in n.parent ? n.parent.layoutMode : 'NONE'));
  }
  if (a.ids) return { nodes: out, truncated: run.truncated || undefined };
  if (run.truncated) out[0].truncated = true;
  return out[0];
});

H.register('select', async (a) => {
  const ids = [].concat(a.ids || a.id || []);
  if (!ids.length) ctx.fail('INVALID_INPUT', 'ids required');
  const nodes = [];
  for (const id of ids) nodes.push(await ctx.node(id));
  const p = ctx.pageOf(nodes[0]);
  if (p !== figma.currentPage) await figma.setCurrentPageAsync(p);
  p.selection = nodes.filter((n) => ctx.pageOf(n) === p);
  if (a.zoom !== false) figma.viewport.scrollAndZoomIntoView(p.selection);
  return { page: p.name, selected: p.selection.map((n) => ({ id: n.id, name: n.name })) };
});

H.register('selection', async () => figma.currentPage.selection.map(box));

async function shoot(id, a, defaultMaxSide) {
  const n = await ctx.node(id);
  const maxSide = a.maxSide || defaultMaxSide;
  let scale = a.scale || 1;
  const longest = Math.max(n.width, n.height) * scale;
  if (longest > maxSide) scale = maxSide / Math.max(n.width, n.height);
  const bytes = await n.exportAsync({ format: a.format === 'JPG' ? 'JPG' : 'PNG', constraint: { type: 'SCALE', value: scale } });
  return { id: n.id, name: n.name, scale, format: a.format === 'JPG' ? 'JPG' : 'PNG', base64: figma.base64Encode(bytes) };
}
// PNG/JPG export as base64; scale default 1, clamps to 4096px longest side unless maxSide given
H.register('screenshot', (a) => shoot(a.id, a, 4096));
// several nodes in one call (longest side 1600 by default); one bad id does not lose the others
H.register('screenshots', async (a) => {
  if (!Array.isArray(a.ids) || !a.ids.length) ctx.fail('INVALID_INPUT', 'ids: array required');
  const shots = await ctx.pool(a.ids, 4, async (id) => { await ctx.checkpoint(); return shoot(id, a, 1600); });
  return { shots: shots.map((r, i) => (r.ok ? r.data : { id: a.ids[i], error: r.error })) };
});

// quality audit for frames: fonts, unbound raw colors, text overflowing its parent box
H.register('audit', async (a) => {
  let frames;
  if (a.ids) { frames = []; for (const id of a.ids) frames.push(await ctx.node(id)); }
  else { const p = await ctx.page(a.page); frames = p.children.filter((n) => !a.name || new RegExp(a.name).test(n.name)); }
  const rows = [];
  let i = 0;
  for (const f of frames) {
    ctx.progress(++i, frames.length, f.name);
    await ctx.checkpoint();
    const fonts = {};
    let texts = 0, raw = 0, bound = 0, overflow = 0;
    const samples = [];
    const nodes = 'findAll' in f ? [f, ...f.findAll(() => true)] : [f];
    for (const n of nodes) {
      if ('fills' in n && n.fills !== figma.mixed) for (const p of n.fills) {
        if (p.type !== 'SOLID' || p.visible === false) continue;
        if (p.boundVariables && p.boundVariables.color) bound++; else { raw++; if (samples.length < 5) samples.push({ id: n.id, name: n.name, hex: ctx.hexOf(p.color) }); }
      }
      if (n.type !== 'TEXT') continue;
      texts++;
      if (n.characters.length) for (const fn of n.getRangeAllFontNames(0, n.characters.length)) fonts[fn.family] = (fonts[fn.family] || 0) + 1;
      const p = n.parent;
      if (p && p.type !== 'PAGE' && (n.width > p.width + 1 || n.height > p.height + 1)) overflow++;
    }
    rows.push({ id: f.id, name: f.name, texts, fonts, boundColors: bound, rawColors: raw, rawSamples: samples, textOverflow: overflow });
  }
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  return { frames: rows.length, texts: sum('texts'), rawColors: sum('rawColors'), textOverflow: sum('textOverflow'), rows };
});
