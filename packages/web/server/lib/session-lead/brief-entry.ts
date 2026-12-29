import { z } from 'zod';
import { readBriefDocument, renderBrief, withoutBindings } from './brief-document.js';
import type { LeadBriefStore } from './brief-store.js';
import type { LeadJournal } from './journal.js';
import type { Lead } from './metadata.js';
import { directionSchema } from './directions.js';

interface LeadBriefEntryOptions {
  briefs: Pick<LeadBriefStore, 'read' | 'readDelivered' | 'writeDelivered'>;
  journal: LeadJournal;
}

const snapshotHeader = /^<!-- lead entry v1:(.*) -->\r?\n/;
export const isLegacySnapshot = (body: string | null) => body !== null && !snapshotHeader.test(body);
const omitted = z.array(z.tuple([z.string(), z.int().positive()]));
const snapshot = z.tuple([z.number(), omitted]);
type Omitted = z.infer<typeof omitted>;

const recoverable = (journal: LeadJournal, owner: string, lead: Lead, candidates: Omitted) => {
  const safe = new Set<string>();
  if (!lead.digest || !candidates.length) return safe;
  const visible = new Set(lead.digest.tracks.map(track => track.id));
  for (const card of lead.digest.questions) if (card.directionId) visible.add(card.directionId);
  const rows = journal.database().all(`
    SELECT r.id, t.body FROM json_each(?) c
    CROSS JOIN local_refs r ON r.caller=? AND r.kind='direction' AND r.scope=r.caller
      AND r.id=json_extract(c.value,'$[0]') AND r.ref=json_extract(c.value,'$[1]')
    CROSS JOIN lead_directions t ON t.owner=r.caller AND t.id=r.id
    WHERE NOT EXISTS (
      SELECT 1 FROM lead_decisions d WHERE d.owner=r.caller AND json_extract(d.body,'$.directionId')=json_extract(c.value,'$[0]')
        AND NOT EXISTS (SELECT 1 FROM lead_decisions n WHERE n.owner=d.owner AND n.supersedes=d.id))
      AND r.id NOT IN (
        SELECT json_extract(e.value,'$.directionId') FROM lead_pending_answers p, json_each(p.body) e
        WHERE p.owner=? AND json_extract(e.value,'$.directionId') IS NOT NULL)`, [JSON.stringify(candidates), owner, owner]);
  for (const { id, body } of rows) {
    const record = directionSchema.parse(JSON.parse(String(body)));
    if (record.id !== id || record.mark !== lead.at || visible.has(record.id)) continue;
    if (record.closedAt !== null && record.closedAt >= lead.at && record.closedAt <= lead.digest.updatedAt) safe.add(record.id);
  }
  return safe;
};

export const createLeadBriefEntry = ({ briefs, journal }: LeadBriefEntryOptions) => {
  const project = (owner: string, lead: Lead, body: string | null) => {
    const full = { text: body && withoutBindings(body), hidden: [] };
    if (!body || !lead.digest) return full;
    const document = readBriefDocument(body, owner);
    const candidates: Omitted = [];
    for (const { id, binding } of document.strands) {
      if (binding?.at === lead.at) candidates.push([id, binding.ref]);
    }
    if (!candidates.length) return full;
    try {
      const safe = recoverable(journal, owner, lead, candidates);
      const hidden = candidates.filter(([id]) => safe.has(id));
      if (!hidden.length) return full;
      const ids = new Set(hidden.map(([id]) => id));
      const brief = renderBrief({ free: document.free, strands: document.strands.filter(s => !ids.has(s.id)) });
      const refs = hidden.map(([, ref]) => ref);
      const text = `${brief}\n\nClosed direction refs: ${refs.join(', ')}. Read one with lead.digest({direction:${refs[0]}}), or all with lead.brief().`;
      return text.length < (full.text?.trim().length ?? 0) ? { text, hidden } : full;
    } catch {
      return full;
    }
  };

  const refresh = async (owner: string, lead: Lead) => {
    const { text, hidden } = project(owner, lead, await briefs.read(owner));
    const index = journal.index(owner);
    const current = index ? `${text ?? ''}\n\n${index}` : text;
    await briefs.writeDelivered(owner, `<!-- lead entry v1:${JSON.stringify([lead.at, hidden])} -->\n${current ?? ''}`);
    return current;
  };

  const forEntry = async (owner: string, lead: Lead) => {
    const delivered = await briefs.readDelivered(owner);
    if (delivered === null) return refresh(owner, lead);
    const header = snapshotHeader.exec(delivered);
    if (!header) return delivered || null;
    try {
      const [at, hidden] = snapshot.parse(JSON.parse(header[1] ?? ''));
      if (at !== lead.at || recoverable(journal, owner, lead, hidden).size !== hidden.length) return refresh(owner, lead);
      return delivered.slice(header[0].length) || null;
    } catch {
      return refresh(owner, lead);
    }
  };

  return { forEntry, refresh };
};
