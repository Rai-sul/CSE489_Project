/**
 * An in-memory stand-in for the Supabase client, for unit tests.
 *
 * It runs the server's query-builder chains against rows a test sets up and
 * records every call. Filters behave like PostgREST's (eq and neq never match
 * NULL), so a row the query drops proves the filter was sent. Writes are
 * recorded, not applied; an insert hands its rows back with generated ids.
 * A method the server starts using that isn't here fails loudly.
 *
 *   vi.mock('../../src/config/supabase', async () => {
 *     const { fakeSupabase } = await import('./helpers/fakeSupabase');
 *     return { supabase: fakeSupabase.client, supabaseAdmin: fakeSupabase.client };
 *   });
 */
type Row = Record<string, any>;

export interface FakeCall {
  table: string;
  method: string;
  args: unknown[];
}

export interface FakeWrite {
  table: string;
  verb: 'insert' | 'update' | 'delete';
  values: unknown;
  filters: Array<{ method: string; args: unknown[] }>;
}

export interface FakeRpcResult {
  data?: unknown;
  error?: { message: string; code?: string } | null;
}

const cellOf = (row: Row, column: string) => row[column] ?? null;

// Splits 'a,b,and(c,d)' at top-level commas only.
function topLevelTerms(expr: string): string[] {
  const terms: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of expr) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      terms.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  terms.push(current);
  return terms;
}

// One term of .or('col.op.value,...'), or an and(...) group of them.
function orTerm(row: Row, term: string): boolean {
  const group = /^and\((.*)\)$/.exec(term);
  if (group) return topLevelTerms(group[1]).every((inner) => orTerm(row, inner));
  const [column, op, ...rest] = term.split('.');
  const value = rest.join('.');
  const cell = cellOf(row, column);
  if (op === 'is') return cell === (value === 'null' ? null : value);
  if (op === 'neq') return cell !== null && String(cell) !== value;
  if (op === 'eq') return cell !== null && String(cell) === value;
  throw new Error(`fake supabase: unsupported or() operator "${op}"`);
}

export function createFakeSupabase() {
  const tables: Record<string, Row[]> = {};
  const calls: FakeCall[] = [];
  const writes: FakeWrite[] = [];
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const rpcResults: Record<string, FakeRpcResult> = {};
  // A table named here fails every read, as when the database is unreachable.
  const readErrors: Record<string, { message: string; code?: string }> = {};
  let nextId = 1;

  function from(table: string) {
    let rows = [...(tables[table] ?? [])];
    let write: FakeWrite | null = null;
    let inserted: Row[] | null = null;

    const filter = (method: string, args: unknown[], keep: (row: Row) => boolean) => {
      calls.push({ table, method, args });
      if (write) write.filters.push({ method, args });
      else rows = rows.filter(keep);
      return builder;
    };
    const startWrite = (verb: FakeWrite['verb'], values: unknown) => {
      calls.push({ table, method: verb, args: [values] });
      write = { table, verb, values, filters: [] };
      writes.push(write);
      return builder;
    };
    const resultRows = (): Row[] => inserted ?? (write ? [] : rows);
    const readError = () => (write ? null : readErrors[table] ?? null);

    const builder: any = {
      select: (...args: unknown[]) => {
        calls.push({ table, method: 'select', args });
        return builder;
      },
      insert: (values: Row | Row[]) => {
        inserted = (Array.isArray(values) ? values : [values]).map((row) => ({ id: `${table}-${nextId++}`, ...row }));
        return startWrite('insert', values);
      },
      update: (values: Row) => startWrite('update', values),
      delete: () => startWrite('delete', null),
      eq: (column: string, value: unknown) => filter('eq', [column, value], (row) => cellOf(row, column) === value),
      neq: (column: string, value: unknown) =>
        filter('neq', [column, value], (row) => cellOf(row, column) !== null && row[column] !== value),
      in: (column: string, values: unknown[]) => filter('in', [column, values], (row) => values.includes(row[column])),
      is: (column: string, value: unknown) => filter('is', [column, value], (row) => cellOf(row, column) === value),
      gt: (column: string, value: any) => filter('gt', [column, value], (row) => cellOf(row, column) !== null && row[column] > value),
      gte: (column: string, value: any) => filter('gte', [column, value], (row) => cellOf(row, column) !== null && row[column] >= value),
      lt: (column: string, value: any) => filter('lt', [column, value], (row) => cellOf(row, column) !== null && row[column] < value),
      lte: (column: string, value: any) => filter('lte', [column, value], (row) => cellOf(row, column) !== null && row[column] <= value),
      or: (expr: string) => filter('or', [expr], (row) => topLevelTerms(expr).some((term) => orTerm(row, term))),
      not: (column: string, op: string, value: unknown) =>
        filter('not', [column, op, value], (row) => {
          if (op === 'is' || op === 'eq') return cellOf(row, column) !== value;
          if (op === 'in') {
            const list = String(value).replace(/^\(|\)$/g, '').split(',').map((item) => item.replace(/^"|"$/g, ''));
            return !list.includes(String(row[column]));
          }
          throw new Error(`fake supabase: unsupported not() operator "${op}"`);
        }),
      order: () => builder,
      limit: (count: number) => {
        rows = rows.slice(0, count);
        return builder;
      },
      single: async () => {
        if (readError()) return { data: null, error: readError() };
        const [first] = resultRows();
        return first ? { data: first, error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
      },
      maybeSingle: async () => (readError() ? { data: null, error: readError() } : { data: resultRows()[0] ?? null, error: null }),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(
          readError() ? { data: null, error: readError() } : { data: write && !inserted ? null : resultRows(), error: null }
        ).then(resolve, reject),
    };
    return builder;
  }

  const client = {
    from,
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      const result = rpcResults[name] ?? {};
      return { data: result.data ?? null, error: result.error ?? null };
    },
  };

  function reset() {
    for (const key of Object.keys(tables)) delete tables[key];
    for (const key of Object.keys(rpcResults)) delete rpcResults[key];
    for (const key of Object.keys(readErrors)) delete readErrors[key];
    calls.length = 0;
    writes.length = 0;
    rpcCalls.length = 0;
    nextId = 1;
  }

  /** Writes to one table, optionally of one kind. */
  const writesTo = (table: string, verb?: FakeWrite['verb']) =>
    writes.filter((w) => w.table === table && (!verb || w.verb === verb));

  return { tables, calls, writes, rpcCalls, rpcResults, readErrors, client, reset, writesTo };
}

/** One shared fake per test file: the mocked module and the test import the same instance. */
export const fakeSupabase = createFakeSupabase();
