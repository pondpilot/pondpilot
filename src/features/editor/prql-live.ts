import type { TabId } from '@models/tab';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import { getPrqlCompletionContext, PrqlColumn } from '@utils/prql/completion';
import { explainCompilerError, findPrqlWarnings, PrqlProblem } from '@utils/prql/fixes';
import {
  findPrqlStep,
  getPrqlUpToStep,
  parsePrqlPipelines,
  PrqlStepPosition,
} from '@utils/prql/pipeline';
import { mayReadRemoteData } from '@utils/prql/remote';
import { getCountedSteps, getRowCountLabel } from '@utils/prql/row-counts';
import {
  addPrqlStep,
  applyEdits,
  getNameChoices,
  PrqlNameChoice,
  PrqlStepRequest,
} from '@utils/prql/steps';

import { monaco } from './monaco-setup';
import { PrqlDatabase } from './prql-database';
import { compilePrql } from '../../workers/prql-client';

const EDIT_DELAY_MS = 300;
const CURSOR_DELAY_MS = 120;
/** Counting reads all data. Give up on a step, and on the query, after a while. */
const MAX_COUNT_MS = 4_000;
const MAX_TOTAL_COUNT_MS = 12_000;
/** For tooltips and suggestions, which are only useful at once. */
const MAX_LOOKUP_MS = 1_500;
const MAX_VALUES = 50;
const MARKER_OWNER = 'prql';

export type PrqlLiveStep = {
  sql: string;
  /** The last line of the step. */
  line: number;
  /** The step is the end of the query. */
  isWholeQuery: boolean;
};

/** `error`: the step at the cursor does not work, so the table shows an older one. */
export type PrqlLiveStatus = 'on' | 'remote' | 'error';

export type PrqlLiveOptions = {
  isEnabled: boolean;
  remoteCatalogs: Set<string>;
  currentCatalog?: string | null;
  onStep: (step: PrqlLiveStep) => void;
  onStatus: (status: PrqlLiveStatus) => void;
};

/**
 * Follows what happens in a PRQL editor: marks problems, counts the rows of
 * each step, and reports the step at the cursor to show its data.
 */
export class PrqlLive {
  problems: PrqlProblem[] = [];

  private readonly model: monaco.editor.ITextModel;
  private readonly counts: monaco.editor.IEditorDecorationsCollection;
  private readonly disposables: monaco.IDisposable[] = [];
  private database: PrqlDatabase | null = null;
  private pool: AsyncDuckDBConnectionPool | null = null;
  private analysis = new AbortController();
  private stepRequest = 0;
  private editTimer: number | undefined;
  private cursorTimer: number | undefined;
  private isTouched = false;
  private shownSql: string | null = null;
  /** Moves with the text, to know behind which step a new one goes. */
  private readonly shownEnd: monaco.editor.IEditorDecorationsCollection;

  constructor(
    editor: monaco.editor.IStandaloneCodeEditor,
    private readonly tabId: TabId,
    private readonly getOptions: () => PrqlLiveOptions,
  ) {
    this.model = editor.getModel()!;
    this.counts = editor.createDecorationsCollection();
    this.shownEnd = editor.createDecorationsCollection();
    this.editor = editor;

    const touch = () => {
      this.isTouched = true;
    };
    this.disposables.push(
      editor.onKeyDown(touch),
      editor.onMouseDown(touch),
      editor.onDidChangeModelContent((event) => {
        this.clearCountsFrom(Math.min(...event.changes.map((change) => change.rangeOffset)));
        this.schedule();
      }),
      editor.onDidChangeCursorPosition(() => {
        window.clearTimeout(this.cursorTimer);
        this.cursorTimer = window.setTimeout(() => this.showStep(), CURSOR_DELAY_MS);
      }),
    );
  }

  private readonly editor: monaco.editor.IStandaloneCodeEditor;

  setPool(pool: AsyncDuckDBConnectionPool | null): void {
    if (this.pool === pool) return;
    this.pool = pool;
    this.database = pool && new PrqlDatabase(pool, this.tabId);
    this.schedule(0);
  }

  getDatabase(): PrqlDatabase | null {
    return this.database;
  }

  /** The data or the tables may be different now. */
  refresh(): void {
    this.database?.reset();
    this.schedule(EDIT_DELAY_MS, false);
  }

  /** The query got its first table from a click, which counts as editing. */
  start(): void {
    this.isTouched = true;
    this.schedule(0);
  }

  /** Live was turned on or off. */
  toggle(): void {
    this.shownSql = null;
    this.schedule(0);
  }

  /** The user ran the query. The table keeps that result until they go on. */
  handleRun(end: number): void {
    this.markShownEnd(end);
    this.shownSql = null;
    window.clearTimeout(this.cursorTimer);
    this.stepRequest += 1;
    this.refresh();
  }

  dispose(): void {
    this.analysis.abort();
    window.clearTimeout(this.editTimer);
    window.clearTimeout(this.cursorTimer);
    this.stepRequest += 1;
    this.counts.clear();
    this.shownEnd.clear();
    this.disposables.forEach((disposable) => disposable.dispose());
  }

  private schedule(delay = EDIT_DELAY_MS, showsStep = true): void {
    this.analysis.abort();
    window.clearTimeout(this.editTimer);
    this.editTimer = window.setTimeout(() => {
      this.analysis = new AbortController();
      this.analyze(this.analysis.signal, showsStep).catch((error) => {
        console.warn('Could not check the PRQL query:', error);
      });
    }, delay);
  }

  private async analyze(signal: AbortSignal, showsStep: boolean): Promise<void> {
    const source = this.model.getValue();
    if (!source.trim()) {
      this.setProblems([]);
      this.counts.clear();
      return;
    }

    const result = await compilePrql(source).catch(() => null);
    if (signal.aborted) return;
    if (!result) {
      this.setProblems([]);
      return;
    }
    if (!result.ok) {
      this.setProblems([explainCompilerError(source, result.errors[0])]);
      this.getOptions().onStatus('on');
      if (showsStep) await this.showStep();
      return;
    }

    const isRemote = this.isRemote(result.output);
    this.getOptions().onStatus(isRemote ? 'remote' : 'on');
    const warnings = findPrqlWarnings(source);
    if (isRemote || !this.database) {
      this.setProblems(warnings);
      this.counts.clear();
      return;
    }

    const problem = await this.database.findProblem(source, signal);
    if (signal.aborted) return;
    this.setProblems(problem ? [problem, ...warnings] : warnings);

    if (showsStep) await this.showStep();
    if (this.getOptions().isEnabled) await this.countRows(source, signal);
    else this.counts.clear();
  }

  private isRemote(sql: string): boolean {
    const { remoteCatalogs, currentCatalog } = this.getOptions();
    return mayReadRemoteData(sql, remoteCatalogs, currentCatalog);
  }

  private setProblems(problems: PrqlProblem[]): void {
    this.problems = problems;
    if (this.model.isDisposed()) return;
    monaco.editor.setModelMarkers(
      this.model,
      MARKER_OWNER,
      problems.map(({ message, span, isWarning }) => ({
        ...this.toRange(span?.start ?? 0, span?.end ?? this.model.getValueLength()),
        severity: isWarning ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
        message,
      })),
    );
  }

  private toRange(start: number, end: number): monaco.IRange {
    const from = this.model.getPositionAt(start);
    const to = this.model.getPositionAt(end);
    return new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column);
  }

  /** Reports the step at the cursor, unless the table shows it already. */
  private async showStep(): Promise<void> {
    const { isEnabled, onStep, onStatus } = this.getOptions();
    const selection = this.editor.getSelection();
    if (!isEnabled || !this.isTouched || !this.database || !selection?.isEmpty()) return;

    this.stepRequest += 1;
    const request = this.stepRequest;
    const source = this.model.getValue();
    const position = findPrqlStep(source, this.model.getOffsetAt(selection.getPosition()));
    if (!position) return;

    const part = getPrqlUpToStep(source, position);
    const sql = await this.database.getSql(part);
    if (request !== this.stepRequest) return;
    if (!sql) {
      onStatus('error');
      return;
    }
    if (this.isRemote(sql)) return;
    if (sql === this.shownSql) {
      onStatus('on');
      return;
    }

    // The table would only show the error that the editor marks already.
    const description = await this.database.describe(part, new AbortController().signal);
    if (request !== this.stepRequest) return;
    if (description && 'error' in description) {
      onStatus('error');
      return;
    }

    onStatus('on');
    this.shownSql = sql;
    this.markShownEnd(position.pipeline.steps[position.index].end);
    onStep({
      sql,
      line: this.model.getPositionAt(position.pipeline.steps[position.index].end).lineNumber,
      isWholeQuery: this.isLastStep(source, position),
    });
  }

  private markShownEnd(end: number): void {
    // A range of one character. An empty one would grow with text typed behind it.
    this.shownEnd.set([{ range: this.toRange(Math.max(0, end - 1), end), options: {} }]);
  }

  /**
   * Adds a step behind the one that the table shows, and goes there. Returns
   * false if the table will not follow by itself.
   */
  async addStep(request: PrqlStepRequest): Promise<boolean> {
    const source = this.model.getValue();
    const [shown] = this.shownEnd.getRanges();
    const position = findPrqlStep(
      source,
      shown ? this.model.getOffsetAt(shown.getEndPosition()) - 1 : source.length,
    );
    if (!position) return false;

    const { signal } = new AbortController();
    const part = getPrqlUpToStep(source, position);
    const choices = await this.getNameChoices(source, part);
    let edit = addPrqlStep(source, position, request, choices[0]);
    for (const write of choices) {
      const candidate = addPrqlStep(source, position, request, write);
      const text = applyEdits(source, candidate);
      const step = findPrqlStep(text, candidate.cursor);
      const description =
        step && (await this.database?.describe(getPrqlUpToStep(text, step), signal));
      if (description && 'columns' in description) {
        edit = candidate;
        if (request.type === 'filter' && request.operator === '!=' && request.literal !== 'null') {
          const empty = addPrqlStep(
            part,
            findPrqlStep(part, part.length)!,
            {
              ...request,
              operator: '==',
              literal: 'null',
            },
            write,
          );
          if (await this.countWithin(applyEdits(part, empty), MAX_COUNT_MS, signal)) {
            edit = addPrqlStep(source, position, { ...request, keepsNull: true }, write);
          }
        }
        break;
      }
    }
    // Somebody typed in the meantime.
    if (this.model.isDisposed() || this.model.getValue() !== source) return true;

    this.isTouched = true;
    this.editor.pushUndoStop();
    this.editor.executeEdits(
      'prql-step',
      edit.edits.map(({ start, end, text }) => ({
        range: this.toRange(start, end),
        text,
        forceMoveMarkers: true,
      })),
    );
    this.editor.pushUndoStop();
    const cursor = this.model.getPositionAt(edit.cursor);
    this.editor.setPosition(cursor);
    this.editor.revealPositionInCenterIfOutsideViewport(cursor);
    this.editor.focus();

    const sql = await this.database?.getSql(
      getPrqlUpToStep(this.model.getValue(), findPrqlStep(this.model.getValue(), edit.cursor)!),
    );
    return this.getOptions().isEnabled && !!sql && !this.isRemote(sql);
  }

  private async getNameChoices(source: string, part: string): Promise<PrqlNameChoice[]> {
    const { relations } = getPrqlCompletionContext(`${part}\n`, part.length + 1);
    const columns = new Map<string, string[]>();
    if (relations.length > 1) {
      for (const { alias, source: table } of relations) {
        columns.set(
          alias,
          (await this.describeTable(source, table)).map(({ name }) => name),
        );
      }
    }
    return getNameChoices(
      relations.map(({ alias }) => alias),
      columns,
    );
  }

  async describeStep(part: string): Promise<PrqlColumn[]> {
    const description = await this.database?.describe(part, new AbortController().signal);
    return description && 'columns' in description ? description.columns : [];
  }

  /**
   * The range and variety of the values. Null for remote data, and if it takes
   * longer than somebody wants to wait for a tooltip.
   */
  async summarizeColumn(part: string, column: string): Promise<string | null> {
    const [row] = await this.readLocally(
      `${part}\naggregate {pp_min = min ${column}, pp_max = max ${column}, pp_values = count_distinct ${column}, pp_filled = s"count({${column}})", pp_rows = count this}`,
    );
    if (!row) return null;

    const [min, max, values, filled, rows] = row;
    const empty = Number(rows) - Number(filled);
    const format = (count: number) => count.toLocaleString('en-US');
    const shorten = (text: string) => (text.length > 40 ? `${text.slice(0, 39)}…` : text);
    return [
      min !== null && max !== null && `${shorten(min)} to ${shorten(max)}`,
      Number(values) > 0 && `${format(Number(values))} different`,
      empty > 0 && `${format(empty)} empty`,
    ]
      .filter(Boolean)
      .join(', ');
  }

  /** The most frequent values of a column. */
  async findValues(part: string, column: string): Promise<{ value: string; count: number }[]> {
    const rows = await this.readLocally(
      `${part}\ngroup {pp_value = ${column}} (aggregate {pp_rows = count this})\nsort {-pp_rows, pp_value}\ntake ${MAX_VALUES}`,
    );
    return rows.flatMap(([value, count]) =>
      value === null ? [] : [{ value, count: Number(count) }],
    );
  }

  private async readLocally(query: string): Promise<(string | null)[][]> {
    const sql = await this.database?.getSql(query);
    if (!sql || this.isRemote(sql)) return [];
    return this.withTimeout((signal) => this.database!.readRows(query, signal), MAX_LOOKUP_MS);
  }

  /** The columns of a table, a file, or a name that `let` defines. */
  async describeTable(source: string, table: string): Promise<PrqlColumn[]> {
    const main = parsePrqlPipelines(source).find(({ declaration }) => !declaration);
    const declarations = source.slice(0, main?.steps[0].start ?? 0);
    const { signal } = new AbortController();
    const description = await this.database?.describe(`${declarations}from ${table}`, signal);
    return description && 'columns' in description ? description.columns : [];
  }

  private isLastStep(source: string, { pipeline, index }: PrqlStepPosition): boolean {
    const main = parsePrqlPipelines(source)
      .filter(({ declaration }) => !declaration)
      .at(-1);
    return (
      !pipeline.declaration &&
      pipeline.steps[0].start === main?.steps[0].start &&
      index === pipeline.steps.length - 1
    );
  }

  private clearCountsFrom(offset: number): void {
    const { lineNumber } = this.model.getPositionAt(offset);
    const keep = this.counts.getRanges().map((range) => range.endLineNumber < lineNumber);
    if (keep.includes(false)) {
      this.labels = this.labels.filter((_, index) => keep[index]);
      this.counts.set(this.labels);
    }
  }

  private labels: monaco.editor.IModelDeltaDecoration[] = [];

  private async countRows(source: string, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + MAX_TOTAL_COUNT_MS;
    const labels: monaco.editor.IModelDeltaDecoration[] = [];
    let previous: number | null = null;

    for (const counted of getCountedSteps(source)) {
      if (counted.position.index === 0) previous = null;
      if (counted.changesRows || previous === null) {
        const remaining = Math.min(MAX_COUNT_MS, deadline - Date.now());
        const count =
          remaining > 0
            ? await this.countWithin(getPrqlUpToStep(source, counted.position), remaining, signal)
            : null;
        if (signal.aborted) return;

        const label = count === null ? null : getRowCountLabel(counted, count, previous);
        if (label) {
          const range = this.toRange(counted.step.end, counted.step.end);
          labels.push({
            range,
            options: {
              showIfCollapsed: true,
              after: {
                content: `\u00a0\u00a0${label.text}`,
                inlineClassName: label.isGrowing
                  ? 'prql-row-count prql-row-count-growing'
                  : 'prql-row-count',
                inlineClassNameAffectsLetterSpacing: true,
                cursorStops: monaco.editor.InjectedTextCursorStops.None,
              },
            },
          });
        }
        previous = count;
      }
    }
    this.labels = labels;
    this.counts.set(labels);
  }

  private countWithin(
    source: string,
    milliseconds: number,
    signal: AbortSignal,
  ): Promise<number | null> {
    return this.withTimeout((inner) => this.database!.count(source, inner), milliseconds, signal);
  }

  private async withTimeout<T>(
    run: (signal: AbortSignal) => Promise<T>,
    milliseconds: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort);
    const timer = window.setTimeout(abort, milliseconds);
    try {
      return await run(controller.signal);
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}
