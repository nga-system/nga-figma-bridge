// batch with references: an op can use a value returned by an earlier op, so create → style → fill
// fits in one call. "$0.id" = field id of op 0's result, "$card.id" = result of the op with as:"card".
// Overrides the built-in batch from core.js, which stays as the fallback when a hot reload fails.
// args: { ops: [{ cmd, args, as? }], stopOnError? }

// the path must start with a letter so text such as "$5.00" is left alone
const REF = /^\$(\w+)((?:\.[A-Za-z_]\w*|\[\d+\])+)$/;

function resolveRefs(value, results, names) {
  if (typeof value === 'string') {
    const m = REF.exec(value);
    if (!m) return value;
    const index = /^\d+$/.test(m[1]) ? Number(m[1]) : names[m[1]];
    const source = index === undefined ? undefined : results[index];
    if (!source) ctx.fail('INVALID_INPUT', `${value}: no earlier op with that index or name`);
    if (!source.ok) ctx.fail('INVALID_INPUT', `${value}: op ${index} failed`);
    let v = source.data;
    for (const key of m[2].match(/[A-Za-z_]\w*|\d+/g)) v = v == null ? undefined : v[key];
    if (v === undefined) ctx.fail('INVALID_INPUT', `${value}: not in the result of op ${index}`);
    return v;
  }
  if (Array.isArray(value)) return value.map((x) => resolveRefs(x, results, names));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, x]) => [k, resolveRefs(x, results, names)]));
  return value;
}

H.register('batch', async (a) => {
  if (!Array.isArray(a.ops)) ctx.fail('INVALID_INPUT', 'ops: array of {cmd,args} required');
  const results = [];
  const names = {};
  // a stopped batch cannot return its results, so the error names what is already in the file
  const applied = () => {
    const ids = results.flatMap((r, i) => (r.ok && r.data && r.data.id ? [`$${i}=${r.data.id}`] : []));
    return `${results.length} of ${a.ops.length} ops ran and stay applied${ids.length ? ` (${ids.join(' ').slice(0, 1500)})` : ''}`;
  };
  for (const [i, op] of a.ops.entries()) {
    if (i % 10 === 0) ctx.progress(i, a.ops.length, op && op.cmd);
    await ctx.checkpoint(applied());
    try { results.push({ ok: true, data: await ctx.call(op.cmd, resolveRefs(op.args || {}, results, names)) }); }
    catch (e) {
      if (e && e.code === 'CANCELLED') ctx.fail('CANCELLED', `op ${i} (${op.cmd}): ${e.message}; ${applied()}`);
      results.push({ ok: false, error: { code: (e && e.code) || 'INTERNAL', message: String((e && e.message) || e).slice(0, 2000) } });
    }
    if (op && op.as) names[op.as] = i;
    if (!results[i].ok && a.stopOnError) break;
  }
  return { results, failed: results.filter((r) => !r.ok).length };
});
