import type { User } from '@supabase/supabase-js';

/** A recorded PostgREST call made through {@link createFakeSupabase}. */
export type FakeQueryCall = {
  /** Table name, or `rpc/<function>` for a database function call. */
  table: string;
  columns?: string;
  head?: boolean;
  count?: string;
  filters: Record<string, unknown>;
  ins: Record<string, unknown[]>;
  update?: Record<string, unknown>;
  insert?: Record<string, unknown>;
  delete?: boolean;
  /** Arguments of a database function call. */
  args?: Record<string, unknown>;
  range?: [number, number];
  /** The caller asked for one row instead of a list. */
  single?: boolean;
};

/** A recorded Supabase Auth admin call that changes accounts. */
export type FakeAuthChange =
  | { type: 'createUser'; attributes: Record<string, unknown> }
  | { type: 'deleteUser'; userId: string };

export type FakeQueryResult = { data?: unknown; error?: unknown; count?: number | null };

class FakeQuery {
  constructor(
    private readonly call: FakeQueryCall,
    private readonly resolve: (call: FakeQueryCall) => FakeQueryResult
  ) {}

  select(columns: string, options?: { head?: boolean; count?: string }) {
    this.call.columns = columns;
    if (options?.count) this.call.count = options.count;
    if (options?.head) this.call.head = true;
    return this;
  }

  eq(column: string, value: unknown) {
    this.call.filters[column] = value;
    return this;
  }

  is(column: string, value: unknown) {
    this.call.filters[column] = value;
    return this;
  }

  in(column: string, values: unknown[]) {
    this.call.ins[column] = values;
    return this;
  }

  order() {
    return this;
  }

  range(from: number, to: number) {
    this.call.range = [from, to];
    return this;
  }

  update(values: Record<string, unknown>) {
    this.call.update = values;
    return this;
  }

  insert(values: Record<string, unknown>) {
    this.call.insert = values;
    return this;
  }

  delete() {
    this.call.delete = true;
    return this;
  }

  single() {
    this.call.single = true;
    return Promise.resolve(this.result());
  }

  maybeSingle() {
    this.call.single = true;
    return Promise.resolve(this.result());
  }

  then<T>(onFulfilled: (result: FakeQueryResult) => T, onRejected?: (reason: unknown) => T) {
    return Promise.resolve(this.result()).then(onFulfilled, onRejected);
  }

  private result(): FakeQueryResult {
    return { data: null, error: null, ...this.resolve(this.call) };
  }
}

/**
 * Minimal Supabase admin-client stand-in for route tests. Every query is
 * recorded in `calls` and answered by `resolve`, keyed on table and filters.
 * `accounts` backs the Auth admin API; account changes are recorded in
 * `authChanges` and not applied.
 */
export function createFakeSupabase(
  resolve: (call: FakeQueryCall) => FakeQueryResult,
  usersByToken: Record<string, string> = {},
  accounts: User[] = []
) {
  const calls: FakeQueryCall[] = [];
  const authChanges: FakeAuthChange[] = [];
  const client = {
    auth: {
      getUser: async (token: string) => {
        const id = usersByToken[token];
        return id ? { data: { user: { id } }, error: null } : { data: { user: null }, error: new Error('invalid') };
      },
      admin: {
        listUsers: async ({ page, perPage }: { page: number; perPage: number }) => ({
          data: { users: accounts.slice((page - 1) * perPage, page * perPage) },
          error: null,
        }),
        getUserById: async (userId: string) => ({
          data: { user: accounts.find((account) => account.id === userId) ?? null },
          error: null,
        }),
        createUser: async (attributes: Record<string, unknown>) => {
          authChanges.push({ type: 'createUser', attributes });
          return {
            data: { user: { ...attributes, id: 'new-user', created_at: '2026-01-01T00:00:00Z' } },
            error: null,
          };
        },
        deleteUser: async (userId: string) => {
          authChanges.push({ type: 'deleteUser', userId });
          return { data: {}, error: null };
        },
      },
    },
    from: (table: string) => {
      const call: FakeQueryCall = { table, filters: {}, ins: {} };
      calls.push(call);
      return new FakeQuery(call, resolve);
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      const call: FakeQueryCall = { table: `rpc/${name}`, filters: {}, ins: {}, args };
      calls.push(call);
      return new FakeQuery(call, resolve);
    },
  };
  return { client, calls, authChanges };
}
