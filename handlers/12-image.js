// image: put image files into Figma without sending their bytes through exec.
// The hub serves the file, the plugin UI fetches it, and only a short path travels in the command.
// args: { images: [{ url | base64, id?, parent?, page?, x?, y?, width?, height?, name?, scaleMode? }] }
//   id → fill that node · parent or page → new rectangle · neither → only register the image and return its hash

H.register('image', async (a) => {
  if (!Array.isArray(a.images) || !a.images.length) ctx.fail('INVALID_INPUT', 'images: array required');
  const loads = new Map(); // the same file used twice is fetched once
  const load = (item) => {
    if (!item.url && !item.base64) ctx.fail('INVALID_INPUT', 'url or base64 required');
    const read = async () => {
      const bytes = item.base64 ? figma.base64Decode(item.base64) : await ctx.ui('fetch', { url: item.url });
      let image;
      try { image = figma.createImage(bytes); }
      catch (e) { ctx.fail('INVALID_INPUT', `${String((e && e.message) || e)} (PNG, JPG or GIF, up to 4096px per side)`); }
      return { hash: image.hash, size: await image.getSizeAsync() };
    };
    if (!item.url) return read();
    if (!loads.has(item.url)) loads.set(item.url, read());
    return loads.get(item.url);
  };
  let done = 0;
  const loaded = await ctx.pool(a.images, 4, async (item) => {
    // resolve the target first: a protected page must refuse before anything is loaded
    const target = item.id ? await ctx.writable(item.id) : null;
    if (target && !('fills' in target)) ctx.fail('INVALID_INPUT', `${target.type} has no fills`);
    const parent = target ? null : item.parent ? await ctx.writable(item.parent) : item.page ? await ctx.page(item.page) : null;
    if (parent) ctx.assertWritable(parent);
    await ctx.checkpoint('no image was placed');
    const image = await load(item);
    ctx.progress(++done, a.images.length, 'image');
    return { target, parent, image };
  });
  // place one at a time so children keep the order of the images array
  const results = await ctx.pool(a.images, 1, async (item, i) => {
    if (!loaded[i].ok) ctx.fail(loaded[i].error.code, loaded[i].error.message);
    const { target, parent, image: { hash, size } } = loaded[i].data;
    const out = { hash, width: size.width, height: size.height };
    const paint = { type: 'IMAGE', imageHash: hash, scaleMode: item.scaleMode || 'FILL' };
    if (target) { target.fills = [paint]; return Object.assign(out, { id: target.id }); }
    if (!parent) return out;
    const n = figma.createRectangle();
    parent.appendChild(n);
    // one given side keeps the image's ratio
    const w = item.width || (item.height ? item.height * size.width / size.height : size.width);
    n.resize(w, item.height || w * size.height / size.width);
    n.fills = [paint];
    n.name = item.name || 'Image';
    if (item.x != null) n.x = item.x;
    if (item.y != null) n.y = item.y;
    return Object.assign(out, { id: n.id });
  });
  return { results, failed: results.filter((r) => !r.ok).length };
});
