import type { TabId } from '@models/tab';
import type { AsyncDuckDBConnectionPool } from '@services/duckdb-pool/duckdb-connection-pool';
import type { PrqlError } from '@utils/prql/compiler';
import { getPrqlCompletionContext, PrqlColumn } from '@utils/prql/completion';
import {
  explainCompilerError,
  findPrqlWarnings,
  PrqlFix,
  PrqlProblem,
  PrqlWarning,
} from '@utils/prql/fixes';
import {
  findPrqlStep,
  getPrqlUpToStep,
  parsePrqlPipelines,
  PrqlStepPosition,
} from '@utils/prql/pipeline';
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
  /** The query is not new, but its data may be. */
  isReload: boolean;
};

/**
 * `error`: the step at the cursor does not work, so the table shows an older one.
 * With the others, nothing runs until the user asks for it.
 */
export type PrqlLiveStatus = 'on' | 'error' | 'remote' | 'unsafe' | 'foreign';

/** What came of a step from a click. An `unchecked` one waits for the user to run it. */
export type PrqlStepOutcome = 'shown' | 'needs-run' | 'unchecked' | 'refused';

export type PrqlLiveOptions = {
  isEnabled: boolean;
  remoteCatalogs: Set<string>;
  currentCatalog?: string | null;
  /** The SQL of the result in the table, also after a reload. */
  getShownSql: () => string | null;
  isTrusted: boolean;
  onStep: (step: PrqlLiveStep) => void;
  onStatus: (status: PrqlLiveStatus) => void;
  /** The error in the query, with its line. */
  onProblem: (problem: string | null) => void;
};

/**
 * Follows what happens in a PRQL editor: marks problems, counts the rows of
 * each step, and reports the step at the cursor to show its data.
 */
export class PrqlLive {
  private readonly model: monaco.editor.ITextModel;
  private readonly counts: monaco.editor.IEditorDecorationsCollection;
  private readonly disposables: monaco.IDisposable[] = [];
  private database: PrqlDatabase | null = null;
  private pool: AsyncDuckDBConnectionPool | null = null;
  private analysis = new AbortController();
  private stepRequest = 0;
  private editTimer: number | undefined;
  private cursorTimer: number | undefined;
  /** Until the user does something here, the query could be anybody's. */
  private isTouched = false;
  private runs = 0;
  private isOutdated = false;
  /** Live was paused, so nobody knows any more which step the table shows. */
  private wasPaused = false;
  private shownSql: string | null = null;
  /** Moves with the text, to know behind which step a new one goes. */
  private readonly shownEnd: monaco.editor.IEditorDecorationsCollection;
  private problems: PrqlProblem[] = [];
  /** The version of the text that the positions of the problems belong to. */
  private problemsVersion = 0;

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
        this.cursorTimer = window.setTimeout(() => {
          this.showStep().catch((error) => {
            console.warn('Could not show the data of a PRQL step:', error);
          });
        }, CURSOR_DELAY_MS);
      }),
    );
  }

  private readonly editor: monaco.editor.IStandaloneCodeEditor;

  setPool(pool: AsyncDuckDBConnectionPool | null): void {
    if (this.pool === pool) return;
    this.pool = pool;
    this.database = pool && new PrqlDatabase(pool, this.tabId, this.getOptions);
    this.schedule(0);
  }

  getDatabase(): PrqlDatabase | null {
    return this.database;
  }

  /** The problems of the text as it is now. While somebody types, there are none. */
  getProblems(): PrqlProblem[] {
    return this.model.getVersionId() === this.problemsVersion ? this.problems : [];
  }

  /** The data, the tables or the current schema may be different now. */
  refresh(): void {
    this.database?.reset();
    // A table that follows the cursor has to follow the data as well.
    this.isOutdated = this.shownSql !== null;
    this.schedule(EDIT_DELAY_MS, this.isOutdated);
  }

  /** The query got its first table from a click, which counts as editing. */
  start(): void {
    this.isTouched = true;
    this.schedule(0);
  }

  /** The user ran a query that somebody else wrote, or turned Live on for it. */
  trust(): void {
    if (this.runs > 0) this.refresh();
    else this.toggle();
  }

  /** Live was turned on or off. */
  toggle(): void {
    this.forgetStep();
    this.schedule(0);
  }

  /**
   * The user runs the query. The table keeps that result until they go on.
   * Returns what to call when the run has ended.
   */
  startRun(end: number): () => void {
    this.markShownEnd(end);
    this.runs += 1;
    this.forgetStep();
    this.analysis.abort();
    window.clearTimeout(this.editTimer);
    return () => {
      this.runs -= 1;
      if (this.runs === 0) this.schedule(0, false);
    };
  }

  private forgetStep(): void {
    this.shownSql = null;
    this.isOutdated = false;
    this.stepRequest += 1;
    window.clearTimeout(this.cursorTimer);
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
    const { onStatus, isEnabled, isTrusted } = this.getOptions();
    if (!source.trim()) {
      this.setProblems([]);
      this.counts.clear();
      onStatus('on');
      return;
    }

    const result = await compilePrql(source).catch(() => null);
    if (signal.aborted) return;
    if (!result) {
      this.setProblems([]);
      return;
    }
    if (!result.ok) {
      const [error] = result.errors;
      const problem = explainCompilerError(source, error);
      const fixes = await this.keepReadable(source, problem.fixes);
      if (signal.aborted) return;
      this.setProblems([{ ...problem, fixes }]);
      onStatus(isTrusted ? 'on' : 'foreign');
      if (showsStep) await this.showStep();
      if (isTrusted && /^ambiguous name/i.test(error.message)) {
        await this.nameTables(source, error);
      }
      return;
    }

    const warnings = findPrqlWarnings(source);
    if (!isTrusted) {
      onStatus('foreign');
      this.setProblems(warnings);
      this.counts.clear();
      return;
    }
    const query = await this.database?.getQuery(source);
    if (signal.aborted) return;
    if (!query?.isSafe || query.reach !== 'local') {
      if (!query) onStatus('on');
      else onStatus(query.isSafe ? 'remote' : 'unsafe');
      this.wasPaused = true;
      this.setProblems(warnings);
      this.counts.clear();
      return;
    }

    const problem = await this.database!.findProblem(source, signal);
    if (signal.aborted) return;
    const confirmed = problem ? [] : await this.confirmWarnings(source, warnings, signal);
    if (signal.aborted) return;
    onStatus('on');
    this.setProblems(problem ? [problem, ...warnings] : confirmed);

    if (showsStep) await this.showStep();
    if (isEnabled) await this.countRows(source, signal);
    else this.counts.clear();
  }

  /** Drops the warnings about columns that are not there after all. */
  private async confirmWarnings(
    source: string,
    warnings: PrqlWarning[],
    signal: AbortSignal,
  ): Promise<PrqlWarning[]> {
    const confirmed: PrqlWarning[] = [];
    for (const warning of warnings) {
      if (!warning.returning) {
        confirmed.push(warning);
        continue;
      }
      const { position, columns } = warning.returning;
      const description = await this.database!.describe(getPrqlUpToStep(source, position), signal);
      const names =
        description && 'columns' in description
          ? new Set(description.columns.map(({ name }) => name.toLowerCase()))
          : null;
      if (!names || columns.some((name) => names.has(name.toLowerCase()))) confirmed.push(warning);
    }
    return confirmed;
  }

  private setProblems(problems: PrqlProblem[]): void {
    if (this.model.isDisposed()) return;
    this.problems = problems;
    this.problemsVersion = this.model.getVersionId();
    const error = problems.find(({ isWarning }) => !isWarning);
    const line = this.model.getPositionAt(error?.span?.start ?? 0).lineNumber;
    this.getOptions().onProblem(error ? `Line ${line}: ${error.message}` : null);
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
    const { isEnabled, isTrusted, onStep, onStatus } = this.getOptions();
    const selection = this.editor.getSelection();
    if (
      !isTrusted ||
      !isEnabled ||
      this.runs > 0 ||
      !this.isTouched ||
      !this.database ||
      !selection?.isEmpty()
    )
      return;

    this.stepRequest += 1;
    const request = this.stepRequest;
    const source = this.model.getValue();
    const position = findPrqlStep(source, this.model.getOffsetAt(selection.getPosition()));
    if (!position) return;

    // `select {}` is only on its way to be a step. It has a column without a name and data.
    const { start, end } = position.pipeline.steps[position.index];
    if (/^(?:select|aggregate)\s*\{\s*\}$/.test(source.slice(start, end))) return;

    const part = getPrqlUpToStep(source, position);
    const query = await this.database.getQuery(part);
    if (request !== this.stepRequest) return;
    if (!query) onStatus('error');
    if (!query?.isSafe || query.reach !== 'local') return;
    const { sql } = query;
    if (sql === this.shownSql && !this.isOutdated && !this.wasPaused) {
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
    const isReload = sql === this.shownSql && this.isOutdated;
    this.shownSql = sql;
    this.markShownEnd(position.pipeline.steps[position.index].end);
    this.isOutdated = false;
    this.wasPaused = false;
    onStep({
      sql,
      line: this.model.getPositionAt(position.pipeline.steps[position.index].end).lineNumber,
      isWholeQuery: this.isLastStep(source, position),
      isReload,
    });
  }

  private markShownEnd(end: number): void {
    // The last character of the step, without the steps that somebody types behind it.
    this.shownEnd.set([
      {
        range: this.toRange(Math.max(0, end - 1), end),
        options: {
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      },
    ]);
  }

  /** The step that the table shows. After a reload, only its SQL is known. */
  private async findShownStep(source: string): Promise<PrqlStepPosition | null> {
    const [shown] = this.shownEnd.getRanges();
    if (shown) return findPrqlStep(source, this.model.getOffsetAt(shown.getEndPosition()) - 1);

    const shownSql = this.getOptions().getShownSql()?.trim();
    for (const pipeline of parsePrqlPipelines(source).reverse()) {
      for (let index = pipeline.steps.length - 1; index >= 0; index -= 1) {
        const query = await this.database?.getQuery(getPrqlUpToStep(source, { pipeline, index }));
        if (query && query.sql === shownSql) return { pipeline, index };
      }
    }
    return null;
  }

  /**
   * Adds a step behind the one that the table shows, and goes there. This is
   * refused if the result does not belong to the query any more.
   */
  async addStep(request: PrqlStepRequest): Promise<PrqlStepOutcome> {
    this.isTouched = true;
    const source = this.model.getValue();
    const position = await this.findShownStep(source);
    if (!position || this.runs > 0) return 'refused';

    const { signal } = new AbortController();
    const part = getPrqlUpToStep(source, position);
    // Somebody changed that step, and it does not compile now.
    if (this.database && !(await this.database.getQuery(part))) return 'refused';
    const choices = await this.getNameChoices(source, part);
    let edit = addPrqlStep(source, position, request, choices[0]);
    let isImpossible = true;
    for (const write of choices) {
      const candidate = addPrqlStep(source, position, request, write);
      const text = applyEdits(source, candidate);
      const step = findPrqlStep(text, candidate.cursor);
      const description =
        step && (await this.database?.describe(getPrqlUpToStep(text, step), signal, true));
      // Without an answer, as for a query that must not run by itself, try it.
      if (!description) isImpossible = false;
      if (description && 'columns' in description) {
        isImpossible = false;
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
    if (isImpossible || this.model.isDisposed() || this.model.getValue() !== source) {
      return 'refused';
    }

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

    const text = this.model.getValue();
    const query = await this.database?.getQuery(
      getPrqlUpToStep(text, findPrqlStep(text, edit.cursor)!),
    );
    // The step can hold a value from the data, so it must not run what it hides.
    if (!query?.isSafe || query.reach === 'computed') return 'unchecked';
    return this.getOptions().isEnabled && query.reach === 'local' ? 'shown' : 'needs-run';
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
    const description = await this.database?.describe(
      part,
      new AbortController().signal,
      this.isTouched,
    );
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
      min !== null &&
        max !== null &&
        (min === max ? `always ${shorten(min)}` : `${shorten(min)} to ${shorten(max)}`),
      Number(values) > 1 && `${format(Number(values))} different`,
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

  /** Without the corrections that the compiler cannot even read. */
  private async keepReadable(source: string, fixes: PrqlFix[]): Promise<PrqlFix[]> {
    const checks = fixes.map(async ({ edits }) => {
      const result = await compilePrql(applyEdits(source, { edits })).catch(() => null);
      if (!result || result.ok) return true;
      // The next error can be in another step, or be the next thing to correct.
      const [{ message, span }] = result.errors;
      const [{ start, text }] = edits;
      const isHere = !!span && span.start >= start && span.start <= start + text.length;
      return !(isHere && /^(?:expected one of|unexpected)/i.test(message));
    });
    const areReadable = await Promise.all(checks);
    return fixes.filter((_, index) => areReadable[index]);
  }

  /** Leaves out the tables that do not have the column of an error. */
  private async nameTables(source: string, error: PrqlError): Promise<void> {
    const { relations } = getPrqlCompletionContext(source, error.span?.end ?? source.length);
    const columns = new Map<string, Set<string>>();
    for (const { alias, source: table } of relations) {
      const names = (await this.describeTable(source, table, false)).map(({ name }) =>
        name.toLowerCase(),
      );
      if (names.length > 0) columns.set(alias, new Set(names));
    }
    if (this.model.isDisposed() || this.model.getValue() !== source) return;
    this.setProblems([
      explainCompilerError(source, error, (table, column) =>
        columns.get(table)?.has(column.toLowerCase()),
      ),
    ]);
  }

  private async readLocally(query: string): Promise<(string | null)[][]> {
    if (!this.database) return [];
    return this.withTimeout((signal) => this.database!.readRows(query, signal), MAX_LOOKUP_MS);
  }

  /** The columns of a table, a file, or a name that `let` defines. */
  async describeTable(
    source: string,
    table: string,
    mayBeRemote = this.isTouched,
  ): Promise<PrqlColumn[]> {
    const main = parsePrqlPipelines(source).find(({ declaration }) => !declaration);
    const declarations = source.slice(0, main?.steps[0].start ?? 0);
    const { signal } = new AbortController();
    const description = await this.database?.describe(
      `${declarations}from ${table}`,
      signal,
      mayBeRemote,
    );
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
