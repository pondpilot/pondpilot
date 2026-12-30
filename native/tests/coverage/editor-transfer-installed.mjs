import { isDeepStrictEqual as equal } from 'node:util';
import { web } from './editor-library-installed.mjs';
import { check, sha256 } from './source.mjs';

const scripts = [
  { name: 'Total', content: 'SELECT sum(amount) AS total FROM data' },
  {
    name: 'Joined',
    content:
      'SELECT s.amount, d.city FROM data AS s INNER JOIN catalogue.main.locations AS d ON s.id = d.id ORDER BY s.id',
  },
];

export function transferArchive() {
  const files = scripts.map(({ name, content }) => ({
    name: name + '.sql',
    bytes: Buffer.from(content).toString('base64'),
  }));
  const exported = web({ files, export: true });
  check(
    equal(exported.scripts, scripts),
    'The disposable web workspace does not contain the two saved queries',
  );
  return exported.archive;
}

export function transferInputs({ click, edit, frame, focus }) {
  const path = (name, answer = 'Open', extra = {}) => ({
    op: 'transfer',
    name,
    answer,
    settle: 510,
    ...extra,
  });
  const tab = (name) => click(name, { name, flush: 'tab', settle: 360 });
  const bind = [
    click('Set data  ▾', { wait: 'Source for the data alias' }),
    click('sales', { wait: 'data  ·  sales  ▾', settle: 450 }),
  ];
  return {
    'library.transfer': edit(
      {},
      click('Get started', { wait: 'Start data analysis with quick actions' }),
      path('queries.zip', 'Open', { frame: 'imported.png' }),
      path('sales.csv', 'Cancel', { frame: 'cancelled.png' }),
      path('sales.csv'),
      tab('Joined'),
      ...bind,
      focus('ctrl+Home', { frame: 'partial.png' }),
      tab('Total'),
      ...bind,
      path('catalogue.duckdb'),
      tab('Joined'),
      focus('ctrl+Home', { frame: 'ready.png' }),
      { op: 'run', target: 'Run all', ...frame },
    ),
  };
}

export function transferScenarios({ active, shows, receipt, versions }) {
  return {
    'library.transfer': (events) => {
      const [open, , imported, cancelled, sales, , , , partial, , , , db, , ready, run, exit] =
        events;
      const { originals, copies, zip, archive } = open.transfer;
      const digest = sha256(Buffer.from(zip, 'base64'));
      const files = web({ archive: zip }).scripts;
      check(
        equal(files, scripts) && digest === archive && exit.transfer.archive === archive,
        'The transferred ZIP did not contain exactly the web scripts',
      );
      check(
        equal(copies, originals) &&
          equal(originals, exit.transfer.originals) &&
          equal(copies, exit.transfer.copies) &&
          originals['sales.csv'] === sha256('id,amount\n2,91\n1,17\n3,5\n') &&
          /^[a-f0-9]{64}$/.test(originals['catalogue.duckdb']) &&
          exit.transfer.profile === false,
        'A web source, approved copy or browser profile changed or was inspected',
      );
      const hint = (event, what) =>
        shows(event, 'Unresolved sources    ' + what + '    Add data or choose a source');
      check(
        imported.dialog === 'Import SQL or ZIP' &&
          imported.answer === 'Open' &&
          active(imported).name === 'Joined' &&
          imported.state.tabs.length === 2 &&
          imported.state.sources.length === 0 &&
          hint(imported, 'data, catalogue.main.locations'),
        'Missing scripts, unresolved aliases or premature source registration',
      );
      check(
        cancelled.dialog === 'Open by path' &&
          cancelled.answer === 'Cancel' &&
          equal(cancelled.denied, []) &&
          hint(cancelled, 'data, catalogue.main.locations') &&
          cancelled.state.sources.length === 0 &&
          cancelled.path === sales.path,
        'The denied file was read, registered or no longer identified as missing',
      );
      const csv = ['sales', sales.path],
        warehouse = ['catalogue', db.path];
      check(
        sales.dialog === 'Open by path' &&
          sales.answer === 'Open' &&
          db.dialog === 'Open by path' &&
          db.answer === 'Open' &&
          sales.path.endsWith('/unapproved/sales.csv') &&
          db.path.endsWith('/unapproved/catalogue.duckdb') &&
          equal(sales.state.sources, [csv]) &&
          equal(partial.state.sources, [csv]) &&
          hint(partial, 'catalogue.main.locations') &&
          equal(db.state.sources, [csv, warehouse]) &&
          equal(ready.state.sources, [csv, warehouse]) &&
          !ready.view.some((n) => n.startsWith('Unresolved sources')) &&
          shows(ready, 'data  ·  sales  ▾'),
        'User approvals did not resolve exactly the selected source and database',
      );
      for (const e of events.slice(2)) {
        const transferred = e.state.tabs.filter((t) => t.kind === 'script');
        check(
          equal(
            transferred.map((t) => ({ name: t.name, content: t.sql })),
            scripts,
          ) && transferred.every((t) => !t.withheld),
          'A transferred query or session-only marker changed unexpectedly',
        );
        if (e.ns >= ready.ns)
          check(
            transferred.every((t) => t.binding === 'sales'),
            'The transferred scripts no longer share the CSV alias',
          );
        for (const t of transferred)
          if (e.ns < run.ns || t.name !== 'Joined') {
            check(
              !t.headers.length && !t.rows.length && !t.versions.length,
              'A transferred query was run before the explicit action',
            );
          }
      }
      check(
        [run, exit].every(
          (e) =>
            active(e).name === 'Joined' &&
            equal(active(e).headers, ['amount', 'city']) &&
            equal(active(e).rows, [
              ['17', 'Zürich'],
              ['91', 'London'],
            ]) &&
            versions(active(e), ['run', scripts[1].content]),
        ) && shows(run, '17', '91', 'London', 'Zürich'),
        'Incorrect saved or visible join results',
      );
      return receipt(
        'The web exporter produced a two-query ZIP with SHA-256 ' +
          digest +
          '. The first file prompt was declined without opening either source.',
        'Both scripts were explicitly bound to the CSV. One manual join returned 17 in Zürich and 91 in London. Source and archive hashes remained unchanged.',
      );
    },
  };
}
