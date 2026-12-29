import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { openOrchestrator } from '../orchestrator/database.js';

const number = z.int().positive();
const identifier = z.string().min(1);

export interface LocalRefScope {
  caller: string;
  kind: string;
  scope: string;
}

export interface LocalRefs {
  issue(scope: LocalRefScope, id: string): number;
  resolve(scope: LocalRefScope, ref: number): string | null;
}

export function localRefs(db: SqliteConnection): LocalRefs {
  return {
    issue({ caller, kind, scope }, id) {
      if (!caller || !kind || !id) throw new Error('Missing local reference identity');
      const params = [caller, kind, scope, id];
      const find = () => db.get('SELECT ref FROM local_refs WHERE caller=? AND kind=? AND scope=? AND id=?', params)?.ref;
      let ref = find();
      if (ref === undefined) {
        db.run(`INSERT INTO local_refs(caller,kind,scope,id,ref)
          VALUES(?,?,?,?,(SELECT coalesce(max(ref),0)+1 FROM local_refs WHERE caller=? AND kind=?))
          ON CONFLICT(caller,kind,scope,id) DO NOTHING`, [...params, caller, kind]);
        ref = find();
      }
      return number.parse(ref);
    },
    resolve({ caller, kind, scope }, ref) {
      if (!Number.isSafeInteger(ref) || ref < 1) return null;
      const id = db.get('SELECT id FROM local_refs WHERE caller=? AND kind=? AND scope=? AND ref=?', [caller, kind, scope, ref])?.id;
      return id === undefined ? null : identifier.parse(id);
    },
  };
}

export function openLocalRefs(dataDir: string): LocalRefs & { close(): void } {
  let db: SqliteConnection | undefined;
  const open = () => localRefs(db ??= openOrchestrator(dataDir));
  return {
    issue: (scope, id) => open().issue(scope, id),
    resolve: (scope, ref) => open().resolve(scope, ref),
    close() {
      db?.close();
      db = undefined;
    },
  };
}
