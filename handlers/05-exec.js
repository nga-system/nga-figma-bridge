// exec with a dynamic-page guard + async helpers.
// The plugin runs with documentAccess "dynamic-page". In that mode Figma throws on the
// old synchronous APIs (node.mainComponent, figma.getNodeById, ...) and also shows a red
// "Plugin error" toast to the user even when the script catches the error. So exec checks
// the code first and refuses those calls before anything reaches the Figma API.
// Overrides the built-in exec from core.js; core's copy stays as the fallback when a hot reload fails.

const SYNC_APIS = [
  [/\.mainComponent\b(?!\s*=[^=])/, 'node.mainComponent', 'await node.getMainComponentAsync()  (or await ctx.mainOf(node))'],
  [/\.instances\b(?!\s*=[^=])/, 'component.instances', 'await component.getInstancesAsync()  (or await ctx.instancesOf(component))'],
  [/figma\.getNodeById\s*\(/, 'figma.getNodeById()', 'await figma.getNodeByIdAsync(id)'],
  [/figma\.getStyleById\s*\(/, 'figma.getStyleById()', 'await figma.getStyleByIdAsync(id)'],
  [/figma\.getLocal(Paint|Text|Effect|Grid)Styles\s*\(/, 'figma.getLocal*Styles()', 'await figma.getLocal*StylesAsync()'],
  [/figma\.variables\.getVariableById\s*\(/, 'figma.variables.getVariableById()', 'await figma.variables.getVariableByIdAsync(id)'],
  [/figma\.variables\.getVariableCollectionById\s*\(/, 'figma.variables.getVariableCollectionById()', 'await figma.variables.getVariableCollectionByIdAsync(id)'],
  [/figma\.variables\.getLocalVariables\s*\(/, 'figma.variables.getLocalVariables()', 'await figma.variables.getLocalVariablesAsync()'],
  [/figma\.variables\.getLocalVariableCollections\s*\(/, 'figma.variables.getLocalVariableCollections()', 'await figma.variables.getLocalVariableCollectionsAsync()'],
  [/figma\.currentPage\s*=[^=]/, 'figma.currentPage = page', 'await figma.setCurrentPageAsync(page)'],
  [/\.(fill|stroke|effect|grid|text)StyleId\s*=[^=]/, 'node.*StyleId = id', 'await node.set*StyleIdAsync(id)'],
  [/\.backgroundStyleId\s*=[^=]/, 'node.backgroundStyleId = id', 'await node.setFillStyleIdAsync(id)'],
];

// drop comments and string/template literal bodies so text that only mentions an API does not trip the check
function stripCode(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '""');
}

function lintExec(code) {
  const body = stripCode(code);
  const hits = [];
  for (const [re, api, use] of SYNC_APIS) {
    const m = re.exec(body);
    if (!m) continue;
    const line = body.slice(0, m.index).split('\n').length;
    hits.push(`line ${line}: ${api} → ${use}`);
  }
  return hits;
}
ctx.lintExec = lintExec;

ctx.mainOf = async (node) => (node && node.type === 'INSTANCE' ? await node.getMainComponentAsync() : null);
ctx.instancesOf = async (comp) => (comp && comp.type === 'COMPONENT' ? await comp.getInstancesAsync() : []);

H.register('exec', async (a) => {
  if (typeof a.code !== 'string') ctx.fail('INVALID_INPUT', 'code: string required (async function body)');
  if (a.lint !== false) {
    const hits = lintExec(a.code);
    if (hits.length) ctx.fail('INVALID_INPUT', 'exec refused: synchronous Figma API is blocked under documentAccess "dynamic-page" (Figma would show a "Plugin error" toast). Use the async form:\n' + hits.join('\n') + '\nPass lint:false only if the match is a false positive.');
  }
  let fn;
  try { fn = new Function('figma', 'ctx', 'args', `return (async () => {\n${a.code}\n})();`); }
  catch (e) { ctx.fail('EXEC_UNSUPPORTED', 'this Figma sandbox does not allow new Function: ' + (e && e.message || e)); }
  try { return await fn(figma, ctx, a.args || {}); }
  catch (e) {
    const msg = String((e && e.message) || e);
    if (/documentAccess: dynamic-page/.test(msg)) ctx.fail('INVALID_INPUT', msg + ' — use the *Async API (see exec lint list)');
    throw e;
  }
});
