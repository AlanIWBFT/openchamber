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
  lookup(scope: LocalRefScope, id: string): number | null;
  resolve(scope: LocalRefScope, ref: number): string | null;
}

export function localRefs(db: SqliteConnection): LocalRefs {
  const lookup = ({ caller, kind, scope }: LocalRefScope, id: string) => {
    const ref = db.get('SELECT ref FROM local_refs WHERE caller=? AND kind=? AND scope=? AND id=?', [caller, kind, scope, id])?.ref;
    return ref === undefined ? null : number.parse(ref);
  };
  return {
    lookup,
    issue(identity, id) {
      const { caller, kind, scope } = identity;
      if (!caller || !kind || !id) throw new Error('Missing local reference identity');
      const params = [caller, kind, scope, id];
      let ref = lookup(identity, id);
      if (ref === null) {
        db.run(`INSERT INTO local_refs(caller,kind,scope,id,ref)
          VALUES(?,?,?,?,(SELECT coalesce(max(ref),0)+1 FROM local_refs WHERE caller=? AND kind=?))
          ON CONFLICT(caller,kind,scope,id) DO NOTHING`, [...params, caller, kind]);
        ref = lookup(identity, id);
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
    lookup: (scope, id) => open().lookup(scope, id),
    resolve: (scope, ref) => open().resolve(scope, ref),
    close() {
      db?.close();
      db = undefined;
    },
  };
}
