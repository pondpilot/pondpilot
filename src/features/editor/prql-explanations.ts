import { quotePrqlColumn, quotePrqlName } from '@utils/prql/names';
import { findPrqlName, findPrqlOrigin, findStepAt } from '@utils/prql/origin';
import { getPrqlDefinitions, getPrqlUpToStep, parsePrqlPipelines } from '@utils/prql/pipeline';
import { describePrqlEntry, findPrqlCall, PRQL_REFERENCE } from '@utils/prql/reference';

import { monaco } from './monaco-setup';
import { PRQL_LANGUAGE_ID } from './prql-language';
import type { PrqlLive } from './prql-live';

/** A block that the text in it cannot end, as it could go on with an image from the web. */
const code = (text: string) => {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}prql\n${text}\n${fence}`;
};

/** Text that Markdown shows as it is. */
const plain = (text: string) =>
  text.replace(/[\\`*_{}[\]()#+\-.!<>|~&:]/g, '\\$&').replace(/\s+/g, ' ');

/** Hover, parameter hints and "go to definition" for one PRQL editor. */
export function registerPrqlExplanations(
  model: monaco.editor.ITextModel,
  live: PrqlLive,
): monaco.IDisposable[] {
  const findDeclaration = (source: string, name: string) =>
    parsePrqlPipelines(source).find(
      ({ declaration }) =>
        declaration &&
        new RegExp(`^let\\s+${name.replace(/[^\p{L}\p{N}_]/gu, '')}\\s*=`, 'u').test(
          source.slice(declaration.start),
        ),
    )?.declaration;

  const explainColumn = async (
    source: string,
    offset: number,
    name: string,
    qualifier: string | null,
  ): Promise<string[] | null> => {
    const at = findStepAt(source, offset);
    if (!at) return null;
    const { pipeline, index, step } = at;

    // `net = amount * 0.8` defines `net`, so it only exists behind the step.
    const rest = source.slice(offset, step.end);
    const isDefinition = /^[\p{L}\p{N}_` ]*=(?![=>])/u.test(rest);
    const upTo = isDefinition || index === 0 ? index : index - 1;
    const columns = await live.describeStep(getPrqlUpToStep(source, { pipeline, index: upTo }));
    const column = columns.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (!column) return null;

    const parts = [`**${plain(column.name)}** ${plain(column.type ?? '')}`];
    const origin = qualifier ? [] : findPrqlOrigin(source, pipeline, upTo, name);
    if (origin.length > 0) {
      parts.push(
        ...origin.map(({ name: defined, expression, line }) => {
          return `${code(`${quotePrqlName(defined)} = ${expression}`)}\nLine ${line}`;
        }),
      );
    }
    const summary = await live.summarizeColumn(
      getPrqlUpToStep(source, { pipeline, index: upTo }),
      qualifier ? `${qualifier}.${quotePrqlName(name)}` : quotePrqlColumn(name),
    );
    if (summary) parts.push(plain(summary));
    return parts;
  };

  return [
    monaco.languages.registerHoverProvider(PRQL_LANGUAGE_ID, {
      provideHover: async (target, position) => {
        if (target !== model) return null;
        const source = model.getValue();
        const offset = model.getOffsetAt(position);
        const token = findPrqlName(source, offset);
        if (!token) return null;

        const from = model.getPositionAt(token.start);
        const to = model.getPositionAt(token.end);
        const range = new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column);
        const show = (parts: string[]) => ({ range, contents: parts.map((value) => ({ value })) });

        const at = findStepAt(source, offset);
        const isStepName = at?.step.start === token.start;
        const entry = PRQL_REFERENCE.get(token.text);
        if (
          entry &&
          (entry.kind === 'transform'
            ? isStepName || /^\s*[{(]/.test(source.slice(token.end))
            : true)
        ) {
          return show([describePrqlEntry(entry)]);
        }

        const qualifier = token.text === token.name ? null : token.text.split('.')[0];
        const column = await explainColumn(source, token.start, token.name, qualifier);
        if (column) return show(column);

        const declaration = findDeclaration(source, token.name);
        if (declaration) return show([code(source.slice(declaration.start, declaration.end))]);
        if (!at || (at.index > 0 && at.step.name !== 'join')) return null;

        const tableColumns = await live.describeTable(
          getPrqlDefinitions(source, offset),
          source.slice(token.start, token.end),
        );
        return tableColumns.length
          ? show([
              `**${plain(token.text)}** ${tableColumns.length} columns`,
              tableColumns
                .slice(0, 30)
                .map(({ name, type }) => `- ${plain(name)} ${plain(type ?? '')}`)
                .join('\n'),
            ])
          : null;
      },
    }),

    monaco.languages.registerSignatureHelpProvider(PRQL_LANGUAGE_ID, {
      signatureHelpTriggerCharacters: [' '],
      signatureHelpRetriggerCharacters: [' '],
      provideSignatureHelp: (target, position) => {
        if (target !== model) return null;
        const line = model.getValueInRange(
          new monaco.Range(position.lineNumber, 1, position.lineNumber, position.column),
        );
        const call = findPrqlCall(line);
        if (!call) return null;
        const { signature, description } = call.entry;
        const [, ...parameters] = signature.split(' ');
        return {
          dispose: () => undefined,
          value: {
            activeSignature: 0,
            activeParameter: call.parameter,
            signatures: [
              {
                label: signature,
                documentation: description,
                parameters: parameters.map((label) => ({ label })),
              },
            ],
          },
        };
      },
    }),

    monaco.languages.registerDefinitionProvider(PRQL_LANGUAGE_ID, {
      provideDefinition: (target, position) => {
        if (target !== model) return null;
        const source = model.getValue();
        const token = findPrqlName(source, model.getOffsetAt(position));
        if (!token) return null;

        const declaration = findDeclaration(source, token.name);
        if (declaration) {
          const at = model.getPositionAt(declaration.start);
          return {
            uri: model.uri,
            range: new monaco.Range(at.lineNumber, at.column, at.lineNumber, at.column),
          };
        }
        const at = findStepAt(source, token.start);
        const [definition] = at
          ? findPrqlOrigin(source, at.pipeline, Math.max(0, at.index - 1), token.name)
          : [];
        if (!definition) return null;
        const column = Math.max(
          1,
          model.getLineContent(definition.line).indexOf(definition.name) + 1,
        );
        return {
          uri: model.uri,
          range: new monaco.Range(definition.line, column, definition.line, column),
        };
      },
    }),
  ];
}
