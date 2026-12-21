// What the "overview" view knows about a folder. The view itself: folder shapes placed by who imports whom, each file
// one column; a folder stays closed until it is big enough on screen, and code fades in as it becomes readable.

export const HUES = [212, 262, 172, 32, 338, 98, 190, 292, 14, 140]; // folder colours

const START = /^(main|index|app|server|cli)\.(m?[jt]sx?|py|go|rs)$/i;

// files under a folder that nothing imports but that import others, and are named like a way in
export function startFiles(d, linked, count = 2) {
  const found = [];
  (function walk(n, depth) {
    for (const c of n.children) {
      if (!c.vis) continue;
      if (c.type === 'dir') walk(c, depth + 1);
      else if ((START.test(c.name) || /(^|\/)bin\//.test(c.path)) && linked(c.fi)) found.push({ n: c, depth });
    }
  })(d, 0);
  return found.sort((a, b) => a.depth - b.depth).slice(0, count).map((f) => f.n);
}

export const fileCount = (n) => (n.type === 'file' ? 1 : n.children.reduce((s, c) => s + (c.vis ? fileCount(c) : 0), 0));
