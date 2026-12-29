import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { shownId, storedId } from '../pools/names.js';
import type { SessionMetadata } from '../openchamber-sessions/session-metadata-store.js';
import type { SessionMetadata as KnowledgeSessionMetadata } from '../session-knowledge/contracts.js';

export const DIGEST_LIMITS = Object.freeze({
  questions: 12,
  tracks: 12,
  news: 30,
  suggestions: 3,
  title: 120,
  aboutMin: 40,
  about: 800,
  question: 300,
  optionsMin: 2,
  options: 5,
  label: 60,
  effect: 200,
  trackTitle: 60,
  trackLine: 200,
  newsLine: 400,
  suggestion: 300,
});

const DIGEST_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

const optionSchema = z.object({ label: z.string(), effect: z.string().optional().catch(undefined) });

const questionSchema = z.object({
  messageId: z.string().min(1).optional().catch(undefined),
  messageIndex: z.number().int().nonnegative().optional().catch(undefined),
  directionId: z.string().optional().catch(undefined),
  id: z.string(),
  title: z.string(),
  about: z.string(),
  question: z.string(),
  options: z.array(optionSchema).catch([]),
  recommended: z.string().optional().catch(undefined),
  sessionId: z.string().optional().catch(undefined),
  at: z.number().finite(),
});

const links = {
  assignmentIds: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  reportIds: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  goal: z.string().trim().min(1).max(1000).optional(),
  sessionIds: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
  poolIds: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  results: z.array(z.string().trim().min(1).max(1000)).max(20).optional(),
};
const { poolIds: squadIds, ...plainLinks } = links;
const givenLinks = { ...plainLinks, squadIds };
export const trackSchema = z.object({ id: z.string(), title: z.string(), line: z.string(), sessionId: z.string().optional().catch(undefined), ...links });

const newsSchema = z.object({ text: z.string(), at: z.number().finite() });

export type LeadQuestion = z.infer<typeof questionSchema>;
export type LeadTrack = z.infer<typeof trackSchema>;
export type LeadNews = z.infer<typeof newsSchema>;

export type LeadDigest = {
  questions: LeadQuestion[];
  tracks: LeadTrack[];
  news: LeadNews[];
  suggestions: string[];
  updatedAt: number;
};

const lineQuestionSchema = z.union([
  z.string().transform((question) => ({ question, options: new Array<string>(), recommended: undefined })),
  z.object({ question: z.string(), options: z.array(z.string()).catch([]), recommended: z.string().optional().catch(undefined) }),
]);

const shortHash = (text: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  return (hash >>> 0).toString(36);
};

const digestSchema = z.object({
  questions: z.array(questionSchema).optional().catch(undefined),
  tracks: z.array(trackSchema).optional().catch(undefined),
  needsYou: z.array(lineQuestionSchema).catch([]),
  now: z.array(z.string()).catch([]),
  news: z.array(z.union([z.string().transform((text) => ({ text, at: undefined })), newsSchema])).catch([]),
  suggestions: z.array(z.string()).catch([]),
  updatedAt: z.number().finite(),
}).transform(({ questions, tracks, needsYou, now, news, suggestions, updatedAt }): LeadDigest => ({
  questions: questions ?? needsYou.map(({ question, options, recommended }): LeadQuestion => {
    const card: LeadQuestion = {
      id: `q-${shortHash(question)}`,
      title: question,
      about: '',
      question: '',
      options: options.map((label) => ({ label })),
      at: updatedAt,
    };
    if (recommended) card.recommended = recommended;
    return card;
  }),
  tracks: tracks ?? now.map((line, index) => ({ id: `s-${index + 1}`, title: '', line })),
  news: news.map(({ text, at }) => ({ text, at: at ?? updatedAt })),
  suggestions,
  updatedAt,
}));

export const LEAD_BOT_KEYS = Object.freeze([
  'antenna', 'wizard', 'crown', 'halo', 'flag', 'bowler', 'horns', 'cat',
  'headphones', 'sprout', 'visor', 'cyclops', 'heart', 'bolt', 'antlers', 'tophat',
  'bear', 'bunny', 'chef', 'graduate', 'cowboy', 'signal', 'shades', 'glasses',
] as const);

export const LEAD_COLOR_KEYS = Object.freeze(['keyword', 'string', 'number', 'function', 'type'] as const);

export const LEAD_NO_COLOR = 'none';

export const LEAD_HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export const leadMarkSchema = z.object({
  at: z.number().finite(),
});

const leadSchema = leadMarkSchema.extend({
  digest: digestSchema.optional().catch(undefined),
  dismissed: z.array(z.string()).catch([]).optional(),
  answered: z.array(z.string()).catch([]).optional(),
  avatar: z.object({ icon: z.string(), color: z.string().optional().catch(undefined) }).optional().catch(undefined),
});

const metadataSchema = z.object({ openchamber: z.object({ lead: leadSchema }) });

export type Lead = z.infer<typeof leadSchema>;

export const readLead = (metadata: SessionMetadata | KnowledgeSessionMetadata | null | undefined): Lead | null => metadataSchema.safeParse(metadata).data?.openchamber.lead ?? null;

export const answeredKey = ({ id, at }: Pick<LeadQuestion, 'id' | 'at'>) => `${id}@${at}`;

const answeredTest = (lead: Pick<Lead, 'answered'>) => {
  const answered = new Set(lead.answered ?? []);
  return (question: LeadQuestion) => answered.has(answeredKey(question));
};

export const answeredAfter = (lead: Pick<Lead, 'digest' | 'answered'>, add: readonly string[], remove: readonly string[]): string[] => {
  const current = new Set((lead.digest?.questions ?? []).map(answeredKey));
  const removed = new Set(remove);
  const added = new Set(add.filter((key) => current.has(key) && !removed.has(key)));
  const kept = (lead.answered ?? []).filter((key) => current.has(key) && !removed.has(key) && !added.has(key));
  return [...kept, ...added];
};

export const openDigest = (lead: Pick<Lead, 'digest' | 'answered'>): LeadDigest | undefined => {
  if (!lead.digest) return undefined;
  const isAnswered = answeredTest(lead);
  return { ...lead.digest, questions: lead.digest.questions.filter((question) => !isAnswered(question)) };
};

const jsonListSchema = z.string().transform((text, context) => {
  try {
    return z.array(z.unknown()).parse(JSON.parse(text));
  } catch {
    context.addIssue({ code: 'custom', message: 'not a JSON list' });
    return z.NEVER;
  }
});

export const sectionInputSchema = z.union([z.array(z.unknown()), z.string(), z.null()]).optional();
type SectionInput = z.infer<typeof sectionInputSchema>;

export const DIGEST_SECTIONS = ['questions', 'tracks', 'news', 'suggestions'] as const;
export type DigestInput = Partial<Record<typeof DIGEST_SECTIONS[number], SectionInput>>;

const listOf = (value: SectionInput): unknown[] | null => {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (!value.trim().startsWith('[')) return value.split(/\r?\n/);
  return jsonListSchema.safeParse(value.trim()).data ?? null;
};

const cleanLine = (item: string | null | undefined) => (item ?? '').replace(/^\s*[-*]\s+/, '').replace(/\s+/g, ' ').trim();

const sameText = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

type Parsed<Value> = { value: Value } | { error: string };

const overLimit = (what: string, text: string, limit: number) => (text.length > limit
  ? `${what} is ${text.length} characters; the limit is ${limit}`
  : null);

const readLines = (value: SectionInput, name: 'news' | 'suggestions', limit: number): Parsed<string[]> => {
  const list = z.array(z.string()).safeParse(listOf(value));
  if (!list.success) return { error: `${name} must be a list of strings` };
  const items = list.data.map(cleanLine).filter(Boolean);
  const long = items.map((item) => overLimit(`A line of ${name}`, item, limit)).find(Boolean);
  return long ? { error: long } : { value: items };
};

const optionalText = z.string().nullish();
const closeInputSchema = z.strictObject({ id: z.string(), close: z.literal(true) });
const optionInputSchema = z.union([
  z.string().transform((label) => ({ label, effect: undefined, recommended: undefined })),
  z.strictObject({ label: z.string(), effect: optionalText, recommended: z.boolean().optional() }),
]);
const selector = { id: z.string().optional(), create: z.boolean().optional(), close: z.boolean().optional() };
const reference = z.number().int().positive().optional();
const questionInputSchema = z.strictObject({
  ...selector,
  direction: reference,
  directionId: z.string().regex(DIGEST_ID).optional(),
  title: optionalText,
  about: optionalText,
  question: optionalText,
  options: z.array(optionInputSchema).nullish(),
  recommended: optionalText,
  sessionId: optionalText,
});
const withStoredLinks = <Track extends { squadIds?: string[] | undefined }>({ squadIds, ...track }: Track) => ({ ...track, poolIds: squadIds?.map(storedId) });
const finish = closeInputSchema.extend({ ...givenLinks, line: z.string().trim().min(1).max(200).optional() }).transform(withStoredLinks);
const trackInputSchema = z.strictObject({
  ...selector, ref: reference, reopen: z.boolean().optional(), title: optionalText, line: optionalText, sessionId: optionalText, ...givenLinks,
});

type Close = z.infer<typeof closeInputSchema>;
export type QuestionChange = Close | Omit<LeadQuestion, 'at' | 'messageId' | 'messageIndex'>;
export type TrackChange = z.infer<typeof finish> | LeadTrack;

const invalidId = (id: string) => (DIGEST_ID.test(id) ? null : 'This is not an id: use lowercase letters, digits and hyphens, at most 40');

type DigestContext = {
  digest: LeadDigest | undefined;
  records: ReadonlyMap<string, LeadTrack>;
  resolve: (ref: number) => string;
};

const readQuestion = (patch: z.infer<typeof questionInputSchema>, context?: DigestContext): Parsed<QuestionChange> => {
  const { create, close, direction, id = create ? randomUUID() : '', ...fields } = patch;
  const previous = context?.digest?.questions.find((q) => q.id === id);
  if (create && (close || previous)) return { error: `Question ${id} already exists or has conflicting actions` };
  if (close) {
    if (direction !== undefined || Object.keys(fields).length) return { error: `Close question ${id} without other changes` };
    return { value: { id, close } };
  }
  if (context && !previous && !create) return { error: `There is no question ${id}. To add one, use create:true` };
  if (!create && direction === undefined && !Object.keys(fields).length) return { error: `Question ${id} has no changes` };
  if (direction !== undefined && fields.directionId !== undefined) return { error: 'Give either direction or directionId' };
  if (direction !== undefined) fields.directionId = context?.resolve(direction);
  const input = { ...previous, ...fields, id };
  const name = `Question ${input.id}`;
  const title = cleanLine(input.title);
  const about = cleanLine(input.about);
  const question = cleanLine(input.question);
  const aboutRule = 'say which part of the product this is about and what is being done, for a reader who was not in this session';
  if (!title) return { error: `${name} has no title: say in plain words what is being decided` };
  if (!about) return { error: `${name} has no about: ${aboutRule}` };
  if (about.length < DIGEST_LIMITS.aboutMin) return { error: `${name}: its about is ${about.length} characters, and it takes at least ${DIGEST_LIMITS.aboutMin}: ${aboutRule}` };
  if (!question) return { error: `${name} has no question: the one sentence the user answers` };
  const options = new Map<string, { label: string; effect?: string }>();
  const marked = fields.options?.filter((option) => option.recommended === true) ?? [];
  if (marked.length > 1) return { error: `${name}: mark only one recommended option` };
  const selected = cleanLine(marked[0]?.label);
  if (marked.length && (!selected || (fields.recommended !== undefined && selected !== cleanLine(fields.recommended)))) {
    return { error: `${name}: recommended must match the marked option` };
  }
  if (selected && fields.options?.filter((option) => cleanLine(option.label) === selected).length !== 1) {
    return { error: `${name}: the marked option needs a unique label` };
  }
  for (const option of input.options ?? []) {
    const label = cleanLine(option.label);
    const effect = cleanLine(option.effect);
    if (label && !options.has(label)) options.set(label, effect ? { label, effect } : { label });
  }
  if (options.size < DIGEST_LIMITS.optionsMin) return { error: `${name} needs at least ${DIGEST_LIMITS.optionsMin} options the user can pick, each { label, effect }` };
  if (options.size > DIGEST_LIMITS.options) return { error: `${name} takes at most ${DIGEST_LIMITS.options} options` };
  const long = [
    overLimit(`The title of ${name.toLowerCase()}`, title, DIGEST_LIMITS.title),
    overLimit(`The about of ${name.toLowerCase()}`, about, DIGEST_LIMITS.about),
    overLimit(`The question of ${name.toLowerCase()}`, question, DIGEST_LIMITS.question),
    ...[...options.values()].flatMap(({ label, effect }) => [
      overLimit(`An option label of ${name.toLowerCase()}`, label, DIGEST_LIMITS.label),
      overLimit(`An option effect of ${name.toLowerCase()}`, effect ?? '', DIGEST_LIMITS.effect),
    ]),
  ].find(Boolean);
  if (long) return { error: long };
  const recommended = selected || cleanLine(input.recommended);
  if (recommended && fields.options?.some((option) => option.recommended === false && cleanLine(option.label) === recommended)) {
    return { error: `${name}: conflicting recommended option` };
  }
  if (recommended && !options.has(recommended)) return { error: `${name}: recommended must be one of its option labels, word for word` };
  const sessionId = cleanLine(input.sessionId);
  const value: Omit<LeadQuestion, 'at'> = { id: input.id, title, about, question, options: [...options.values()] };
  if (recommended) value.recommended = recommended;
  if (input.directionId) value.directionId = input.directionId;
  if (sessionId) value.sessionId = sessionId;
  return { value };
};

const readTrack = (patch: z.infer<typeof trackInputSchema>, context?: DigestContext): Parsed<TrackChange> => {
  const { create, close, reopen, ref, id: key, ...fields } = patch;
  if ((ref !== undefined && (key !== undefined || create)) || Number(!!close) + Number(!!create) + Number(!!reopen) > 1) {
    return { error: 'Choose one track and one action: create, update, close or reopen' };
  }
  const id = ref !== undefined ? context?.resolve(ref) : key ?? (create ? randomUUID() : undefined);
  if (!id) return { error: 'Use ref or id to update a track, or create:true to add one' };
  const open = context?.digest?.tracks.find((track) => track.id === id);
  const existing = open ?? context?.records.get(id);
  if (create && existing) return { error: `Track ${id} already exists. Use ref or id to update it` };
  if (reopen && (!existing || open)) return { error: `Track ${id} is not closed` };
  if (close) {
    const closed = finish.safeParse({ id, close, ...fields });
    return closed.success ? { value: closed.data } : { error: `Invalid changes when closing track ${id}` };
  }
  if (context && !create && !existing) return { error: `There is no track ${id}. To add one, use create:true` };
  if (existing && !open && !reopen) return { error: `Track ${id} is closed. Use reopen:true to resume it` };
  if (!create && !reopen && !Object.keys(fields).length) return { error: `Track ${id} has no changes` };
  const input = withStoredLinks({ id, ...fields });
  const title = input.title === undefined ? existing?.title : cleanLine(input.title);
  const line = input.line === undefined ? existing?.line : cleanLine(input.line);
  if (title === undefined || (!title && (input.title !== undefined || !existing))) return { error: `Track ${input.id} has no title: name the work in plain words` };
  if (!line) return { error: `Track ${input.id} has no line: one plain line saying where it stands` };
  const long = overLimit(`The title of track ${input.id}`, title, DIGEST_LIMITS.trackTitle) ?? overLimit(`The line of track ${input.id}`, line, DIGEST_LIMITS.trackLine);
  if (long) return { error: long };
  const sessionId = cleanLine(input.sessionId);
  const value: LeadTrack = { id, title, line };
  if (input.goal) value.goal = input.goal;
  if (input.assignmentIds) value.assignmentIds = input.assignmentIds;
  if (input.reportIds) value.reportIds = input.reportIds;
  if (input.sessionIds) value.sessionIds = input.sessionIds;
  if (input.poolIds) value.poolIds = input.poolIds;
  if (input.results) value.results = input.results;
  if (sessionId) value.sessionId = sessionId;
  if (input.sessionId !== undefined && !sessionId) return { error: `Track ${id} needs a session id` };
  return { value };
};

const readChanges = <Input extends { id?: string | undefined }, Change extends { id: string }>(
  value: SectionInput,
  schema: z.ZodType<Input>,
  read: (input: Input) => Parsed<Change>,
  invalidListMessage: string,
): Parsed<Change[]> => {
  const list = z.array(schema).safeParse(listOf(value));
  if (!list.success) return { error: invalidListMessage };
  const changes: Change[] = [];
  for (const input of list.data) {
    if (input.id !== undefined) {
      const invalid = invalidId(input.id);
      if (invalid) return { error: invalid };
    }
    const change = read(input);
    if ('error' in change) return change;
    const id = invalidId(change.value.id);
    if (id) return { error: id };
    if (changes.some((other) => other.id === change.value.id)) return { error: `The id ${change.value.id} is named twice in one call` };
    changes.push(change.value);
  }
  return { value: changes };
};

export interface DigestChanges {
  questions: QuestionChange[];
  tracks: TrackChange[];
  news: string[];
  suggestions: string[] | null;
}

export const parseDigestInput = (input: DigestInput, context?: DigestContext): { changes: DigestChanges } | { error: string } => {
  const questions = readChanges(input.questions, questionInputSchema, (patch) => readQuestion(patch, context), 'Use create:true to add a question or id to edit or close one');
  if ('error' in questions) return questions;
  const tracks = readChanges(input.tracks, trackInputSchema, (patch) => readTrack(patch, context), 'Use create:true, title and line to add a track or ref or id to edit one');
  if ('error' in tracks) return tracks;
  const news = readLines(input.news, 'news', DIGEST_LIMITS.newsLine);
  if ('error' in news) return news;
  const suggestions = readLines(input.suggestions, 'suggestions', DIGEST_LIMITS.suggestion);
  if ('error' in suggestions) return suggestions;
  if (suggestions.value.length > DIGEST_LIMITS.suggestions) return { error: `suggestions takes at most ${DIGEST_LIMITS.suggestions} items; keep only what matters most` };
  const givesSuggestions = input.suggestions !== undefined && input.suggestions !== null;
  return { changes: { questions: questions.value, tracks: tracks.value, news: news.value, suggestions: givesSuggestions ? suggestions.value : null } };
};

const openIds = (items: readonly { id: string }[]) => items.map(({ id }) => id).join(', ') || 'none';

const withChange = <Item extends { id: string }>(items: readonly Item[], next: Item) => (
  items.some(({ id }) => id === next.id) ? items.map((item) => (item.id === next.id ? next : item)) : [...items, next]
);

export interface AppliedDigest {
  digest: LeadDigest;
  openQuestions: string[];
  answered: string[] | null;
  answeredRemoved: string[];
  droppedSuggestions: string[];
}

const sameCard = (left: Omit<LeadQuestion, 'at'>, right: Omit<LeadQuestion, 'at'>) => (
  left.title === right.title && left.about === right.about && left.question === right.question
  && left.recommended === right.recommended && left.sessionId === right.sessionId && left.directionId === right.directionId
  && left.options.length === right.options.length
  && left.options.every((option, index) => option.label === right.options[index]?.label && option.effect === right.options[index]?.effect)
);

const restoredTrack = (prior?: LeadTrack) => prior && trackSchema.parse({
  ...prior, assignmentIds: prior.assignmentIds?.slice(-200), reportIds: prior.reportIds?.slice(-200),
  sessionIds: prior.sessionIds?.slice(-200), poolIds: prior.poolIds?.slice(-64), results: prior.results?.slice(-20),
});

export const applyDigestChanges = (lead: Pick<Lead, 'digest' | 'answered' | 'dismissed'>, changes: DigestChanges, at: number,
  messageId?: string, pending?: ReadonlySet<string>, records?: ReadonlyMap<string, LeadTrack>): AppliedDigest | { error: string } => {
  const stored = lead.digest;
  const isAnswered = answeredTest(lead);
  let questions = stored?.questions ?? [];
  const lastUpdate = Math.max(stored?.updatedAt ?? 0, ...questions.map((question) => question.at));
  let updatedAt = Math.max(at, lastUpdate);
  let index = messageId ? Math.max(-1, ...questions.filter((item) => item.messageId === messageId).map((item) => item.messageIndex ?? 0)) : -1;
  for (const change of changes.questions) {
    const previous = questions.find(({ id }) => id === change.id);
    if ('close' in change) {
      if (!previous) return { error: `There is no question ${change.id}. Open questions: ${openIds(questions.filter((question) => !isAnswered(question)))}` };
      questions = questions.filter(({ id }) => id !== change.id);
      continue;
    }
    if (previous && !isAnswered(previous) && sameCard(previous, change)) continue;
    const anchor = messageId ? { messageId, messageIndex: ++index } : {};
    const revision = messageId || (previous && isAnswered(previous)) ? Math.max(lastUpdate + 1, at) : at;
    updatedAt = Math.max(updatedAt, revision);
    questions = withChange(questions, { ...change, at: revision, ...anchor });
  }
  const removable = (question: LeadQuestion) => isAnswered(question) && !pending?.has(answeredKey(question));
  const answeredRemoved = questions.filter(removable).map(({ id }) => id);
  questions = questions.filter((question) => !removable(question));
  const storedKeys = new Set(questions.map(answeredKey));
  const answered = (lead.answered ?? []).filter((entry) => storedKeys.has(entry));
  const openQuestions = questions.filter((question) => !isAnswered(question)).map(({ id }) => id);
  if (openQuestions.length > DIGEST_LIMITS.questions && openQuestions.length > (openDigest(lead)?.questions.length ?? 0)) {
    return { error: `That would leave ${openQuestions.length} open questions; the queue takes at most ${DIGEST_LIMITS.questions}. Close the ones that no longer need the user` };
  }

  let tracks = stored?.tracks ?? [];
  for (const change of changes.tracks) {
    if (!('close' in change)) {
      const previous = tracks.find(({ id }) => id === change.id) ?? restoredTrack(records?.get(change.id));
      tracks = withChange(tracks, { ...previous, ...change });
      continue;
    }
    if (!tracks.some(({ id }) => id === change.id)) return { error: `There is no track ${change.id}. Tracks in the digest: ${openIds(tracks)}` };
    tracks = tracks.filter(({ id }) => id !== change.id);
  }
  if (tracks.length > DIGEST_LIMITS.tracks) return { error: `That would leave ${tracks.length} tracks; the digest takes at most ${DIGEST_LIMITS.tracks}. Close the finished ones` };

  const news = [...(stored?.news ?? [])];
  const known = new Set(news.map(({ text }) => sameText(text)));
  for (const text of changes.news) {
    if (known.has(sameText(text))) continue;
    known.add(sameText(text));
    news.push({ text, at });
  }

  const refused = new Set((lead.dismissed ?? []).map(sameText));
  const offered = changes.suggestions ?? stored?.suggestions ?? [];
  return {
    digest: { questions, tracks, news: news.slice(-DIGEST_LIMITS.news), suggestions: offered.filter((item) => !refused.has(sameText(item))), updatedAt },
    openQuestions,
    answered: answered.length === (lead.answered ?? []).length ? null : answered,
    answeredRemoved,
    droppedSuggestions: (changes.suggestions ?? []).filter((item) => refused.has(sameText(item))),
  };
};

export const digestForLead = (digest: LeadDigest) => ({
  ...digest,
  questions: digest.questions.map(({ messageId: _messageId, messageIndex: _messageIndex, ...question }) => question),
  tracks: digest.tracks.map(({ poolIds, ...track }) => (poolIds ? { ...track, squadIds: poolIds.map(shownId) } : track)),
});

type LeadDigestPatch = { digest: LeadDigest & { needsYou: null; now: null }; answered?: string[] };

export const digestPatch = ({ digest, answered }: Pick<AppliedDigest, 'digest' | 'answered'>) => {
  const lead: LeadDigestPatch = { digest: { ...digest, needsYou: null, now: null } };
  if (answered) lead.answered = answered;
  return { openchamber: { lead } };
};
