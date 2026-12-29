import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { openOrchestrator } from '../orchestrator/database.js';
import { isString } from '../shared/guards.js';
import { OpenChamberControlError } from './error.js';
import type { ControlInput } from './contracts.js';
import type { operationIdentity } from './operation-identity.js';
import { operationAssignment, protectedActions } from './operation-schema.js';

const positive = z.int().positive();
const state = z.enum(['unknown', 'completed', 'failed']);
const action = z.string().refine(value => protectedActions.includes(value));
const entry = z.object({ number: positive, action, started: z.int(), state });
const row = entry.extend({
  caller: z.string(), message: z.string(), call: z.string(), fingerprint: z.string(),
  binding: z.string().nullable(), receipt: z.string().nullable(),
});
export type Operation = z.infer<typeof row>;
type Identity = ReturnType<typeof operationIdentity>;

export const assignmentsQuery = `WITH matches AS (
  SELECT ${operationAssignment} AS assignmentId, min(number) AS first, count(*) AS total
  FROM control_operations INDEXED BY control_operation_assignment
  WHERE caller=? AND ${operationAssignment} IN (SELECT value FROM json_each(?))
  GROUP BY ${operationAssignment}
)
SELECT matches.assignmentId,matches.total,o.* FROM matches
JOIN control_operations o ON o.caller=? AND o.number=matches.first`;

const listInput = z.strictObject({
  action: z.literal('operation.list').optional(),
  filterAction: action.optional(), state: state.optional(), limit: positive.max(50).default(10), before: positive.optional(),
});
const readInput = z.strictObject({
  action: z.literal('operation.read').optional(), operation: positive, raw: z.boolean().default(false),
});

export function summary({ number, action, state, started }: z.infer<typeof entry>) {
  return { operation: number, action, state, started };
}

export function createOperationStore(dataDir: string) {
  let connection: SqliteConnection | undefined;
  let closed = false;
  const open = () => {
    if (closed) throw new OpenChamberControlError('Operation history has stopped.', 503);
    return connection ??= openOrchestrator(dataDir);
  };
  const get = (caller: string, number: number) => {
    const found = open().get('SELECT * FROM control_operations WHERE caller=? AND number=?', [caller, number]);
    if (!found) throw new OpenChamberControlError('Unknown operation in this session.', 404);
    return row.parse(found);
  };

  function claim(identity: Identity, name: string, fingerprint: string, binding: string) {
    const db = open();
    const { caller, message, call } = identity;
    return db.transaction(() => {
      const old = db.get('SELECT * FROM control_operations WHERE caller=? AND message=? AND call=?', [caller, message, call]);
      if (old) {
        const operation = row.parse(old);
        if (operation.action !== name || operation.fingerprint !== fingerprint) {
          throw new OpenChamberControlError('This tool call already has a different request.', 409, { code: 'operation_conflict' });
        }
        return { operation, fresh: false };
      }
      const number = positive.parse(db.get('SELECT coalesce(max(number),0)+1 AS n FROM control_operations WHERE caller=?', [caller])?.n);
      db.run(`INSERT INTO control_operations(caller,number,message,call,action,fingerprint,started,state,binding)
        VALUES(?,?,?,?,?,?,?,'unknown',?)`, [caller, number, message, call, name, fingerprint, Date.now(), binding]);
      return { operation: get(caller, number), fresh: true };
    });
  }

  function save(operation: Operation) {
    open().run(`UPDATE control_operations SET state=?,binding=?,receipt=? WHERE caller=? AND number=? AND state='unknown'`,
      [operation.state, operation.binding, operation.receipt, operation.caller, operation.number]);
  }

  function list(caller: string, input: ControlInput) {
    const parsed = listInput.safeParse(input);
    if (!parsed.success) throw new OpenChamberControlError('Use filterAction, state, a limit from 1 to 50 or a positive before number.', 400);
    const { filterAction, state, limit, before } = parsed.data;
    const records = open().all(`SELECT number,action,state,started FROM control_operations WHERE caller=?${filterAction ? ' AND action=?' : ''}${state ? ' AND state=?' : ''}
      ${before ? 'AND number<?' : ''} ORDER BY number DESC LIMIT ?`,
    [caller, ...(filterAction ? [filterAction] : []), ...(state ? [state] : []), ...(before ? [before] : []), limit + 1]);
    const operations = records.slice(0, limit).map(item => summary(entry.parse(item)));
    return { operations, ...(records.length > limit && { before: operations.at(-1)?.operation }) };
  }

  function read(caller: string, input: ControlInput) {
    const parsed = readInput.safeParse(input);
    if (!parsed.success) throw new OpenChamberControlError('Use the operation number from operation.list and optional raw:true.', 400);
    return { operation: get(caller, parsed.data.operation), raw: parsed.data.raw };
  }

  function assignments(caller: string, ids: string[]) {
    const found = new Map<string, Operation | 'ambiguous' | 'unknown'>();
    for (const record of open().all(assignmentsQuery, [caller, JSON.stringify(ids), caller])) {
      if (!isString(record.assignmentId)) continue;
      found.set(record.assignmentId, record.total === 1 ? row.safeParse(record).data ?? 'unknown' : 'ambiguous');
    }
    return found;
  }

  return {
    claim, get, save, list, read, assignments,
    close() {
      closed = true;
      connection?.close();
      connection = undefined;
    },
  };
}
