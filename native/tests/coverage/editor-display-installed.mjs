import { createRequire } from 'node:module';
import { isDeepStrictEqual as equal } from 'node:util';
import { check, sha256 } from './source.mjs';

const colorSource = [
  "SELECT 'it''s (' AS \"名称\", 42 AS amount;",
  'WITH item AS (',
  '  SELECT abs(7) AS amount',
  ')',
  'SELECT amount FROM item t;',
  '-- ' + 'note '.repeat(60) + 'tail',
].join('\n');
const dark = [
  0x242b35, 0x191d24, 0x35416b, 0xfdfdfd, 0xb1bdce, 0xaeb9ff, 0x80ca82, 0xf7b987, 0xff91a8,
];
const light = [
  0xfdfdfd, 0xf2f4f8, 0xe1e6ff, 0x212328, 0x566074, 0x4351b6, 0x1c6936, 0x8d460a, 0xb51c40,
];
const high = [0xffffff, 0xf0f0f0, 0xc5dbff, 0, 0x303848, 0x202288, 0x003d18, 0x562300, 0x72001d];
const modes = { dark, light, high };

const weights = { Light: 300, Regular: 400, SemiBold: 600, Bold: 700 };
const sql = 'SELECT total\nFROM sales\nLIMIT 10';
const initial = {
  font_size: 14,
  font_weight: 400,
  wrap: true,
  minimap: false,
  high_contrast: false,
  format_on_run: false,
  run_current: false,
  lint: true,
  severity: 2,
  disabled: ['LINT_AM_004'],
  lines: 8,
  live: true,
};
const changed = {
  ...initial,
  font_size: 15,
  font_weight: 700,
  wrap: false,
  minimap: true,
  format_on_run: true,
  lines: 9,
};

export function displayInputs({ key, focus, paste, click, edit, start, stop, frame }) {
  const open = [
    click('Settings', { wait: 'Search settings' }),
    click('SQL Editor', { wait: 'Reset editor preferences' }),
  ];
  const preview = (name, prefs) => ({ preview: true, settle: 420, frame: name + '.png', prefs });
  const quit = (name, extra = {}) =>
    click('Close   Esc', { wait: 'SQL editor', frame: 'editor-' + name + '.png', ...extra });
  const lint = 'SELECT d.reg FROM data d';
  const code = 'Disable lint rule';
  const menu = () => focus('ctrl+End Left shift+F10', { wait: 'Comment', settle: 240 });
  const toggleTab = (name) => click(name, { flush: 'tab', name, settle: 380 });
  return {
    'editor.colors': edit(
      { 'Probe.sql': colorSource },
      focus('ctrl+End alt+z x', { flush: 'sql' }),
      ...Object.keys(modes).flatMap((mode, index) => [
        ...(index
          ? [
              click('Settings', { wait: 'Search settings' }),
              ...(index === 1
                ? [click('Appearance'), click('Light')]
                : [click('SQL Editor'), click('High contrast SQL colors')]),
              click('Close   Esc', { wait: 'SQL editor', settle: 450 }),
            ]
          : []),
        focus('ctrl+End', { frame: mode + '-offset.png' }),
        focus('ctrl+Home' + ' Right'.repeat(colorSource.indexOf('(')) + ' ctrl+shift+backslash', {
          wait: 'No matching bracket',
        }),
        key('ctrl+Home Down End Left ctrl+shift+backslash', { frame: mode + '-pair.png' }),
        key('ctrl+Home Down Down Home' + ' Right'.repeat(8) + ' F1'),
        paste('Show hover', 'Search editor commands'),
        key('Return', { frame: mode + '-hover.png' }),
        key('Escape'),
        focus(
          'ctrl+Home Down Down Down Down Home' + ' Right'.repeat(7) + ' shift+Right'.repeat(6),
          { frame: mode + '-selection.png' },
        ),
        key('ctrl+a F1'),
        paste('syntax highlighting', 'Search editor commands'),
        { op: 'copy', key: 'Return', syntax: true, frame: mode + '-copy.png' },
        focus('ctrl+End', { frame: mode + '-back.png' }),
      ]),
      key('ctrl+z', { flush: 'sql', ...frame }),
    ),
    'editor.preferences': edit(
      { 'Probe.sql': sql },
      focus('ctrl+Home', frame),
      ...open,
      click('Increase Text size', { wait: 'Text size 15, 8 to 40 points' }),
      ...Object.keys(weights).flatMap((label, i) => [
        ...(i ? open : []),
        click(
          label,
          preview('style-' + label, { ...initial, font_size: 15, font_weight: weights[label] }),
        ),
        quit(label),
      ]),
      ...open,
      click('Wrap lines'),
      click('Minimap'),
      click('Increase Editor lines'),
      click('Format on run', preview('custom', changed)),
      quit('custom'),
      stop,
      start,
      focus('ctrl+Home', { frame: 'restored.png' }),
      ...open,
      click('Reset editor preferences', {
        ...preview('defaults', initial),
        wait: 'Editor and SQL linting preferences restored.',
      }),
      quit('default'),
      stop,
      start,
      focus('ctrl+Home', { frame: 'reopened.png' }),
    ),
    'editor.disable-rule': edit(
      { 'Parse.sql': 'SELECT foo FROM (\n', 'Other.sql': lint, 'Target.sql': lint },
      focus('ctrl+End Left', { wait: '1 warning · 1 info' }),
      menu(),
      click('Disable rule', { wait: '1 info', flush: 'rules', ...frame }),
      menu(),
      key('Escape'),
      focus('F1'),
      paste(code, 'Search editor commands'),
      key('Return', { wait: 'No lint rule here' }),
      toggleTab('Other'),
      menu(),
      key('Escape'),
      toggleTab('Parse'),
      focus('ctrl+Home shift+F10', { wait: 'Comment', frame: 'parser.png' }),
      key('Escape'),
      focus('alt+F8', { wait: 'PARSE_ERROR' }),
      key('Escape'),
      stop,
      start,
      toggleTab('Other'),
      click('Settings', { wait: 'Search settings' }),
      click('SQL Linting'),
      click('LINT_AL_001   ×', { flush: 'rules' }),
      click('Close   Esc', { wait: 'SQL editor', settle: 420 }),
      menu(),
      key('Escape'),
      toggleTab('Target'),
      { ...menu(), frame: 'again.png' },
      key('Escape'),
      stop,
      start,
      focus('ctrl+Home', { wait: '1 warning · 1 info' }),
    ),
  };
}

export function crop(event, readFrame, rect) {
  const { PNG } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle');
  const bytes = readFrame(event.command.frame);
  check(sha256(bytes) === event.frame, 'Rendered editor frame differs from the recorded image');
  const png = PNG.sync.read(bytes, { checkCRC: true });
  const [left, top, width, height] = rect;
  check(
    left >= 0 &&
      top >= 0 &&
      width > 0 &&
      height > 0 &&
      left + width <= png.width &&
      top + height <= png.height,
    'Rendered text is outside the captured window',
  );
  const lines = [];
  for (let row = top; row < top + height; row++) {
    const offset = (row * png.width + left) * 4;
    lines.push(png.data.subarray(offset, offset + width * 4));
  }
  return Buffer.concat(lines);
}

export function displayScenarios({ active, shows, receipt }) {
  function preferences(events, readFrame) {
    const previews = events.filter((e) => e.command.preview);
    const live = events.filter((e) => e.command.frame?.startsWith('editor-'));
    const styleHashes = new Set();
    const editorHashes = new Set();
    const measured = events[1].editor.rect[3];
    const customSwitches = { 'Format on run': true, 'Wrap lines': false, Minimap: true };
    const defaultSwitches = { 'Format on run': false, 'Wrap lines': true, Minimap: false };
    check(
      equal(events[0].state.prefs, initial) && previews.length === 6 && live.length === 6,
      'Missing initial editor preferences, preview or live rendering',
    );
    for (const [i, [label, weight]] of Object.entries(weights).entries()) {
      const preview = previews[i];
      const editor = live[i];
      const expected = { ...initial, font_size: 15, font_weight: weight };
      const {
        SELECT: [x, y, width, h],
        FROM: from,
        LIMIT: limit,
      } = preview.boxes;
      check(
        equal(preview.state.prefs, expected) &&
          equal(editor.state.prefs, expected) &&
          equal(preview.selected, [label]) &&
          equal(preview.switches, defaultSwitches) &&
          x > preview.boxes.Bold[0] &&
          width > 30 &&
          h >= 12 &&
          from[1] >= y + h &&
          limit[1] >= from[1] + from[3] &&
          editor.editor.rect[3] > measured,
        'Missing preview, style or live line height at ' + label,
      );
      styleHashes.add(sha256(crop(preview, readFrame, [x, y, width, h])));
      const [left, top] = editor.editor.rect;
      editorHashes.add(sha256(crop(editor, readFrame, [left + 61, top, 120, 68])));
    }
    const reopens = events.filter((e) => e.command.op === 'launch');
    check(
      styleHashes.size === 4 &&
        editorHashes.size === 4 &&
        equal(previews[4].switches, customSwitches) &&
        [previews[4], live[4], reopens[1]].every((e) => equal(e.state.prefs, changed)) &&
        live[4].editor.rect[3] > live[3].editor.rect[3] &&
        equal(previews[5].switches, defaultSwitches) &&
        equal(previews[5].selected, ['Regular']) &&
        [previews[5], live[5], reopens[2], events.at(-1)].every((e) =>
          equal(e.state.prefs, initial),
        ) &&
        events.at(-2).editor.rect[3] === measured &&
        events.every((e) => active(e).sql === sql && !active(e).versions.length),
      'Style images repeated or custom layout, reset and restart preferences did not agree',
    );
    return receipt(
      'Verified distinct preview and live text pixels for Light, Regular, SemiBold and Bold. Size, editor height, minimap, wrapping and formatting survived restart.',
      'Reset and the next restart restored all editor defaults without changing the script.',
    );
  }

  function disableRule(events) {
    const [normal, repeat, other, parser, again, target] = events.filter(
      (e) => e.command.wait === 'Comment',
    );
    const label = 'Disable rule';
    const disabled = ['LINT_AM_004', 'LINT_AL_001'];
    // An open menu hides the editor and its counts from the accessibility tree.
    // Read them from the step after it, which closes the menu.
    const after = (menu) => events[events.indexOf(menu) + 1];
    check(
      shows(normal, label) &&
        shows(after(normal), '1 info') &&
        !shows(repeat, label) &&
        shows(after(repeat), '1 info') &&
        events.some((e) => e.view?.includes('No lint rule here')) &&
        !shows(other, label) &&
        shows(after(other), '1 info') &&
        !shows(parser, label) &&
        shows(after(parser), '1 error') &&
        events.some(
          (e) =>
            e.view?.includes('PARSE_ERROR') &&
            shows(e, 'ERROR', '1 of 1') &&
            !shows(e, 'Disable rule'),
        ),
      'The context command remained enabled without an active lint code or it suppressed the parser error',
    );
    const launches = events.filter((e) => e.command.op === 'launch');
    check(
      [events[3], repeat, other, parser, launches[1]].every((e) =>
        equal(e.state.prefs.disabled, disabled),
      ) &&
        [again, target].every((e) => shows(e, label) && shows(after(e), '1 warning · 1 info')) &&
        [again, target, launches[2], events.at(-1)].every((e) =>
          equal(e.state.prefs.disabled, initial.disabled),
        ) &&
        events.every((e) =>
          equal(
            e.state.tabs.map((t) => [t.id, t.name, t.sql, t.versions]),
            events[0].state.tabs.map((t) => [t.id, t.name, t.sql, []]),
          ),
        ),
      'The disabled rule duplicated, failed to update both tabs or changed saved SQL',
    );
    return receipt(
      'Disabled AL_001 in the context menu and attempted it again. Only LT_012 remained in both scripts. The parse-error tab exposed no disable action.',
      'Re-enabled AL_001 in Settings and checked both tabs after restarting. All original SQL and history stayed intact.',
    );
  }
  function colors(events, readFrame) {
    const text = colorSource + 'x';
    const token = (word) => text.indexOf(word);
    const intensity = (hex) =>
      [hex >> 16, (hex >> 8) & 255, hex & 255]
        .map((n) => n / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((sum, ch, i) => sum + ch * [0.2126, 0.7152, 0.0722][i], 0);
    const image = (e) => crop(e, readFrame, e.editor.rect);
    const visible = (bytes, color) => {
      let count = 0;
      for (let i = 0; i < bytes.length; i += 4) {
        if (
          Math.abs(bytes[i] - (color >> 16)) <= 1 &&
          Math.abs(bytes[i + 1] - ((color >> 8) & 255)) <= 1 &&
          Math.abs(bytes[i + 2] - (color & 255)) <= 1
        )
          count++;
      }
      return count;
    };
    const source = events.at(-2);
    check(
      source.editor.text === colorSource && active(events.at(-1)).sql === colorSource,
      'Changing themes corrupted SQL or the undo stack',
    );
    for (const [mode, palette] of Object.entries(modes)) {
      const [surface, current, selected, ink, muted, keyword, literal, number] = palette;
      const frame = (name) => events.find((e) => e.command.frame === mode + '-' + name + '.png');
      const offset = frame('offset'),
        pair = frame('pair'),
        hover = frame('hover'),
        selection = frame('selection'),
        copy = frame('copy'),
        back = frame('back');
      const original = events[events.indexOf(offset) - 1];
      const start = text.lastIndexOf('amount');
      check(
        [original, offset, back].every(
          (e) => e.editor.caret === text.length && e.editor.text === text,
        ) &&
          !back.state.prefs.wrap &&
          back.state.prefs.high_contrast === (mode === 'high') &&
          sha256(image(offset)) === sha256(image(back)),
        'Offset, theme or SQL changed in ' + mode,
      );
      check(
        pair.editor.caret === token('\n)') + 1 &&
          pair.editor.text === text &&
          events[events.indexOf(pair) - 1].editor.caret === token('(') &&
          hover.view.some((n) => n.includes('Absolute value')) &&
          equal(selection.editor.selection, [start, start + 6]) &&
          selection.editor.caret === start + 6 &&
          selection.view.some((n) => n.includes('warning')),
        'Bracket, hover, selection or lint mismatch in ' + mode,
      );
      const pixels = image(selection);
      check(
        [surface, current, selected, keyword, literal, number].every(
          (color) => visible(pixels, color) > 0,
        ),
        'Missing background, selection or syntax pixels in ' + mode,
      );
      const parts = [
        ...copy.html.matchAll(/<span style="color:rgb\((\d+),(\d+),(\d+)\)">([^<>]*)<\/span>/g),
      ].map(([, r, g, b, token]) => [token, (+r << 16) | (+g << 8) | +b]);
      check(
        copy.plain === text &&
          copy.html.replace(/<[^>]*>/g, '') === text &&
          [
            ['SELECT', keyword],
            ["'it''s ('", literal],
            ['"名称"', literal],
            ['42', number],
            ['WITH', keyword],
            ['item', ink],
            ['-- ' + 'note '.repeat(60) + 'tailx', muted],
          ].every(([word, color]) =>
            parts.some(([name, value]) => name === word && value === color),
          ),
        'Rendered SQL spans did not preserve the source and expected colors in ' + mode,
      );
      for (const bg of palette.slice(0, 3))
        for (const fg of palette.slice(3)) {
          const a = intensity(bg),
            b = intensity(fg);
          check(
            (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= (mode === 'high' ? 7 : 4.5),
            'Insufficient text or diagnostic contrast in ' + mode,
          );
        }
    }
    return receipt(
      'Checked exact syntax tokens, rendered selection and current-line colors, hover and bracket navigation in dark, light and high contrast.',
      'All foreground/background pairs meet 4.5:1 or 7:1 in high contrast. The horizontal viewport returned to identical pixels and one undo restored the original SQL.',
    );
  }
  return {
    'editor.colors': colors,
    'editor.preferences': preferences,
    'editor.disable-rule': disableRule,
  };
}
