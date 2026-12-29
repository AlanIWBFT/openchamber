import { z } from 'zod';
import { parseGuestIconRef } from '@openchamber/sdk';
import { BRIEF_MAX_LENGTH, briefFill, briefForDisplay, changeStrands, holdsStrandsSection, readBriefDocument, writeBriefDocument } from './brief-document.js';
import { answeredAfter, applyDigestChanges, DIGEST_SECTIONS, digestForLead, digestPatch, LEAD_BOT_KEYS, LEAD_COLOR_KEYS, LEAD_HEX_COLOR, LEAD_NO_COLOR, openDigest, parseDigestInput, readLead, sectionInputSchema } from './metadata.js';
import type { AppliedDigest, LeadDigest, TrackChange } from './metadata.js';
import { directionLinks } from './direction-links.js';
import { appliedProgress, directionDigest, directionQuery, type DirectionReads } from './direction-digest.js';
import type { createDirections } from './directions.js';
import type { MetadataDecider, SessionMetadata } from '../openchamber-sessions/session-metadata-store.js';
import type { ControlInput, ControlOptions } from '../openchamber-control/contracts.js';
import { operationIdentity } from '../openchamber-control/operation-identity.js';
import { parseGoalMetadata } from '../session-goal/runtime.js';
import type { LeadBriefStore } from './brief-store.js';
import { decisionInput, pageInput, replySchema, type LeadJournal } from './journal.js';
import { answeredKey } from './metadata.js';
import { cardAnchor } from './publication.js';
import type { createLeadOverview, OverviewLocale } from './overview.js';
import type { createStrategy } from './strategy.js';
import type { createTeamStatus } from './team-status.js';
import type { createPoolStore } from '../pools/store.js';
import { createKeyedSerializer } from '../shared/keyed-serializer.js';
import { isBoolean, isRecord, isSafeInteger } from '../shared/object-guards.js';

type Projection = ReturnType<ReturnType<typeof createLeadOverview>['overview']> & {
  strategy: ReturnType<ReturnType<typeof createStrategy>['state']>;
} | { direction: unknown };

interface LeadSession {
  id: string;
  metadata: SessionMetadata | null | undefined;
  directory: string;
}

const leadGoal = (session: LeadSession) => {
  const goal = parseGoalMetadata(session);
  const namespace = session.metadata?.openchamber;
  if (!goal || !isRecord(namespace) || !isRecord(namespace.goal)) return null;
  const stored = namespace.goal;
  const tokenBudget = isSafeInteger(goal.tokenBudget) && goal.tokenBudget > 0 ? goal.tokenBudget : null;
  const tokensUsed = isSafeInteger(stored.tokensUsed) && stored.tokensUsed >= 0 ? stored.tokensUsed : null;
  return {
    status: goal.status, tokenBudget, tokensUsed,
    tokensRemaining: tokenBudget !== null && tokensUsed !== null ? Math.max(0, tokenBudget - tokensUsed) : null,
    updatedAt: isSafeInteger(stored.updatedAt) && stored.updatedAt >= 0 ? stored.updatedAt : null,
  };
};

export interface LeadActionDependencies {
  readPool: ReturnType<typeof createPoolStore>['details'];
  readTeam: ReturnType<typeof createTeamStatus>;
  journal: LeadJournal;
  directions: ReturnType<typeof createDirections>;
  changedOverview: (owner: string) => void;
  changedBrief: (owner: string) => void;
  answerAdmitted: (sessionId: string, directory: string, messageId: string) => Promise<boolean>;
  overview: (sessionId: string, digest?: LeadDigest, before?: number, compact?: boolean, directionId?: string, locale?: OverviewLocale) => Projection | Promise<Projection>;
  refreshOverview: (sessionId: string, directory: string, digest?: LeadDigest, compact?: boolean, locale?: OverviewLocale) => Promise<Projection>;
  strategy: (sessionId: string, directory: string, enabled: boolean, digest?: LeadDigest, compact?: boolean, locale?: OverviewLocale) => Promise<Projection>;
  getSession: (sessionId: string) => Promise<LeadSession | null>;
  updateMetadata: (sessionId: string, decide: MetadataDecider, directory: string) => Promise<{ changed: boolean }>;
  hasAvailableIcon: (extensionId: string, packId: string, iconId: string) => Promise<boolean>;
  briefs: Pick<LeadBriefStore, 'pathOf' | 'read' | 'write'>;
  handOver: (sessionId: string, leadId: string) => Promise<{ sessionId: string; leadId: string }>;
  createError: (message: string, status: number) => Error;
  now?: () => number;
}

type LeadActionInput = Pick<ControlInput, 'compact' | 'locale' | 'poolId' | 'key' | 'selectedKey' | 'brief' | 'edits' | 'strands' | 'tracks' | 'questions' | 'news' | 'suggestions'
  | 'sessionId' | 'leadId' | 'add' | 'remove' | 'at' | 'icon' | 'color' | 'topic' | 'decision' | 'reason' | 'supersedes' | 'direction' | 'directionId' | 'before' | 'messageId' | 'reply' | 'confirm' | 'text' | 'close'
  | 'cursor' | 'limit'>;

type DigestWriteOutcome = { applied: AppliedDigest | { error: string } | null; tracks: TrackChange[] };
type AnswerWriteOutcome = { answered: string[] | null };

type SavedDigest = {
  sessionId: string;
  saved: true;
  questions: string[];
  tracks: string[];
  directions: { id: string; ref: number; title: string }[];
  news: number;
  answeredRemoved?: string[];
  droppedFromSuggestions?: string[];
  note?: string;
};

const editSchema = z.object({ find: z.string().min(1), replace: z.string() });
const strandFields = { direction: z.number().int().positive().optional(), text: z.string().optional(), close: z.boolean().optional() };
const strandSchema = z.strictObject({ ...strandFields, id: z.string().optional(), create: z.boolean().optional() });
const listOrJson = <Item extends z.ZodType>(item: Item) => z.union([
  z.array(item),
  z.string().transform((text, context) => {
    try {
      return JSON.parse(text);
    } catch {
      context.addIssue({ code: 'custom', message: 'not a JSON list' });
      return z.NEVER;
    }
  }).pipe(z.array(item)),
]);
const briefInputSchema = z.object({ brief: z.string().optional(), edits: listOrJson(editSchema).optional(), strands: listOrJson(strandSchema).optional(), ...strandFields });
const handoverInputSchema = z.object({ sessionId: z.string().min(1), leadId: z.string().min(1) });
const answerInputSchema = z.object({
  sessionId: z.string().min(1), add: z.array(z.string()).optional(), remove: z.array(z.string()).optional(),
  messageId: z.string().min(1).optional(), reply: replySchema.optional(), confirm: z.literal(true).optional(),
});
const avatarInputSchema = z.object({
  sessionId: z.string().min(1),
  at: z.number().finite(),
  icon: z.string(),
  color: z.union([z.enum(LEAD_COLOR_KEYS), z.string().regex(LEAD_HEX_COLOR).transform((hex) => hex.toLowerCase())]).nullable(),
});
const digestInputSchema = z.object({ questions: sectionInputSchema, tracks: sectionInputSchema, news: sectionInputSchema, suggestions: sectionInputSchema });
const overviewLocaleSchema = z.string().max(64).optional();

const BRIEF_FIELDS = briefInputSchema.keyof().options;
const DIGEST_FIELD_HINTS = new Map(Object.entries({
  needsYou: 'What needs the user goes in questions, a card each: { create:true, title, about, question, options, recommended }.',
  now: 'A line per piece of work goes in tracks: { create:true, title, line }.',
  strands: 'Digest rows go in tracks. strands belongs to lead.brief.',
}));
const CALL_FIELDS = ['action', 'sessionId', 'directory', 'projectId'];
const QUERY_FIELDS = ['direction', 'cursor', 'limit'] as const;
const placeholderSchema = z.union([z.undefined(), z.null(), z.literal(false), z.literal(''), z.array(z.unknown()).length(0), z.strictObject({})]);
const writingDigest = (input: LeadActionInput) => DIGEST_SECTIONS.some(key => input[key] != null);
export const hasDirectionQuery = (input: LeadActionInput) => QUERY_FIELDS.some(key => !placeholderSchema.safeParse(input[key]).success);

export const leadFieldError = (action: string, input: LeadActionInput) => {
  if (action !== 'lead.brief' && action !== 'lead.digest' && action !== 'lead.decisions') return null;
  const query = action === 'lead.digest' && hasDirectionQuery(input);
  if (query && writingDigest(input)) {
    return 'Read lead.digest with direction and optional cursor or limit separately from questions, tracks, news and suggestions. Nothing was saved.';
  }
  const fields = action === 'lead.decisions' ? [...decisionInput.keyof().options, 'before'] : action === 'lead.brief' ? BRIEF_FIELDS : query ? QUERY_FIELDS : DIGEST_SECTIONS;
  const unknown = Object.entries(input)
    .filter(([name, value]) => {
      if (action === 'lead.digest' && name === 'strands') return value !== undefined;
      return !fields.some((field) => field === name) && !CALL_FIELDS.includes(name) && !placeholderSchema.safeParse(value).success;
    })
    .map(([name]) => name);
  if (unknown.length === 0) return null;
  const moved = action === 'lead.digest' && unknown.some((name) => DIGEST_FIELD_HINTS.has(name))
    ? ` ${unknown.flatMap((name) => DIGEST_FIELD_HINTS.get(name) ?? []).join(' ')}`
    : '';
  const names = unknown.slice(0, 4).map(name => /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(name) ? name : 'such field');
  return `${action} has no ${names.join(', ')}; it takes ${fields.join(', ')}.${moved} Nothing was saved.`;
};

const READ_FIRST = 'Read the brief with lead.brief and no arguments, then edit what it says now. Nothing was saved.';

const applyEdits = (body: string, edits: readonly z.infer<typeof editSchema>[]): { body: string } | { error: string } => {
  let result = body;
  for (const [index, edit] of edits.entries()) {
    const first = result.indexOf(edit.find);
    if (first === -1) return { error: `Edit ${index + 1}: its find text is not in the brief. ${READ_FIRST}` };
    if (result.indexOf(edit.find, first + 1) !== -1) return { error: `Edit ${index + 1}: its find text appears more than once; include more of the surrounding text. Nothing was saved.` };
    result = result.slice(0, first) + edit.replace + result.slice(first + edit.find.length);
  }
  return { body: result };
};

export const createLeadActions = ({ getSession, updateMetadata, hasAvailableIcon, briefs, handOver, createError, journal, answerAdmitted, overview, readPool, readTeam, refreshOverview, strategy, directions, changedOverview, changedBrief, now = Date.now }: LeadActionDependencies) => {
  const oneBriefAtATime = createKeyedSerializer<string | null>();
  const oneDigestWriteAtATime = createKeyedSerializer<string | null>();
  const links = directionLinks(journal, createError);
  const requireLead = async (sessionId: string | null) => {
    if (!sessionId) throw createError('Call this from the lead session itself', 400);
    const session = await getSession(sessionId);
    if (!session) throw createError(`Session not found: ${sessionId}`, 404);
    if (!readLead(session.metadata)) {
      throw createError('This session is not a lead. Only the user makes an existing session a lead, from its menu.', 409);
    }
    return session;
  };

  const findDirection = (session: LeadSession, ref: number | string) => {
    const id = links.resolve(session.id, ref);
    const lead = readLead(session.metadata);
    const track = directions.readOne(session.id, lead?.digest, id);
    if (!track || (track.mark !== undefined && track.mark !== lead?.at)) throw createError('Use a track from this lead. Read lead.digest for its number.', 409);
    return track;
  };

  const nextBrief = (session: LeadSession, stored: string | null, input: z.infer<typeof briefInputSchema>) => {
    if (input.brief !== undefined && input.edits !== undefined) throw createError('Send either brief, the whole text, or edits, not both. Nothing was saved.', 400);
    if (stored === null && input.brief === undefined) throw createError('There is no brief yet to change. Write it with brief first. Nothing was saved.', 409);
    const lead = readLead(session.metadata);
    if (!lead) throw createError('This session is no longer a lead.', 409);
    const current = readBriefDocument(stored ?? '', session.id);
    const edited = input.brief === undefined ? applyEdits(current.free, input.edits ?? []) : { body: input.brief };
    if ('error' in edited) throw createError(edited.error, 409);
    const free = edited.body.trim();
    if (!free) throw createError('That would leave the brief empty; there is nothing to clear it with. Nothing was saved.', 400);
    if (holdsStrandsSection(free)) throw createError('brief and edits change the text above the strands; the strands stay as they are. Leave the Strands section out and change it with strands. Nothing was saved.', 400);
    const changes = input.strands?.map(({ id, direction, create, close, text }) => {
      if (direction !== undefined && (id !== undefined || create)) throw createError('Give either direction or a strand id.', 400);
      const key = direction === undefined ? id : findDirection(session, direction).id;
      if (!key || (close && (text !== undefined || create)) || (!close && text === undefined)) {
        throw createError('A strand needs id or direction, plus text or close:true.', 400);
      }
      const exists = current.strands.some((strand) => strand.id === key);
      if (create && exists) throw createError(`Strand ${key} already exists. Omit create to edit it.`, 409);
      if (!exists && direction === undefined && !create && !close) throw createError('There is no strand with that id. Use create:true to add it.', 409);
      const binding = direction === undefined ? undefined : { owner: session.id, at: lead.at, ref: direction };
      return close ? { id: key, close: true as const } : { id: key, text: text ?? '', binding };
    });
    const changed = changeStrands(current.strands, changes ?? []);
    if ('error' in changed) throw createError(`${changed.error}. Nothing was saved.`, 409);
    const applied = changes?.map((change, index) => {
      const direction = input.strands?.[index]?.direction;
      const key = { id: change.id, direction };
      if ('close' in change) return { ...key, closed: true };
      return { ...key, text: changed.strands.find(item => item.id === change.id)?.text };
    });
    return { document: { free, strands: changed.strands }, changed: changed.changed, applied };
  };

  const brief = async (sessionId: string | null, input: LeadActionInput) => {
    const parsed = briefInputSchema.safeParse(input);
    if (!parsed.success) throw createError('Use brief for the full text, edits for [{find, replace}], or a positive direction with text or close:true. For a batch, send strands with id or direction per item. Nothing was saved.', 400);
    const session = await requireLead(sessionId);
    const { direction, text, close } = parsed.data;
    if (direction !== undefined || close !== undefined || text !== undefined) {
      if (direction === undefined || parsed.data.strands !== undefined) throw createError('Use direction with text or close:true, separately from strands. For the whole brief use brief. Nothing was saved.', 400);
      parsed.data.strands = [{ direction, text, close }];
    }
    const { brief: whole, edits, strands } = parsed.data;
    if (whole === undefined && edits === undefined && strands === undefined) {
      const stored = await briefs.read(session.id);
      if (stored === null) return { sessionId: session.id, brief: '', limit: BRIEF_MAX_LENGTH, empty: true };
      const document = readBriefDocument(stored, session.id);
      const refs = links.bound(session.id, readLead(session.metadata), document.strands);
      const items = document.strands.map(({ id, text }) => refs.has(id) ? { id, text, direction: refs.get(id) } : { id, text });
      return { sessionId: session.id, brief: document.free, strands: items, ...briefFill(document), empty: false, file: briefs.pathOf(session.id) };
    }
    const existing = await briefs.read(session.id);
    const { document, changed, applied } = nextBrief(session, existing, parsed.data);
    const body = writeBriefDocument(document);
    const fill = briefFill(document);
    if (fill.length > BRIEF_MAX_LENGTH) {
      throw createError(`The brief would be ${fill.length} characters; the limit is ${BRIEF_MAX_LENGTH}. Close finished strands and condense the rest: rules and outcomes, not history. Nothing was saved.`, 400);
    }
    await briefs.write(session.id, `${body}\n`);
    changedBrief?.(session.id);
    if (existing === null && document.free.trim()) journal?.rememberObjective(session.id, document.free);
    const saved = { sessionId: session.id, saved: true, ...fill, file: briefs.pathOf(session.id) };
    return strands === undefined ? saved : { ...saved, strands: changed, applied: { strands: applied } };
  };

  const digest = async (sessionId: string | null, input: LeadActionInput, messageId?: string, access?: DirectionReads) => {
    const fields = digestInputSchema.safeParse(input);
    if (!fields.success) throw createError('questions, tracks, news and suggestions are lists. Nothing was saved.', 400);
    const session = await requireLead(sessionId);
    const lead = readLead(session.metadata);
    if (hasDirectionQuery(input)) {
      const request = directionQuery(input);
      if (!lead || !access || operationIdentity(access.options).caller !== session.id ||
        access.options.contextPoolFence !== undefined || (input.sessionId !== undefined && input.sessionId !== session.id)) {
        throw createError('Read a direction from the calling lead with the OpenChamber tool.', 403);
      }
      const track = findDirection(session, request.direction);
      return directionDigest(session.id, lead, track, request, journal, briefs.read, access);
    }
    if (DIGEST_SECTIONS.every((name) => fields.data[name] === undefined || fields.data[name] === null)) {
      const open = lead ? openDigest(lead) : undefined;
      const data = open ? digestForLead(open) : null;
      const digest = data ? { ...data, tracks: data.tracks.map((track) => ({ ...track, ref: links.issue(session.id, track.id) })) } : null;
      return { sessionId: session.id, empty: !open, digest, ...links.recent(session.id) };
    }
    if (await briefs.read(session.id) === null) {
      throw createError('This lead has no brief yet. Write the brief with lead.brief first, then send the digest again. Nothing was saved.', 409);
    }
    const outcome: DigestWriteOutcome = { applied: null, tracks: [] };
    let previous = lead?.digest;
    const { changed } = await updateMetadata(session.id, (current) => {
      const stored = readLead(current);
      if (!stored || stored.at !== lead?.at) return null;
      previous = stored.digest;
      const records = fields.data.tracks ? directions?.read(session.id, previous) ?? new Map() : new Map();
      const parsed = parseDigestInput(fields.data, {
        digest: previous,
        records,
        resolve: (ref) => links.resolve(session.id, ref),
      });
      if ('error' in parsed) throw createError(`${parsed.error}. Nothing was saved.`, 400);
      directions?.validate(session.id, previous, parsed.changes, stored.at);
      outcome.tracks = parsed.changes.tracks;
      const pending = stored.answered?.length ? journal?.pendingRevisions(session.id) : undefined;
      const applied = applyDigestChanges(stored, parsed.changes, now(), messageId, pending, records);
      outcome.applied = applied;
      return 'error' in applied ? null : digestPatch(applied);
    }, session.directory);
    const written = outcome.applied;
    if (written && 'error' in written) throw createError(`${written.error}. Nothing was saved.`, 409);
    if (!changed || !written) throw createError('The user turned this session back into an ordinary one just now. Nothing was saved.', 409);
    let committed;
    try {
      committed = directions?.save(session.id, previous, outcome.tracks, written.digest.updatedAt, lead?.at);
    } catch {
      throw createError('The digest was saved, but direction history could not be confirmed. Check lead.digest before updating again.', 503);
    }
    if (outcome.tracks.length) changedOverview?.(session.id);
    if (messageId && lead) {
      const known = new Set(previous?.questions.map(answeredKey));
      for (const key of written.digest.questions.map(answeredKey)) {
        if (!known.has(key)) journal.stagePublication(session.id, cardAnchor(messageId, key), lead.at);
      }
    }
    const notes = [
      written.answeredRemoved.length > 0 ? 'The user answered the questions in answeredRemoved, so they left the queue; their answers reached you in a message.' : null,
      written.droppedSuggestions.length > 0 ? 'The user dismissed the suggestions in droppedFromSuggestions before, so they were left out. Do not offer them again.' : null,
    ].filter(Boolean);
    const saved: SavedDigest = {
      sessionId: session.id,
      saved: true,
      questions: written.openQuestions,
      tracks: written.digest.tracks.map(({ id }) => id),
      directions: written.digest.tracks.map(({ id, title }) => ({ id, ref: links.issue(session.id, id), title })),
      news: written.digest.news.length,
    };
    if (written.answeredRemoved.length > 0) saved.answeredRemoved = written.answeredRemoved;
    if (written.droppedSuggestions.length > 0) saved.droppedFromSuggestions = written.droppedSuggestions;
    if (notes.length > 0) saved.note = notes.join(' ');
    if (!committed?.length) return saved;
    const tracks = committed.map(({ before, item }) => {
      const ref = links.issue(session.id, item.id);
      const change = item.closedAt !== null ? 'closed' : !before ? 'created' : previous?.tracks.some(track => track.id === item.id) ? 'updated' : 'reopened';
      return { ...appliedProgress(item, before, ref), change,
        ...(change === 'reopened' && { read: { action: 'lead.digest', parameters: { direction: ref } } }) };
    });
    return { ...saved, applied: { tracks } };
  };

  const handover = async (input: LeadActionInput, contextSessionId: string | null) => {
    if (contextSessionId) throw createError('Only the user hands a session to a lead', 403);
    const parsed = handoverInputSchema.safeParse(input);
    if (!parsed.success) throw createError('sessionId and leadId are required', 400);
    return handOver(parsed.data.sessionId, parsed.data.leadId);
  };

  const answer = async (input: LeadActionInput, contextSessionId: string | null) => {
    if (contextSessionId) throw createError("Only the user answers a lead's questions", 403);
    const parsed = answerInputSchema.safeParse(input);
    if (!parsed.success) throw createError('sessionId is required; add and remove are lists of <id>@<at>', 400);
    const session = await requireLead(parsed.data.sessionId);
    const { messageId, reply, confirm, remove } = parsed.data;
    if (messageId && (confirm || (remove && (journal.confirmed(session.id, messageId) || await answerAdmitted(session.id, session.directory, messageId))))) {
      journal.confirm(session.id, messageId);
      return { sessionId: session.id, confirmed: journal.confirmed(session.id, messageId) };
    }
    if ((reply || confirm) && !messageId) throw createError('A reply needs its messageId', 400);
    const outcome: AnswerWriteOutcome = { answered: null };
    const change = () => updateMetadata(session.id, (current) => {
      const stored = readLead(current);
      if (!stored) return null;
      if (messageId && remove && journal.confirmed(session.id, messageId)) return null;
      const pending = messageId && remove ? journal.pendingDecisions(session.id, messageId) : null;
      const removing = messageId && remove
        ? remove.filter((key) => pending?.some((decision) => decision.questionRevision === key))
        : remove ?? [];
      if (messageId && reply) journal.stage(session.id, stored, messageId, reply, now());
      const answered = answeredAfter(stored, reply?.answers.map(answeredKey) ?? parsed.data.add ?? [], removing);
      outcome.answered = answered;
      const unchanged = answered.length === (stored.answered ?? []).length && answered.every((key, index) => stored.answered?.[index] === key);
      return unchanged ? null : { openchamber: { lead: { answered } } };
    }, session.directory);
    try {
      await change();
    } catch (cause) {
      if (messageId && reply) journal.discard(session.id, messageId);
      throw cause;
    }
    if (messageId && remove) {
      if (journal.confirmed(session.id, messageId)) return { sessionId: session.id, confirmed: true };
      journal.discard(session.id, messageId);
    }
    if (!outcome.answered) throw createError('The user turned this session back into an ordinary one just now. Nothing was saved.', 409);
    return { sessionId: session.id, answered: outcome.answered };
  };

  const avatar = async (input: LeadActionInput, contextSessionId: string | null) => {
    if (contextSessionId) throw createError("Only the user picks a lead's face", 403);
    const parsed = avatarInputSchema.safeParse(input);
    if (!parsed.success) throw createError(`sessionId, at, icon and color (one of ${LEAD_COLOR_KEYS.join(', ')}, a #rrggbb color or null) are required`, 400);
    const { sessionId: id, at, icon, color } = parsed.data;
    const reference = parseGuestIconRef(icon);
    if (!reference && !LEAD_BOT_KEYS.some((key) => key === icon)) {
      throw createError('Choose a built-in icon or an icon from an extension pack.', 400);
    }
    const session = await requireLead(id);
    if (reference) {
      const available = await hasAvailableIcon(reference.extensionId, reference.packId, reference.iconId).catch(() => {
        throw createError('The extension icon catalog is unavailable. Nothing was saved.', 503);
      });
      if (!available) throw createError('This extension icon is unavailable for leads. Nothing was saved.', 400);
    }
    const outcome = { written: false };
    await updateMetadata(session.id, (current) => {
      if (readLead(current)?.at !== at) return null;
      outcome.written = true;
      return { openchamber: { lead: { avatar: { icon, color: color ?? LEAD_NO_COLOR } } } };
    }, session.directory);
    if (!outcome.written) throw createError('This session stopped being that lead just now. Nothing was saved.', 409);
    return { sessionId: session.id, avatar: { icon, color } };
  };

  const execute = async (action: string, input: LeadActionInput, contextSessionId: string | null, anchor?: string, contextWindow?: ControlOptions['contextWindow'], access?: DirectionReads) => {
    if (action === 'lead.publish') {
      if (!anchor || !contextSessionId || input.sessionId !== undefined) throw createError('Call lead.publish without a target from the lead itself', 403);
      const session = await requireLead(contextSessionId);
      const lead = readLead(session.metadata);
      if (!lead) throw createError('This session is no longer a lead', 409);
      journal.stagePublication(session.id, anchor, lead.at);
      return { pending: true, instruction: 'Write the final answer now, without further tools.' };
    }
    if (action === 'lead.team') {
      const session = await requireLead(contextSessionId);
      if (input.compact !== undefined && !isBoolean(input.compact)) throw createError('compact must be a boolean', 400);
      const team = await readTeam(session.id, readLead(session.metadata)?.digest);
      const resources = { ...team.resources, contextWindow: contextWindow ?? null, leadGoal: leadGoal(session) };
      if (!input.compact) return { ...team, resources };
      const members = team.members.filter(({ state, stalled, retry }) => retry || stalled || state === 'blocked' || state === 'failed' || state === 'needs-decision' || state === 'unknown');
      return { ...team, resources, members, membersOmitted: team.members.length - members.length };
    }
    if (action === 'lead.poolDetails') {
      if (contextSessionId) throw createError('Only the user reads squad details by session', 403);
      const request = z.object({
        sessionId: z.string().min(1), poolId: z.string().min(1), key: z.string().min(1).optional(),
        selectedKey: z.string().min(1).optional(), artifactId: z.uuid().optional(), messages: z.boolean().optional(),
      }).refine(({ key, selectedKey, artifactId, messages }) =>
        (!artifactId || (key && !selectedKey)) && (!messages || (!key && !selectedKey))).safeParse(input);
      if (!request.success) throw createError('Expected a lead and a squad', 400);
      const session = await requireLead(request.data.sessionId);
      const { poolId, key, selectedKey, artifactId, messages } = request.data;
      return readPool(session.id, poolId, key, selectedKey, artifactId, messages);
    }
    if (action === 'lead.readBrief') {
      if (contextSessionId) throw createError('Only the user reads a brief by session', 403);
      const session = await requireLead(z.string().safeParse(input.sessionId).data ?? null);
      const stored = await briefs.read(session.id);
      return { sessionId: session.id, brief: stored === null ? null : briefForDisplay(stored) };
    }
    if (action === 'lead.strategy') {
      if (contextSessionId) throw createError('Only the user controls strategic review', 403);
      const setting = z.object({ sessionId: z.string(), enabled: z.boolean(), locale: overviewLocaleSchema }).safeParse(input);
      if (!setting.success) throw createError('A sessionId and enabled boolean are required; locale must be a string', 400);
      const session = await requireLead(setting.data.sessionId);
      return strategy(session.id, session.directory, setting.data.enabled, readLead(session.metadata)?.digest, input.compact === true, setting.data.locale);
    }
    if (action === 'lead.refreshOverview') {
      if (contextSessionId) throw createError('Only the user refreshes the overview', 403);
      const request = z.object({ sessionId: z.string(), locale: overviewLocaleSchema }).safeParse(input);
      if (!request.success) throw createError('sessionId is required and locale must be a string', 400);
      const session = await requireLead(request.data.sessionId);
      return refreshOverview(session.id, session.directory, readLead(session.metadata)?.digest, input.compact === true, request.data.locale);
    }
    if (action === 'lead.overview' || action === 'lead.decisions') {
      if (action === 'lead.overview' && contextSessionId) throw createError('Only the user reads the overview', 403);
      const id = action === 'lead.overview' ? z.string().safeParse(input.sessionId).data ?? null : contextSessionId;
      const session = await requireLead(id);
      const page = pageInput.safeParse(input);
      if (!page.success) throw createError('before must be a positive sequence number', 400);
      if (action === 'lead.overview') {
        const mode = z.object({ compact: z.boolean().optional(), directionId: z.string().min(1).optional(), locale: overviewLocaleSchema }).safeParse(input);
        if (!mode.success) throw createError('Invalid Overview selection', 400);
        if (mode.data.compact && page.data.before) return journal.page(session.id, page.data.before);
        return overview(session.id, readLead(session.metadata)?.digest, page.data.before, mode.data.compact, mode.data.directionId, mode.data.locale);
      }
      const error = leadFieldError(action, input);
      if (error) throw createError(error, 400);
      if (decisionInput.keyof().options.every((key) => input[key] === undefined)) return journal.page(session.id, page.data.before);
      const parsed = decisionInput.safeParse(input);
      if (!parsed.success || page.data.before) throw createError('Send topic, decision and reason, or before alone to read a page.', 400);
      const { direction, ...fields } = parsed.data;
      if (direction !== undefined && fields.directionId !== undefined) throw createError('Give either direction or directionId.', 400);
      const target = direction ?? fields.directionId;
      if (target !== undefined) fields.directionId = findDirection(session, target).id;
      const decision = journal.add(session.id, fields, now());
      changedOverview?.(session.id);
      return decision;
    }
    if (action === 'lead.handover') return handover(input, contextSessionId);
    if (action === 'lead.answer') return answer(input, contextSessionId);
    if (action === 'lead.avatar') return avatar(input, contextSessionId);
    if (action === 'lead.brief' || action === 'lead.digest') {
      const error = leadFieldError(action, input);
      if (error) throw createError(error, 400);
      if (action === 'lead.brief') return oneBriefAtATime(contextSessionId, () => brief(contextSessionId, input));
      return oneDigestWriteAtATime(contextSessionId, () => digest(contextSessionId, input, anchor, access));
    }
    throw createError(`Unsupported lead action: ${action}`, 400);
  };

  const checkDirection = async (owner: string, ref: string | number, onMark?: (mark: number) => void) => {
    const session = await requireLead(owner);
    const { id } = findDirection(session, ref);
    const lead = readLead(session.metadata);
    if (!lead?.digest?.tracks.some((track) => track.id === id)) {
      throw createError('Open the direction with lead.digest before dispatching work', 409);
    }
    onMark?.(lead.at);
    return id;
  };
  const directionReports = async (owner: string, ref: number | string) => links.reports(owner, findDirection(await requireLead(owner), ref));
  const assign = (owner: string, id: string, member: string, direction: string | null, sent: number) => {
    const db = journal.database();
    db.run('INSERT INTO lead_assignments(owner,id,member,direction,sent) VALUES(?,?,?,?,?) ON CONFLICT(owner,id) DO NOTHING', [owner, id, member, direction, sent]);
    if (!db.get('SELECT changes() AS added')?.added) {
      const found = db.get('SELECT member,direction FROM lead_assignments WHERE owner=? AND id=?', [owner, id]);
      if (found?.member !== member || found.direction !== direction) throw createError('This prompt already belongs to a different assignment.', 409);
      return;
    }
    directions?.assigned(owner, member, id);
    changedOverview(owner);
  };
  return { execute, checkDirection, directionReports, assign };
};
