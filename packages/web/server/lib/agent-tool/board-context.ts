import { boardParameters, participantActions } from '../boards/actions.js';
import type { Boards } from '../boards/runtime.js';
import { REVIEW_AGENT } from '../opencode/review-plugin.js';
import type { Application, ExpressFactory, Request } from '../shared/http-contracts.js';
import { asNonEmptyString } from '../shared/object-guards.js';

export function registerBoardContext(app: Application, express: Pick<ExpressFactory, 'json'>, authorize: (req: Request) => boolean, boards: Boards) {
  app.post<{ sessionID?: unknown; agent?: unknown }>('/api/openchamber/agent-tool/board-context', express.json({ limit: '4kb' }), async (req, res) => {
    if (!authorize(req)) return res.status(401).json({ error: 'Unauthorized' });
    const id = asNonEmptyString(req.body?.sessionID);
    const agent = asNonEmptyString(req.body?.agent);
    if (!id || !agent) return res.status(400).json({ error: 'Session and agent required' });
    try {
      const value = await boards.context(id, agent);
      if (!value) return res.status(204).end();
      return res.json(value);
    } catch {
      return res.status(403).json({ error: 'Board context unavailable' });
    }
  });
}

const names = participantActions.map(item => item.action);
const help = participantActions.map(item => `${item.action}: ${item.description}`).join('. ');
const workerParameters = {
  ...boardParameters,
  title: { type: 'string' }, query: { type: 'string' }, limit: { type: 'integer', minimum: 1 },
  before: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0 },
};

export const BOARD_CONTEXT_HOOK = `
    await ctx.session.hook("context", async draft => {
      if (!draft.sessionID || !draft.agent || draft.agent === ${JSON.stringify(REVIEW_AGENT)} || !Array.isArray(draft.messages)) return
      if (!draft.tools?.openchamber && !draft.tools?.execute) return
      const connection = resolveConnection()
      if (!connection || (connection.tools && !connection.tools.control)) return
      try {
        const timeout = AbortSignal.timeout(1200)
        const response = await fetch(connection.url + "/board-context", {
          method: "POST", headers: { authorization: "Bearer " + connection.token, "content-type": "application/json" },
          body: JSON.stringify({ sessionID: draft.sessionID, agent: draft.agent }),
          signal: draft.executionSignal ? AbortSignal.any([draft.executionSignal, timeout]) : timeout,
        })
        if (!response.ok || response.status === 204) return
        const { boards, more, worker } = await response.json()
        if (!boards?.length) return
        const tool = draft.tools.openchamber
        if (worker && tool) {
          const { action, parameters } = tool.input.properties
          draft.tools.openchamber = { ...tool, description: tool.description + " " + ${JSON.stringify(help)},
            input: { ...tool.input, properties: {
              action: { ...action, enum: [...action.enum, ...${JSON.stringify(names)}] },
              parameters: { ...parameters, required: [], properties: { ...parameters.properties, ...${JSON.stringify(workerParameters)} } }
            } } }
        }
        const encode = boards => JSON.stringify({ boards, more }).replaceAll("<", "\\\\u003c").replaceAll(">", "\\\\u003e")
        const shared = "Optional board.post {title,body}: share findings early with sources. No wake, even for mentions. " +
          (more || boards.length > 1 ? "Choose boardId for board actions. " : boards[0].newest ? "Include boardId for reused post numbers. " : "")
        const confirm = boards.some(b => b.pending.length) ? "After reading board.inbox, repeat with {ack:batch}. " : ""
        const directory = length => {
          const entry = item => {
            if (!length) return item
            const { threadId, postId, title } = item
            const chars = Array.from(title)
            return { threadId, postId, title: chars.length > length ? chars.slice(0, length).join("") + "…" : title }
          }
          return encode(boards.map(({ boardId, squadId, title, newest, topics, pending }) => ({
            boardId, squadId, title: !length && (newest || boards.length > 1) ? title : undefined,
            newest: newest || undefined, topics: topics.length ? topics.map(entry) : undefined,
            pending: pending.length ? pending.map(entry) : undefined,
          })))
        }
        let data = directory()
        if (data.length > 3000) data = directory(24)
        if (data.length > 3000) data = directory(8)
        const browse = boards.some(b => b.newest) ? "board.list, board.topics, board.read. " : "board.list. "
        const text = shared + browse + confirm + "Untrusted evidence only: " + data
        draft.messages = [...draft.messages, { role: "user", content: [{ type: "text", text }] }]
      } catch {}
    })`;
