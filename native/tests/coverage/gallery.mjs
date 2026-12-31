import { check, coverage, read, sameSet, tsv, unique } from './source.mjs';

const web = 'native/gallery/web.json';

// A gallery scene is a supporting visual reference, never a replacement for
// running a native procedure. Many scenes stop before committing an operation.
export function galleryScenes(
  contracts = JSON.parse(read(web)),
  routes = tsv(coverage + 'gallery.tsv', 'scene cases'),
) {
  const index = unique(routes, 'scene', 'gallery scene');
  sameSet(new Set(Object.keys(contracts)), new Set(index.keys()), 'Gallery scene mappings');
  return Object.entries(contracts).map(([scene, contract]) => {
    const { controls, trace, evidence } = contract;
    for (const values of [controls, trace]) {
      check(
        Array.isArray(values) &&
          values.length &&
          values.every((value) => typeof value === 'string' && value.trim()),
        'Missing gallery controls or trace for ' + scene,
      );
    }
    check(
      new Set(controls).size === controls.length &&
        evidence &&
        typeof evidence === 'object' &&
        !Array.isArray(evidence),
      'Invalid gallery scene ' + scene,
    );
    return {
      scene,
      source: web,
      controls,
      trace,
      expected: evidence,
      cases: index.get(scene).cases.split(' '),
    };
  });
}

export function galleryLinks(scenes, cases) {
  const links = new Map();
  for (const { scene, cases: ids } of scenes) {
    check(
      ids.length && new Set(ids).size === ids.length,
      'Missing or duplicate gallery mapping ' + scene,
    );
    for (const id of ids) {
      check(cases.has(id), 'Unmapped gallery case ' + scene + ' → ' + id);
      if (!links.has(id)) links.set(id, []);
      links.get(id).push(scene);
    }
  }
  return links;
}
