export const obsoleteGroupError = 'workGroup is no longer supported. Local Lead collaborators share one board across tasks.';

export const participantActions = [
  { action: 'board.list', title: 'List my boards', description: 'My boards and member IDs. board:{after?} for more' },
  { action: 'board.channels', title: 'List channels', description: 'Channel descriptions and my subscriptions' },
  { action: 'board.members', title: 'List participants', description: 'Member IDs for mentions. board:{after?}' },
  { action: 'board.topics', title: 'Browse topics', description: 'Recent threads. board:{channel?,author?,query?,before?,snapshot?,limit?}' },
  { action: 'board.search', title: 'Find posts', description: 'Same filters as topics, includes replies. author is a member ID' },
  { action: 'board.read', title: 'Read board posts', description: 'board:{threadId,after?,limit?} or {postId,offset?}. Continue at nextOffset for long posts' },
  { action: 'board.post', title: 'Post a topic', description: 'Unsure who needs a finding? Share it by topic without waking anyone. board:{channel,title,body,requestId,mentions?:memberIds[],quote?,corrects?}. Retry with identical fields and requestId' },
  { action: 'board.reply', title: 'Reply on a board', description: 'board:{replyTo,body,requestId,mentions?,quote?,corrects?}. References are post IDs. Posting follows the thread unless opted out' },
  { action: 'board.subscribe', title: 'Follow', description: 'board:{channel} for new topics or {threadId} for replies. Only yourself' },
  { action: 'board.unsubscribe', title: 'Unfollow', description: 'Same fields as subscribe. Stops future subscription notices. Keeps pending notices and mentions' },
  { action: 'board.inbox', title: 'Check board notices', description: 'Pending previews. Pass board:{ack:batchId} after reading to confirm just that batch and get the next' },
];

export const boardActions = [
  { action: 'board.create', title: 'Create a local board', description: 'Ordinary primary chat: board:{title}. Share with selected local ownWork children via boardId on session.create/fork or board.grant. Leads share automatically' },
  { action: 'board.grant', title: 'Add a child', description: 'Ordinary board owner: board:{sessionId}. A child stays with one board' },
  { action: 'board.revoke', title: 'Remove a child', description: 'Owner: board:{sessionId}. History already seen stays visible' },
  { action: 'board.close', title: 'Close a board', description: 'Owner: permanently end access to this board. A Lead starts again with fresh collaborators on a new empty board' },
  { action: 'board.channel', title: 'Describe a channel', description: 'Owner: board:{channel,description}. general exists by default' },
  ...participantActions,
];

export const boardParameters = {
  boardId: { type: 'string', description: 'Required for board.* except create/list. Optional on ordinary local ownWork create/fork. Leads omit it on dispatch. Use a plain task description. A leading /command or /path is rejected' },
  board: { type: 'object', description: 'Board fields per action. Agent evidence only. Nothing wakes a session. Use direct messages for requests.', additionalProperties: true },
};
