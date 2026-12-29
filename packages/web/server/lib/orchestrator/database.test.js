import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadSqliteOpener } from '../message-search/sqlite.js';
import { create, projection } from '../pools/queue.js';
import { createPoolStore } from '../pools/store.js';
import { createLeadJournal } from '../session-lead/journal.js';
import { openWatchStore } from '../watch/store.js';
import { openOrchestrator } from './database.js';
import { localRefs, openLocalRefs } from '../openchamber-control/local-refs.js';
import { assignmentsQuery } from '../openchamber-control/operation-store.js';

let directory;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-')); });
afterEach(() => rmSync(directory, { force: true, recursive: true }));

const scope = { caller: 'owner', kind: 'session', scope: 'owner' };

const indexes = ['control_operation_assignment', 'lead_assignment_direction', 'lead_fact_assignment'];
const assignmentIndexes = db => db.all("SELECT name FROM sqlite_schema WHERE type='index' AND name IN (?,?,?) ORDER BY name", indexes).map(row => row.name);

it('adds missing indexes atomically on v12 and retries without changing old or malformed receipts', () => {
  const db = openOrchestrator(directory);
  const rows = handle => handle.all('SELECT * FROM control_operations ORDER BY number');
  for (const name of indexes) db.exec(`DROP INDEX ${name}`);
  db.exec('CREATE TABLE lead_fact_assignment(conflict TEXT)');
  for (const [i, receipt] of [null, '{bad', '{"assignmentId":"one"}', '{"assignmentId":"two"}'].entries()) {
    db.run("INSERT INTO control_operations VALUES('owner',?,'m',?,'session.send','hash',1,'unknown',NULL,?)", [i + 1, String(i), receipt]);
  }
  const before = rows(db);
  db.close();
  expect(() => openOrchestrator(directory)).toThrow(/lead_fact_assignment/);
  const raw = loadSqliteOpener()(join(directory, 'openchamber.sqlite'));
  try {
    expect(raw.get('PRAGMA user_version').user_version).toBe(12);
    expect(assignmentIndexes(raw)).toEqual([]);
    expect(rows(raw)).toEqual(before);
    raw.exec('DROP TABLE lead_fact_assignment');
  } finally {
    raw.close();
  }
  const upgraded = openOrchestrator(directory);
  try {
    expect(upgraded.get('PRAGMA user_version').user_version).toBe(12);
    expect(rows(upgraded)).toEqual(before);
    const args = ['owner', '["one","two"]', 'owner'];
    expect(upgraded.all(assignmentsQuery, args).map(row => row.number).sort()).toEqual([3, 4]);
    const plan = upgraded.all(`EXPLAIN QUERY PLAN ${assignmentsQuery}`, args).map(row => row.detail).join('\n');
    expect(plan).toMatch(/SEARCH control_operations USING (?:COVERING )?INDEX control_operation_assignment .*caller=\? AND <expr>=\?/);
    expect(plan).toMatch(/SEARCH o USING PRIMARY KEY .*caller=\? AND number=\?/);
    for (const [query, index] of [
      ['SELECT id FROM lead_assignments WHERE owner=? AND direction=? ORDER BY sent DESC,id DESC LIMIT 20', 'lead_assignment_direction'],
      ["SELECT id FROM lead_facts WHERE owner=? AND json_extract(body,'$.assignment.id')=? ORDER BY sequence DESC LIMIT 20", 'lead_fact_assignment'],
    ]) {
      expect(upgraded.all(`EXPLAIN QUERY PLAN ${query}`, ['owner', 'one']).map(row => row.detail).join()).toContain(index);
    }
  } finally {
    upgraded.close();
  }
});

it('fills each gap in v12 and reopens with all indexes while another connection holds the write lock', () => {
  const db = openOrchestrator(directory);
  try {
    expect(db.get('PRAGMA user_version').user_version).toBe(12);
    expect(assignmentIndexes(db)).toEqual(indexes);
    for (const name of indexes) {
      db.exec(`DROP INDEX ${name}`);
      openOrchestrator(directory).close();
      expect(assignmentIndexes(db)).toEqual(indexes);
    }
    db.transaction(() => openOrchestrator(directory).close());
  } finally {
    db.close();
  }
});

it('upgrades v11 atomically and keeps existing memberships and unknown future versions intact', () => {
  const old = openOrchestrator(directory);
  old.exec('DROP INDEX lead_assignment_direction; DROP INDEX lead_fact_assignment');
  old.exec(`DROP TABLE local_refs; DROP TABLE board_calls; DROP TABLE control_operations;
    INSERT INTO board_reviewers VALUES('reviewer'); PRAGMA user_version=11;
    CREATE TABLE control_operations(unsupported TEXT);`);
  old.close();
  expect(() => openOrchestrator(directory)).toThrow(/control_operations/);
  const raw = loadSqliteOpener()(join(directory, 'openchamber.sqlite'));
  try {
    expect(raw.get('PRAGMA user_version').user_version).toBe(11);
    expect(raw.all("SELECT name FROM sqlite_master WHERE name IN ('local_refs','board_calls')")).toEqual([]);
    raw.exec('DROP TABLE control_operations');
  } finally {
    raw.close();
  }
  const db = openOrchestrator(directory);
  try {
    expect(db.get('PRAGMA user_version').user_version).toBe(12);
    expect(assignmentIndexes(db)).toEqual(indexes);
    expect(db.get('SELECT session FROM board_reviewers').session).toBe('reviewer');
    expect(db.all("SELECT name FROM sqlite_master WHERE name IN ('local_refs','board_calls','control_operations')")).toHaveLength(3);
    db.exec('PRAGMA user_version=13');
    expect(() => openOrchestrator(directory)).toThrow(/Unsupported/);
    expect(db.get('PRAGMA user_version').user_version).toBe(13);
  } finally {
    db.close();
  }
});

it('keeps issued numbers in the caller and kind across scope changes, transactions and restarts', () => {
  const db = openOrchestrator(directory);
  const refs = localRefs(db);
  try {
    expect(refs.lookup(scope, 'second')).toBeNull();
    expect(db.transaction(() => refs.issue(scope, 'first'))).toBe(1);
    expect(() => db.transaction(() => {
      refs.issue(scope, 'uncommitted');
      throw new Error('rollback');
    })).toThrow('rollback');
    expect(refs.resolve(scope, 2)).toBeNull();
  } finally {
    db.close();
  }
  const next = openLocalRefs(directory);
  try {
    for (const other of [{ ...scope, caller: 'peer' }, { ...scope, kind: 'watch' }, { ...scope, scope: 'replaced' }]) {
      expect(next.resolve(other, 1)).toBeNull();
      const issued = next.issue(other, 'second');
      expect(next.resolve(other, issued)).toBe('second');
      if (other.scope === 'replaced') expect(issued).toBeGreaterThan(1);
    }
    expect(next.issue(scope, 'first')).toBe(1);
    expect(next.resolve(scope, 1)).toBe('first');
    expect(next.lookup(scope, 'first')).toBe(1);
    expect(next.lookup(scope, 'second')).toBeNull();
    expect(next.issue(scope, 'third')).toBeGreaterThan(2);
    for (const bad of [true, null, 0, -1, 1.1, '1', Number.MAX_SAFE_INTEGER + 1]) expect(next.resolve(scope, bad)).toBeNull();
  } finally {
    next.close();
  }
});

it('serializes concurrent first opens and allocation from independent writers', async () => {
  const loader = new URL('../../../scripts/register-server-sources.mjs', import.meta.url);
  const module = new URL('../openchamber-control/local-refs.ts', import.meta.url);
  const script = `
    import { openLocalRefs } from '${module.href}';
    const refs = openLocalRefs(process.argv[1]);
    try {
      const issue = id => refs.issue(${JSON.stringify(scope)}, id);
      console.log(JSON.stringify([issue("common"), issue(process.argv[2])]));
    } finally { refs.close() }
  `;
  const results = await Promise.all(['a', 'b', 'c', 'd'].map(async id => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', loader.href, '--input-type=module', '-e', script, directory, id]);
    return JSON.parse(stdout);
  }));
  expect(new Set(results.map(([same]) => same)).size).toBe(1);
  expect(new Set(results.flat()).size).toBe(5);
}, 15_000);

it('keeps all three services in one file and closes their connections independently', () => {
  const journal = createLeadJournal(directory, Error);
  const pools = createPoolStore(directory);
  const watch = openWatchStore(directory, Date.now);
  try {
    journal.add('owner', { topic: 'Schedule', decision: 'Wait', reason: 'Review' }, 1);
    watch.replace('owner', 'watch', { mode: 'immediate' });
    const pool = create('owner', directory, { goal: 'Inspect', approvedModels: ['provider/model'] });
    pools.transaction(save => save(pool));
    journal.close();
    expect(watch.subscriptions('owner')).toHaveLength(1);
    expect(pools.active()[0].poolId).toBe(pool.poolId);
    expect(journal.page('owner').decisions[0].decision).toBe('Wait');
  } finally {
    journal.close();
    pools.close();
    watch.close();
  }
  expect(readdirSync(directory).filter(name => !name.startsWith('openchamber.sqlite-'))).toEqual(['openchamber.sqlite']);
});

it('rolls back failed imports, keeps the event cursor and never replays retained stores', () => {
  const open = loadSqliteOpener();
  mkdirSync(join(directory, 'watch'));
  const watch = open(join(directory, 'watch/watch.sqlite'));
  watch.exec(`
    CREATE TABLE subscriptions(owner,id,due,payload);
    CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT,owner,id,watch,child,deferred,pending,batch,payload);
    CREATE TABLE deliveries(id,owner,payload);
    INSERT INTO deliveries VALUES('pending','owner','{}');
    INSERT INTO events(seq) VALUES(100);
    DELETE FROM events;
  `);
  watch.close();
  const path = join(directory, 'pools.sqlite');
  writeFileSync(path, 'invalid database');
  expect(() => openOrchestrator(directory)).toThrow();
  const failed = open(join(directory, 'openchamber.sqlite'));
  expect(failed.get('PRAGMA user_version').user_version).toBe(0);
  expect(failed.all('SELECT name FROM sqlite_master')).toEqual([]);
  failed.close();
  rmSync(path);
  const old = open(path);
  const pool = create('owner', directory, { goal: 'Inspect', approvedModels: ['provider/model'] });
  pool.knowledge.push({ source: 'owner', text: 'Keep this fact' });
  old.exec('CREATE TABLE pools(id,owner,active,body,summary)');
  old.run('INSERT INTO pools VALUES(?,?,?,?,?)', [pool.poolId, pool.owner, 1, JSON.stringify(pool), JSON.stringify(projection(pool))]);
  old.close();
  const db = openOrchestrator(directory);
  try {
    expect(db.get('SELECT body FROM pool_facts').body).toBe('Keep this fact');
    expect(db.get('SELECT id FROM watch_deliveries').id).toBe('pending');
    db.run("INSERT INTO watch_events(payload) VALUES('{}')");
    expect(db.get('SELECT seq FROM watch_events').seq).toBe(101);
    db.run('DELETE FROM watch_deliveries');
  } finally {
    db.close();
  }
  const reopened = openWatchStore(directory, Date.now);
  expect(reopened.hasDelivery('pending')).toBe(false);
  reopened.close();
  const original = open(join(directory, 'watch/watch.sqlite'));
  expect(original.get('SELECT id FROM deliveries').id).toBe('pending');
  original.close();
});
