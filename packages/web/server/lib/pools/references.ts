import { z } from 'zod';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import type { LocalRefs } from '../openchamber-control/local-refs.js';
import { storedId } from './names.js';

export interface SquadTarget {
  squadId?: unknown;
  squadRef?: unknown;
  squadName?: unknown;
}

type Summary = { poolId: string; title?: string | undefined; state: string };
const scope = (caller: string) => ({ caller, kind: 'squad', scope: caller });

export function squadRefs(refs: LocalRefs, owner: string, owned: () => Summary[]) {
  const issue = (id: string) => refs.issue(scope(owner), id);
  const resolve = ({ squadId, squadRef, squadName }: SquadTarget) => {
    const exact = squadId === undefined ? undefined : storedId(z.string().min(1).parse(squadId));
    if (exact && squadRef === undefined && squadName === undefined) return exact;
    const byRef = squadRef === undefined ? undefined : refs.resolve(scope(owner), z.number().int().positive().parse(squadRef));
    if (byRef === null) throw new OpenChamberControlError('Unknown squadRef. Read squad.list for this session.', 404);
    const byName = squadName === undefined ? undefined : z.string().trim().min(1).max(160).parse(squadName);
    let id = byRef;
    if (byName !== undefined || !id) {
      const all = owned();
      const matches = byName === undefined ? all : all.filter(pool => pool.title === byName);
      if (matches.length !== 1) {
        const candidates = (matches.length ? matches : all).slice(0, 10).map(({ title, state }) => ({ title, state }));
        throw new OpenChamberControlError(`Choose one squad by squadRef from squad.list. Candidates: ${JSON.stringify(candidates)}`,
          matches.length ? 409 : 404, { code: matches.length ? 'ambiguous_squad' : 'unknown_squad', candidates });
      }
      const selected = matches[0]?.poolId;
      if (id && id !== selected) throw new OpenChamberControlError('Conflicting squadRef and squadName', 400);
      id = selected;
    }
    if (!id || (exact && exact !== id)) throw new OpenChamberControlError('Conflicting squad selectors', 400);
    return id;
  };
  return { issue, resolve };
}
