// Turn the properties in states.json into named states. The default set covers
// every pair of values at least once, "full" every combination of a surface.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const catalog = JSON.parse(readFileSync(new URL('./states.json', import.meta.url), 'utf8'));

function every(axes) {
  return Object.entries(axes).reduce(
    (rows, [name, values]) => rows.flatMap((row) => values.map((v) => ({ ...row, [name]: v }))),
    [{}],
  );
}

// Greedy pairwise cover. The order of the axes and values decides ties, so
// the same catalog always gives the same states.
export function pairs(axes) {
  const names = Object.keys(axes);
  const left = new Map();
  const key = (a, x, b, y) => a + '=' + x + '&' + b + '=' + y;
  for (let i = 0; i < names.length; i++)
    for (let j = i + 1; j < names.length; j++)
      for (const x of axes[names[i]])
        for (const y of axes[names[j]]) left.set(key(names[i], x, names[j], y), [i, x, j, y]);
  const rows = [];
  while (left.size) {
    const [i, x, j, y] = left.values().next().value;
    const row = { [names[i]]: x, [names[j]]: y };
    names.forEach((name, at) => {
      if (name in row) return;
      let best = [-1, axes[name][0]];
      for (const value of axes[name]) {
        let gain = 0;
        names.forEach((other, index) => {
          if (!(other in row)) return;
          const k =
            index < at ? key(other, row[other], name, value) : key(name, value, other, row[other]);
          if (left.has(k)) gain++;
        });
        if (gain > best[0]) best = [gain, value];
      }
      row[name] = best[1];
    });
    for (let a = 0; a < names.length; a++)
      for (let b = a + 1; b < names.length; b++)
        left.delete(key(names[a], row[names[a]], names[b], row[names[b]]));
    rows.push(Object.fromEntries(names.map((n) => [n, row[n]])));
  }
  return rows;
}

const short = (state) =>
  Object.entries(state)
    .map(([k, v]) =>
      k === 'width' ? 'w' + v : k === 'height' ? 'h' + v : k === 'theme' ? v : k + '-' + v,
    )
    .join('_');

export function states({
  surfaces = Object.keys(catalog.surfaces),
  full = false,
  web = false,
} = {}) {
  return surfaces.flatMap((surface) => {
    const entry = catalog.surfaces[surface];
    if (!entry) throw new Error('Unknown surface ' + surface);
    if (web && !entry.web) return [];
    const axes = web ? { ...entry.web, ...catalog.web } : { ...entry.axes, ...catalog.common };
    // A state for both apps gives the axes that only the desktop has their first value.
    const rest = web
      ? Object.fromEntries(Object.entries(entry.axes).map(([k, v]) => [k, v[0]]))
      : {};
    return (full ? every(axes) : pairs(axes)).map((row) => ({
      name: (web ? 'both' : 'native') + '_' + surface + '_' + short(row),
      surface,
      ...rest,
      ...row,
    }));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const surfaces = args.filter((a) => !a.startsWith('--'));
  const options = { ...(surfaces.length ? { surfaces } : {}), full: args.includes('--full') };
  const list = [...states(options), ...states({ ...options, web: true })];
  if (args.includes('--count')) {
    const count = {};
    for (const s of list)
      count[s.name.split('_').slice(0, 2).join(' ')] =
        (count[s.name.split('_').slice(0, 2).join(' ')] ?? 0) + 1;
    console.log(count, list.length);
  } else console.log(JSON.stringify(list));
}
