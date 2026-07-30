import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { sourceRootFor } from '../../../scripts/lib/fork-server-inputs.mjs';
import { addRetryKind, addSessionModel, RETRY_HOOK, SUMMARY_CONTEXT, SUMMARY_HOOK } from './retry-kind-plugin.mjs';

const PREPARE = 'Effect.fn("SessionModelRequest.prepare")(function* (kind, input, shape) {';

describe('addRetryKind', () => {
  test('tells the retry hook the request kind and keeps the decision the hook makes', async () => {
    const source = `export const make = (kind, hooks, Effect) => ({ retry: (event) => ${RETRY_HOOK} }); // ${PREPARE}`;
    const { make } = await import(`data:text/javascript,${encodeURIComponent(addRetryKind(source))}`);
    const hooks = {
      trigger: (_domain, _name, event) => {
        if (event.kind === 'compaction') event.decision = { retry: true, delay: 0 };
        return { pipe: () => event };
      },
    };
    const event = { attempt: 2, decision: { retry: false } };
    make('compaction', hooks, {}).retry(event);
    expect(event).toEqual({ attempt: 2, kind: 'compaction', decision: { retry: true, delay: 0 } });
  });

  test("tells the retry hook of a summary the session's resolved model", async () => {
    const source = `export const select = (context, model) => ({ ${SUMMARY_CONTEXT} });
export const deliver = (context, prepared) => ({ ${SUMMARY_HOOK} }); // Effect.fn("SessionCompaction.compact")`;
    const { select, deliver } = await import(`data:text/javascript,${encodeURIComponent(addSessionModel(source))}`);
    const own = { ref: { providerID: 'anthropic', id: 'claude-opus' } };
    const separate = { ref: { providerID: 'anthropic', id: 'claude-haiku' } };
    for (const model of [own, separate]) {
      const event = { decision: { retry: false } };
      deliver(select({ model: own }, model).context, { retry: (seen) => { seen.decision = { retry: true, delay: 0 }; } }).hook(event);
      expect(event).toEqual({ sessionModel: own.ref, decision: { retry: true, delay: 0 } });
    }
  });

  test.each([['model-request', addRetryKind], ['compaction', addSessionModel]])('rewrites the fork session module %s once', (name, rewrite) => {
    const root = sourceRootFor(path.resolve(import.meta.dirname, '../../..'), process.env);
    const source = fs.readFileSync(path.join(root, 'packages/core/src/session', `${name}.ts`), 'utf8');
    expect(rewrite(source)).toContain('Object.assign(event,');
  });

  test('refuses a request builder whose retry hook changed, and leaves other code alone', () => {
    expect(() => addRetryKind(PREPARE)).toThrow('Cannot find the OpenCode session retry hook');
    expect(addRetryKind('const a = 1;')).toBeUndefined();
    expect(() => addSessionModel('Effect.fn("SessionCompaction.compact")')).toThrow('Cannot find the OpenCode compaction model');
    expect(addSessionModel('const a = 1;')).toBeUndefined();
  });
});
