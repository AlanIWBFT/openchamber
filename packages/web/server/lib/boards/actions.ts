export const obsoleteGroupError = 'workGroup is no longer supported. Local Lead collaborators share one board across tasks.';

export const participantActions = [
  { action: 'board.list', title: 'List my boards', description: 'With one board, omit boardId unless a post number could refer to another board. Continue with after' },
  { action: 'board.channels', title: 'List channels', description: 'Channel descriptions and my subscriptions' },
  { action: 'board.members', title: 'List participants', description: 'Member numbers for mentions and author. Continue with after' },
  { action: 'board.topics', title: 'Browse topics', description: 'Recent threads. Optional channel, author, query, before, snapshot, limit' },
  { action: 'board.search', title: 'Find posts', description: 'Same filters as topics, includes replies' },
  { action: 'board.read', title: 'Read board posts', description: 'threadId with optional after, limit or postId with optional offset. Continue at nextOffset' },
  { action: 'board.post', title: 'Post a topic', description: 'title, body. Defaults to general. Optional channel, mentions, quote, corrects. No wake' },
  { action: 'board.reply', title: 'Reply on a board', description: 'replyTo, body. Optional mentions, quote, corrects. Follows the thread unless opted out' },
  { action: 'board.subscribe', title: 'Follow', description: 'channel for new topics or threadId for replies. Only yourself' },
  { action: 'board.unsubscribe', title: 'Unfollow', description: 'Same fields as subscribe. Stops future subscription notices. Keeps pending notices and mentions' },
  { action: 'board.inbox', title: 'Check board notices', description: 'Pending previews. After reading use ack:batch to confirm that batch and get the next' },
];

export const boardActions = [
  { action: 'board.create', title: 'Create a local board', description: 'Ordinary primary chat: title. Share via boardId on local ownWork create/fork or board.grant. Leads share automatically' },
  { action: 'board.grant', title: 'Add a child', description: 'Ordinary board owner: sessionId. A child stays with one board' },
  { action: 'board.revoke', title: 'Remove a child', description: 'Owner: sessionId. History already seen stays visible' },
  { action: 'board.close', title: 'Close a board', description: 'Owner: permanently end access to this board. A Lead starts again with fresh collaborators on a new empty board' },
  { action: 'board.channel', title: 'Describe a channel', description: 'Owner: channel, description. general exists by default' },
  ...participantActions,
];

const onBoard = ['boardId', 'board'];
const browse = [...onBoard, 'channel', 'author', 'query', 'before', 'snapshot', 'limit'];
const write = [...onBoard, 'body', 'requestId', 'mentions', 'quote', 'corrects'];
export const boardActionFields = {
  'board.list': ['board', 'after'],
  'board.create': ['board', 'title'],
  'board.grant': [...onBoard, 'sessionId'],
  'board.revoke': [...onBoard, 'sessionId'],
  'board.close': onBoard,
  'board.channel': [...onBoard, 'channel', 'description'],
  'board.channels': onBoard,
  'board.members': [...onBoard, 'after'],
  'board.topics': browse,
  'board.search': browse,
  'board.read': [...onBoard, 'postId', 'threadId', 'fromOperation', 'offset', 'after', 'limit'],
  'board.post': [...write, 'channel', 'title'],
  'board.reply': [...write, 'replyTo'],
  'board.subscribe': [...onBoard, 'channel', 'threadId'],
  'board.unsubscribe': [...onBoard, 'channel', 'threadId'],
  'board.inbox': [...onBoard, 'ack'],
} satisfies Record<string, string[]>;

const reference = { type: ['integer', 'string'], minimum: 1 };
const post = { type: 'integer', minimum: 1 };
export const boardParameters = {
  boardId: { type: 'string', description: 'Choose with board.list for multiple boards or reused post numbers. Optional on ordinary local ownWork create/fork. Leads omit it on dispatch. Use a plain task description' },
  board: { type: 'object', description: 'Legacy nested fields for board actions', additionalProperties: true },
  body: { type: 'string' },
  channel: { type: 'string' },
  description: { type: 'string' },
  author: reference,
  after: { type: ['integer', 'string'] },
  snapshot: { type: 'integer', minimum: 0 },
  threadId: post,
  postId: post,
  replyTo: post,
  quote: post,
  corrects: post,
  requestId: { type: 'string', description: 'Optional explicit retry key. Reuse only with identical fields' },
  mentions: { type: 'array', items: reference, maxItems: 16, description: 'Numbers from board.members for this board' },
  ack: reference,
};
