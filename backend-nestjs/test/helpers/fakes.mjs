/**
 * Shared test doubles: an in-memory TypeORM-ish repository and loaders for
 * the compiled backend (tests run against dist/, `npm run build` first).
 */
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DIST = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist')).href;

export const load = (path) => import(`${DIST}/${path}`);

function matchesValue(actual, expected) {
  if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
    const type = expected._type;
    const value = expected._value;
    if (Array.isArray(value) && (type === 'in' || type === undefined)) return value.includes(actual);
    if (type === 'lessThan') return actual != null && actual < value;
    if (type === 'lessThanOrEqual') return actual != null && actual <= value;
    if (type === 'moreThan') return actual != null && actual > value;
    if (type === 'moreThanOrEqual') return actual != null && actual >= value;
    if (type === 'isNull') return actual === null || actual === undefined;
    if (type === 'between') return actual != null && actual >= value[0] && actual <= value[1];
    if (type === 'not') return !matchesValue(actual, value);
  }
  if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
  if (typeof actual === 'string' && typeof expected === 'string') return actual.toLowerCase() === expected.toLowerCase();
  return actual === expected;
}

export function fakeRepo(idField) {
  const rows = new Map();
  const matches = (row, where) =>
    (Array.isArray(where) ? where : [where || {}]).some((clause) =>
      Object.entries(clause).every(([key, expected]) => matchesValue(row[key], expected)),
    );
  const sortRows = (list, order) => {
    if (!order) return list;
    const [[key, direction]] = Object.entries(order);
    const sign = String(direction).toUpperCase() === 'DESC' ? -1 : 1;
    return [...list].sort((a, b) => (a[key] > b[key] ? sign : a[key] < b[key] ? -sign : 0));
  };
  const repo = {
    rows,
    all: () => [...rows.values()],
    create: (data) => ({ ...data }),
    save: async (entity) => {
      if (Array.isArray(entity)) return Promise.all(entity.map((item) => repo.save(item)));
      if (!entity[idField]) entity[idField] = randomUUID();
      const existing = rows.get(entity[idField]);
      rows.set(entity[idField], existing ? Object.assign(existing, entity) : entity);
      return rows.get(entity[idField]);
    },
    findOne: async ({ where, order } = {}) => sortRows([...rows.values()].filter((row) => matches(row, where)), order)[0] ?? null,
    findOneBy: async (where) => [...rows.values()].find((row) => matches(row, where)) ?? null,
    find: async ({ where, take, skip, order } = {}) => {
      let found = sortRows([...rows.values()].filter((row) => matches(row, where)), order);
      if (skip) found = found.slice(skip);
      return take ? found.slice(0, take) : found;
    },
    findAndCount: async (options = {}) => {
      const all = [...rows.values()].filter((row) => matches(row, options.where));
      return [await repo.find(options), all.length];
    },
    count: async ({ where } = {}) => [...rows.values()].filter((row) => matches(row, where)).length,
    update: async (where, changes) => {
      let affected = 0;
      for (const row of rows.values()) {
        if (matches(row, where)) {
          Object.assign(row, changes);
          affected += 1;
        }
      }
      return { affected };
    },
    delete: async (where) => {
      let affected = 0;
      for (const [id, row] of rows) {
        if (matches(row, where)) {
          rows.delete(id);
          affected += 1;
        }
      }
      return { affected };
    },
    insert: async (entity) => repo.save(entity),
  };
  return repo;
}

/** Collects audit events instead of writing them. */
export function fakeAudit() {
  const events = [];
  return { events, record: (event) => events.push(event), flush: async () => undefined };
}

export function fakeMail() {
  const sent = [];
  return { sent, isConfigured: true, send: async (message) => (sent.push(message), { status: 'sent' }) };
}

/** Run `fn`; assert it rejects with an HTTP status. */
export async function expectStatus(promiseOrFn, status, message) {
  try {
    await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
  } catch (error) {
    const actual = typeof error?.getStatus === 'function' ? error.getStatus() : error?.status;
    if (actual !== status) throw new Error(`${message || 'expected rejection'}: got status ${actual} (${error?.message})`);
    return error;
  }
  throw new Error(`${message || 'expected rejection'}: promise resolved`);
}
