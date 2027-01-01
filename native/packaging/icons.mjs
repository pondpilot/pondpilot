// Turn the Tabler icons of the web app into strokes for the Blood canvas.
// Run "node packaging/icons.mjs" from native/ after changing the list or the
// @tabler/icons-react version. With --check it only compares the result.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const native = resolve(import.meta.dirname, '..');
const library = join(native, '../node_modules/@tabler/icons-react');
export const output = join(native, 'app/icon_paths.blood');

// The name in Blood, and the one in Tabler where they differ.
const icons = {
  AlertCircle: '',
  AlertTriangle: '',
  ArrowDown: '',
  ArrowLeft: '',
  ArrowRight: '',
  ArrowUp: '',
  ArrowsDiff: '',
  ArrowsMaximize: '',
  ArrowsMinimize: '',
  ArrowsSort: '',
  Bolt: '',
  Books: '',
  Brackets: '',
  BrandBigquery: 'BrandGoogleBigQuery',
  BrandDatabricks: '',
  BrandMysql: '',
  BrandSnowflake: '',
  Bug: '',
  Calendar: '',
  ChartArea: '',
  ChartBar: '',
  ChartDots: 'ChartDots3',
  ChartLine: '',
  ChartPie: '',
  ChartStacked: 'ChartAreaLine',
  Check: '',
  ChevronDown: '',
  ChevronLeft: '',
  ChevronRight: '',
  Clipboard: '',
  Clock: '',
  Close: 'X',
  Cloud: '',
  Code: '',
  Compare: 'Scale',
  Copy: '',
  Database: '',
  DatabasePlus: '',
  Digits: 'Number123',
  Dots: 'DotsVertical',
  Download: '',
  Enter: 'CornerDownLeft',
  External: 'ExternalLink',
  File: '',
  FileCsv: 'FileTypeCsv',
  FileImport: '',
  FilePlus: '',
  FileXls: 'FileTypeXls',
  Filter: '',
  Folder: '',
  FolderPlus: '',
  Function: 'MathFunction',
  GitCompare: '',
  GitHub: 'BrandGithub',
  History: '',
  Horizontal: 'LayoutDistributeHorizontal',
  Json: '',
  Jump: 'ArrowBarRight',
  Key: '',
  Keyboard: '',
  Layers: 'LayersLinked',
  Letters: 'LetterCaseToggle',
  Link: '',
  List: '',
  ListCheck: '',
  Map: '',
  MapOff: '',
  Minus: '',
  Moon: 'SunMoon',
  Number: 'Number10',
  Pencil: '',
  Play: 'PlayerPlay',
  Plus: '',
  Question: 'QuestionMark',
  Refresh: '',
  RemoveTabs: 'LayoutGridRemove',
  Restore: '',
  Rows: 'LayoutRows',
  Save: 'DeviceFloppy',
  Schema: '',
  Search: '',
  Selector: '',
  Server: '',
  Settings: '',
  Share: '',
  SidebarClose: 'LayoutSidebarLeftCollapse',
  SidebarOpen: 'LayoutSidebarLeftExpand',
  Snowflake: '',
  Stack: 'Stack2',
  Table: '',
  TableAlias: '',
  Tag: '',
  Trash: '',
  Upload: '',
  Vertical: 'LayoutDistributeVertical',
  Wand: '',
};

const round = (n) => Math.round(n * 100) / 100;
const number = (n) => {
  const text = String(round(n) + 0);
  return text.includes('.') ? text : text + '.0';
};
const point = (values) => '(' + values.map(number).join(', ') + ')';

// SVG gives an arc by its two ends. Find the circle they lie on and split it
// into curves of at most 45 degrees. Scale an upright ellipse to a circle first.
function arc(from, [rx, ry, turn, large, sweep, x, y]) {
  if (turn) throw new Error('Rotated ellipses are not supported');
  const k = rx / ry;
  return circle([from[0], from[1] * k], [rx, large, sweep, x, y * k]).map((curve) =>
    curve.map((n, i) => (i % 2 ? n / k : n)),
  );
}

function circle([x0, y0], [radius, large, sweep, x1, y1]) {
  const dx = (x0 - x1) / 2;
  const dy = (y0 - y1) / 2;
  const half = Math.hypot(dx, dy);
  if (!half) return [];
  const r = Math.max(radius, half);
  const side = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, r * r - half * half));
  const cx = (x0 + x1) / 2 + (side * dy) / half;
  const cy = (y0 + y1) / 2 - (side * dx) / half;
  const from = Math.atan2(y0 - cy, x0 - cx);
  let turn = Math.atan2(y1 - cy, x1 - cx) - from;
  if (sweep && turn < 0) turn += 2 * Math.PI;
  if (!sweep && turn > 0) turn -= 2 * Math.PI;
  const count = Math.ceil(Math.abs(turn) / (Math.PI / 4) - 1e-6);
  const step = turn / count;
  const at = (angle, k = 1) => [cx + r * k * Math.cos(angle), cy + r * k * Math.sin(angle)];
  return Array.from({ length: count }, (_, i) => {
    const a = from + i * step;
    return [...at(a), ...at(a + step / 2, 1 / Math.cos(step / 2)), ...at(a + step)];
  });
}

function cubic(p) {
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const split = ([a, b, c, d], t) => {
    const [ab, bc, cd] = [mix(a, b, t), mix(b, c, t), mix(c, d, t)];
    const [abc, bcd] = [mix(ab, bc, t), mix(bc, cd, t)];
    const middle = mix(abc, bcd, t);
    return [
      [a, ab, abc, middle],
      [middle, bcd, cd, d],
    ];
  };
  return split(p, 0.5).map(([a, b, c, d]) => [
    ...a,
    ...[0, 1].map((i) => (3 * (b[i] + c[i]) - a[i] - d[i]) / 4),
    ...d,
  ]);
}

export function strokes(paths) {
  const lines = [];
  const curves = [];
  for (const d of paths) {
    const tokens = [...d.matchAll(/([a-zA-Z])|(-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?)/g)];
    let i = 0;
    let at = [0, 0];
    let start = at;
    let command = '';
    let last = null;
    let run = [];
    const flush = () => {
      if (run.length > 1) lines.push(run);
      run = [];
    };
    const line = (to) => {
      if (!run.length) run = [at];
      run.push(to);
      at = to;
    };
    const next = () => Number(tokens[i++][0]);
    // An arc may run its two flags together with the next number.
    const flag = () => {
      const text = tokens[i][0];
      if (text.length > 1) tokens[i] = [text.slice(1)];
      else i++;
      return Number(text[0]);
    };
    while (i < tokens.length) {
      if (/[a-zA-Z]/.test(tokens[i][0])) command = tokens[i++][0];
      const relative = command === command.toLowerCase();
      const base = relative ? at : [0, 0];
      const to = () => [base[0] + next(), base[1] + next()];
      let reflected = null;
      switch (command.toUpperCase()) {
        case 'M':
          flush();
          at = to();
          start = at;
          command = relative ? 'l' : 'L';
          break;
        case 'L':
          line(to());
          break;
        case 'H':
          line([base[0] + next(), at[1]]);
          break;
        case 'V':
          line([at[0], base[1] + next()]);
          break;
        case 'Z':
          if (Math.hypot(at[0] - start[0], at[1] - start[1]) > 1e-3) line(start);
          at = start;
          break;
        case 'A': {
          flush();
          const [rx, ry, turn] = [next(), next(), next()];
          const [large, sweep] = [flag(), flag()];
          const end = to();
          curves.push(...arc(at, [rx, ry, turn, large, sweep, ...end]));
          at = end;
          break;
        }
        case 'C':
        case 'S': {
          flush();
          const first =
            command.toUpperCase() === 'C'
              ? to()
              : last
                ? [2 * at[0] - last[0], 2 * at[1] - last[1]]
                : at;
          const second = to();
          const end = to();
          curves.push(...cubic([at, first, second, end]));
          reflected = second;
          at = end;
          break;
        }
        default:
          throw new Error('Unsupported SVG command ' + command + ' in ' + d);
      }
      last = reflected;
    }
    flush();
  }
  // Tabler draws a dot as a tiny line. The canvas needs some length to show it.
  const visible = lines.map((run) => {
    const [[ax, ay], [bx, by]] = run;
    return run.length === 2 && Math.hypot(ax - bx, ay - by) < 0.1
      ? [
          [ax - 0.15, ay],
          [ax + 0.15, ay],
        ]
      : run;
  });
  return { lines: visible, curves };
}

function wrap(head, items, tail) {
  const rows = [];
  let row = head;
  for (const [i, item] of items.entries()) {
    const text = item + (i + 1 < items.length ? ',' : tail);
    if (row.length + text.length + 1 > 128) {
      rows.push(row);
      row = '                ' + text;
    } else row += (row.endsWith('[') || row.endsWith('(') ? '' : ' ') + text;
  }
  rows.push(row);
  return rows;
}

export async function generate() {
  const { version } = JSON.parse(readFileSync(join(library, 'package.json'), 'utf8'));
  const names = Object.keys(icons);
  const text = [
    'namespace pond',
    '',
    `// Generated by packaging/icons.mjs from Tabler Icons ${version}, MIT License,`,
    '// Copyright (c) Paweł Kuna. Do not edit. Each icon fills a box of 24 units.',
    '@derive(Copy, Eq)',
    'priv enum AppIcon {',
  ];
  let row = '   ';
  for (const [i, name] of names.entries()) {
    const item = ' ' + name + (i + 1 < names.length ? ',' : '');
    if (row.length + item.length > 116) {
      text.push(row);
      row = '   ';
    }
    row += item;
  }
  text.push(row, '}', '');
  text.push(
    'priv fn icon_strokes(mut ctx: ui.canvas.Ctx, pen: ui.canvas.StrokeStyle, k: IconPlace, icon: AppIcon) {',
    '    match icon {',
  );
  for (const name of names) {
    const source = join(library, 'dist/esm/icons', 'Icon' + (icons[name] || name) + '.mjs');
    const code = readFileSync(source, 'utf8');
    const nodes = JSON.parse(code.match(/__iconNode = (\[.*\]);/)[1]);
    if (nodes.some(([tag, { d }]) => tag !== 'path' || !d))
      throw new Error('Not a path in ' + name);
    const { lines, curves } = strokes(nodes.map(([, { d }]) => d));
    text.push('        .' + name + ' => {');
    for (const run of lines)
      text.push(...wrap('            icon_path(mut ctx, pen, k, [', run.map(point), '])'));
    if (curves.length)
      text.push(...wrap('            icon_curves(mut ctx, pen, k, [', curves.map(point), '])'));
    text.push('        }');
  }
  text.push('    }', '}', '');
  return text.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const text = await generate();
  if (!process.argv.includes('--check')) writeFileSync(output, text);
  else if (readFileSync(output, 'utf8') !== text) {
    console.error('app/icon_paths.blood is out of date. Run node packaging/icons.mjs');
    process.exit(1);
  }
}
