import { monaco } from './monaco-setup';

export const PRQL_LANGUAGE_ID = 'prql';

const TRANSFORMS = [
  ...['from', 'select', 'derive', 'filter', 'sort', 'take', 'group', 'aggregate', 'join'],
  ...['window', 'append', 'remove', 'intersect', 'loop'],
];

if (!monaco.languages.getLanguages().some(({ id }) => id === PRQL_LANGUAGE_ID)) {
  monaco.languages.register({ id: PRQL_LANGUAGE_ID, extensions: ['.prql'], aliases: ['PRQL'] });

  monaco.languages.setLanguageConfiguration(PRQL_LANGUAGE_ID, {
    comments: { lineComment: '#' },
    brackets: [
      ['{', '}'],
      ['[', ']'],
      ['(', ')'],
    ],
    autoClosingPairs: [
      { open: '{', close: '}' },
      { open: '[', close: ']' },
      { open: '(', close: ')' },
      { open: '"', close: '"', notIn: ['string'] },
      { open: '`', close: '`', notIn: ['string'] },
    ],
    surroundingPairs: [
      { open: '{', close: '}' },
      { open: '[', close: ']' },
      { open: '(', close: ')' },
      { open: '"', close: '"' },
      { open: '`', close: '`' },
    ],
  });

  monaco.languages.setMonarchTokensProvider(PRQL_LANGUAGE_ID, {
    unicode: true,
    transforms: TRANSFORMS,
    keywords: ['prql', 'let', 'into', 'module', 'type', 'case', 'func', 'import', 'internal'],
    constants: ['true', 'false', 'null', 'this', 'that'],
    tokenizer: {
      root: [
        [/#.*$/, 'comment'],
        [/@[\d:TZ.+-]+/, 'number'],
        [/[a-z]?"""/, { token: 'string', next: '@longString' }],
        [/[a-z]?"(?:\\.|[^"\\])*"?/, 'string'],
        [/[a-z]?'(?:\\.|[^'\\])*'?/, 'string'],
        [/`[^`]*`?/, 'identifier'],
        [/(\w+)(:)(?=\w)/, ['attribute.name', 'delimiter']],
        [/\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?(?:[a-z]+)?/, 'number'],
        [
          /[\p{L}_][\p{L}\p{N}_]*/u,
          {
            cases: {
              '@transforms': 'keyword',
              '@keywords': 'keyword',
              '@constants': 'keyword',
              '@default': 'identifier',
            },
          },
        ],
        [/[{}()[\]]/, '@brackets'],
        [/[-+*/%=<>!~&|?.,]+/, 'delimiter'],
      ],
      longString: [
        [/"""/, { token: 'string', next: '@pop' }],
        [/[^"]+|"/, 'string'],
      ],
    },
  } as monaco.languages.IMonarchLanguage);
}
