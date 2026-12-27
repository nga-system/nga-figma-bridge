// Guarded property writes that used to need exec: set, text.create, style.apply, instance.props.

// order matters: positioning before constraints, sizing after min/max
const SETTABLE = ['visible', 'locked', 'opacity', 'rotation', 'blendMode', 'clipsContent',
  'strokeWeight', 'strokeTopWeight', 'strokeRightWeight', 'strokeBottomWeight', 'strokeLeftWeight', 'strokeAlign', 'dashPattern',
  'layoutPositioning', 'constraints', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'layoutSizingHorizontal', 'layoutSizingVertical', 'layoutGrow', 'layoutAlign', 'counterAxisSpacing', 'counterAxisAlignContent',
  'textAlignVertical', 'textCase', 'textDecoration', 'textTruncation', 'maxLines', 'textWrapStyle', 'paragraphSpacing', 'effects'];

function rgba(hex) {
  const h = hex.replace('#', '');
  return Object.assign(ctx.rgb(hex), { a: h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1 });
}
// effects accept a hex string ("#00000040") as color; the rest is Figma's Effect shape
const effectIn = (e) => {
  if (!/SHADOW$/.test(e.type)) return Object.assign({ visible: true }, e);
  return Object.assign({ visible: true, blendMode: 'NORMAL', offset: { x: 0, y: 0 }, radius: 0, spread: 0 }, e, { color: typeof e.color === 'string' ? rgba(e.color) : e.color || rgba('#00000040') });
};

// { id | ids, props: { opacity, layoutSizingHorizontal, effects, ... } }
H.register('set', async (a) => {
  const props = a.props || {};
  const unknown = Object.keys(props).filter((k) => !SETTABLE.includes(k));
  if (unknown.length) ctx.fail('INVALID_INPUT', `not settable: ${unknown.join(', ')} (allowed: ${SETTABLE.join(' ')})`);
  const keys = SETTABLE.filter((k) => k in props);
  if (!keys.length) ctx.fail('INVALID_INPUT', 'props required');
  const nodes = [];
  for (const id of a.ids || [a.id]) nodes.push(await ctx.writable(id));
  for (const n of nodes) {
    const missing = keys.filter((k) => !(k in n));
    if (missing.length) ctx.fail('INVALID_INPUT', `${n.type} ${n.id} has no ${missing.join(', ')}`);
  }
  for (const n of nodes) {
    if (n.type === 'TEXT') await ctx.loadFonts(n);
    for (const k of keys) {
      try { n[k] = k === 'effects' ? props.effects.map(effectIn) : props[k]; }
      catch (e) { ctx.fail('INVALID_INPUT', `${n.id} ${k}: ${String((e && e.message) || e)}`); }
    }
  }
  return { ids: nodes.map((n) => n.id), set: keys };
});

// { parent | page, x?, y?, name?, chars, ...same options as text }
H.register('text.create', async (a) => {
  const parent = a.parent ? await ctx.writable(a.parent) : await ctx.page(a.page);
  ctx.assertWritable(parent);
  if (!('appendChild' in parent)) ctx.fail('INVALID_INPUT', `${parent.type} cannot hold children`);
  const n = figma.createText();
  try {
    parent.appendChild(n);
    await ctx.call('text', Object.assign({}, a, { id: n.id }));
    if (a.name) n.name = a.name;
    if (a.x != null) n.x = a.x;
    if (a.y != null) n.y = a.y;
  } catch (e) { n.remove(); throw e; }
  return { id: n.id, width: n.width, height: n.height };
});

const STYLES = {
  text: ['getLocalTextStylesAsync', 'setTextStyleIdAsync'],
  fill: ['getLocalPaintStylesAsync', 'setFillStyleIdAsync'],
  stroke: ['getLocalPaintStylesAsync', 'setStrokeStyleIdAsync'],
  effect: ['getLocalEffectStylesAsync', 'setEffectStyleIdAsync'],
};
// { id | ids, kind: text|fill|stroke|effect, style: name or id }
H.register('style.apply', async (a) => {
  const spec = STYLES[a.kind];
  if (!spec) ctx.fail('INVALID_INPUT', `kind must be one of ${Object.keys(STYLES).join(', ')}`);
  const style = (await figma[spec[0]]()).find((s) => s.name === a.style || s.id === a.style) || (/^S:/.test(a.style || '') ? await figma.getStyleByIdAsync(a.style) : null);
  if (!style) ctx.fail('NOT_FOUND', `${a.kind} style not found: ${a.style}`);
  const ids = a.ids || [a.id];
  for (const id of ids) {
    const n = await ctx.writable(id);
    if (!(spec[1] in n)) ctx.fail('INVALID_INPUT', `${n.type} takes no ${a.kind} style`);
    if (a.kind === 'text') { await ctx.loadFonts(n); await figma.loadFontAsync(style.fontName); }
    await n[spec[1]](style.id);
  }
  return { ids, style: { id: style.id, name: style.name } };
});

// { id, props: { "Label": "Save", "Size": "Large" } } — property names work with or without the "#12:3" suffix
H.register('instance.props', async (a) => {
  const n = await ctx.writable(a.id);
  if (n.type !== 'INSTANCE') ctx.fail('INVALID_INPUT', 'not an INSTANCE');
  const known = Object.keys(n.componentProperties);
  const next = {};
  for (const [name, value] of Object.entries(a.props || {})) {
    const hits = known.includes(name) ? [name] : known.filter((k) => k.split('#')[0] === name);
    if (hits.length !== 1) ctx.fail('INVALID_INPUT', `property "${name}" ${hits.length ? 'is ambiguous' : 'not found'}; available: ${known.join(', ')}`);
    next[hits[0]] = value;
  }
  n.setProperties(next);
  return { id: n.id, set: Object.keys(next) };
});
