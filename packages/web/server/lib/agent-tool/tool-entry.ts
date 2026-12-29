import { isRecord, isString } from '../shared/guards.js';
import { AGENT_TOOL_ACTION_TITLES, REPORT_TOOL } from '../openchamber-control/actions.js';
import { protectedActions } from '../openchamber-control/operation-schema.js';
import { refusalThrownInScript } from '../session-lead/agent-tool-plugin.js';
import { SECRET_RUN_FIELDS, rejectedInput, unconfirmedControl, unknownParameterError, type ParameterSchema } from './action-parameters.js';
import { multiActionSchema, singleActionSchema, type ActionDefinition } from './action-schema.js';
import { ANSWER_FETCH_TIMEOUT, ANSWER_METADATA, ANSWER_WAIT_RELEASE, TOOL_SCHEMA_VERSION, answerClosedInChat, answerConnectionLost, answerWaitSetup } from './answer-wait-plugin.js';
import { TEAM_WINDOW } from './call-context.js';
import { cardTool } from './card-tools.js';
import { SQUAD_CLAIM } from './gated-tools.js';
import { REPORT_RENDER_ACCEPTED, shareFoldBlock } from './render-tool.js';
import { SECRET_PARAMETER_PROPERTIES } from './secret-tool.js';

interface ToolEntryOptions {
  name: string;
  description: string;
  definitions: readonly ActionDefinition[];
  parameters: Record<string, ParameterSchema>;
  codeMode: boolean;
  operationRecovery?: boolean;
  answers?: { waitsWhen: string; closedInChatNote: string; connectionLostNote: string } | null;
  secretRun?: boolean; shareFields?: readonly string[] | null;
}

const booleanNormalizationBlock = (parameters: Record<string, ParameterSchema>) => {
  const booleanParameters = Object.entries(parameters)
    .filter(([, schema]) => schema.type === 'boolean')
    .map(([parameter]) => parameter);
  if (booleanParameters.length === 0) return '';
  return String.raw`        // A harness can stringify a boolean on the way here, and every
        // downstream === true would read "true" as false. Exactly the two
        // spellings are normalized, for the fields this tool declares boolean;
        // every other value keeps its identity for the server's strict check.
        for (const field of ${JSON.stringify(booleanParameters)}) {
          if (field === "all" && (args.action === "wait.stop" || args.action === "watch.stop")) continue
          if (args[field] === "true") args[field] = true
          else if (args[field] === "false") args[field] = false
        }
`;
};

const dependsOnRevivalBlock = (parameters: Record<string, ParameterSchema>) => {
  if (!Object.hasOwn(parameters, 'dependsOn')) return '';
  return String.raw`        if (typeof args.dependsOn === "string") {
          try {
            const revived = JSON.parse(args.dependsOn)
            if (Array.isArray(revived)) args.dependsOn = revived
          } catch {}
        }
`;
};

const SECRET_RUN_PERMISSION = String.raw`        if (args.action === "secret.run") {
          const fieldError = (${unknownParameterError.toString()})(args, ${JSON.stringify(SECRET_RUN_FIELDS)}, ${JSON.stringify({ inputs: SECRET_PARAMETER_PROPERTIES.inputs })}, args.action, { isRecord: ${isRecord.toString()}, isString: ${isString.toString()} }, ${JSON.stringify(Object.keys(SECRET_PARAMETER_PROPERTIES))})
          if (fieldError) return failure({ schemaVersion: ${TOOL_SCHEMA_VERSION}, ok: false, action: args.action, error: { message: fieldError, kind: "usage" } })
          const command = secretRunCommand(args)
          if (command.error) return failure({ schemaVersion: ${TOOL_SCHEMA_VERSION}, ok: false, action: args.action, error: { message: command.error, kind: "usage" } })
          if (typeof ctx.permission?.assert !== "function") {
            return failure({ schemaVersion: ${TOOL_SCHEMA_VERSION}, ok: false, action: args.action, error: { message: "This OpenCode cannot ask the user to approve a command, so secret.run is unavailable; use secret.request", kind: "runtime" } })
          }
          const line = secretRunCommandLine(command.program, command.args)
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "shell",
            resources: [line],
            save: [command.program + " *"],
            source: { type: "tool", messageID: context.messageID, id: context.id },
          })
        }
`;

const retryWrite = `const send = async (address) => {
            const response = await fetch(address.url, { ...init, headers: { ...init.headers, authorization: "Bearer " + address.token } })
            return { response, content: (await response.text()).trim() }
          }
          const { response, content } = await send(connection).catch(error => {
            if (context.signal?.aborted || !${JSON.stringify(protectedActions)}.includes(args.action) ||
                ![context.sessionID, context.messageID, context.id].every(id => typeof id === "string" && id.trim() && !id.includes("\\0"))) throw error
            const fresh = resolveConnection()
            if (!fresh?.url || !fresh.token) throw error
            return send(fresh)
          })`;

const controlFailure = `        const rejectInput = ${rejectedInput.toString()}
        const unconfirmed = ${unconfirmedControl.toString()}
        let worker
        const recovery = () => worker === undefined && (args.action === "board.post" || args.action === "board.reply")
          ? rejectInput(args.action, "Could not verify the session identity. Retry the call to check it again.")
          : unconfirmed(args.action, worker)
`;

export const createToolEntry = ({ name, description, definitions, parameters, codeMode, answers = null, secretRun = false, shareFields = null, operationRecovery }: ToolEntryOptions) => {
  const card = cardTool(name, codeMode);
  const carriesClaim = name === REPORT_TOOL || name === 'openchamber';
  const normalizeBooleans = booleanNormalizationBlock(parameters);
  const reviveDependsOn = dependsOnRevivalBlock(parameters);
  const [definition] = definitions;
  const control = name === 'openchamber';
  const callID = control ? 'callID: context.id, ' : '';
  const actionSchema = definitions.length === 1 && definition ? singleActionSchema(definition) : multiActionSchema(definitions, control);
  const send = control && operationRecovery ? retryWrite : `const response = await ${name === REPORT_TOOL ? 'fetchWhenServerAnswers' : 'fetch'}(endpoint, init)${name === 'openchamber_render' ? REPORT_RENDER_ACCEPTED : ''}
          const content = (await response.text()).trim()`;
  return String.raw`    tools.add({
      name: ${JSON.stringify(name)},
      description: ${JSON.stringify(description)},
      options: { codemode: ${card.mode} },
      input: {
        type: "object",
        properties: {
          action: ${JSON.stringify(actionSchema.property)},
          parameters: { type: "object", properties: ${JSON.stringify(parameters)}, additionalProperties: true, description: "Inputs for the action; use an empty object when none are needed" },
        },
        required: ${JSON.stringify(actionSchema.required)},
        // Models routinely put the inputs next to the action; the schema has to
        // let that reach execute() instead of rejecting the call.
        additionalProperties: true,
      },
      async execute(input, context) {
        ${card.guard}
        const { action: requestedAction, parameters, ...flattened } = input ?? {}
        const args = { ...flattened, ...(parameters ?? {}), action: typeof requestedAction === "string" ? requestedAction.trim() : requestedAction }
        // Revive JSON-stringified links only; prompts and titles stay text.
        if (typeof args.link === 'string') {
          try {
            const revived = JSON.parse(args.link)
            if (revived !== null && typeof revived === 'object' && !Array.isArray(revived)) args.link = revived
          } catch {}
        }
${reviveDependsOn}${actionSchema.normalize}${shareFoldBlock(shareFields)}${normalizeBooleans}        const actionTitles = ${JSON.stringify(AGENT_TOOL_ACTION_TITLES)}
        const title = Object.hasOwn(actionTitles, args.action) ? actionTitles[args.action] : args.action
        const progress = (extra) => context.progress({
          ${name}: {
            schemaVersion: ${TOOL_SCHEMA_VERSION},
            action: args.action,
            description: title,
            ...extra,
          },
        })
        await progress()
        const connection = resolveConnection()
        const endpoint = connection?.url
        const token = connection?.token
        // No output schema is declared, so a result must never carry an output
        // field: OpenCode rejects that with "Tool result declared output
        // without an output schema". The envelope travels as text content.
${name === 'openchamber' ? refusalThrownInScript : ''}        const failure = (payload) => ${name === 'openchamber' ? 'refusedInScript(payload) ?? ' : ''}({
          content: JSON.stringify(payload),
          metadata: { openchamber: { schemaVersion: ${TOOL_SCHEMA_VERSION}, ${callID}action: args.action, description: title, ok: false } },
        })
        const badParameters = parameters != null && (typeof parameters !== "object" || Array.isArray(parameters))
        const conflictingAction = parameters && Object.hasOwn(parameters, "action") && parameters.action !== requestedAction && parameters.action !== args.action
        const duplicate = ${control ? 'Object.keys(flattened).find(key => Object.hasOwn(parameters ?? {}, key))' : 'undefined'}
${control ? controlFailure : ''}        if (badParameters || conflictingAction || duplicate !== undefined) {
          const message = badParameters ? "parameters must be an object" : conflictingAction ? "parameters.action conflicts with action" : ${control ? '"Use " + (/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(duplicate) ? duplicate : "each field") + " only once, inside parameters."' : '""'}
          return failure({ schemaVersion: ${TOOL_SCHEMA_VERSION}, ok: false, action: typeof args.action === "string" ? args.action : "unknown", error: {
            message: ${control ? 'rejectInput(args.action, message)' : 'message'},
            kind: "usage",
          } })
        }
        if (!endpoint || !token) {
          return failure({ schemaVersion: ${TOOL_SCHEMA_VERSION}, ok: false, action: args.action, error: { message: "OpenChamber managed tool connection is unavailable"${control ? ', kind: "runtime"' : ''} } })
        }
${secretRun ? SECRET_RUN_PERMISSION : ''}${answers ? answerWaitSetup(answers.waitsWhen) : ''}
        try {${carriesClaim ? SQUAD_CLAIM : ''}
          ${control ? 'worker = Boolean(poolFence)' : ''}
          const init = {
            method: "POST",
            headers: {
              authorization: "Bearer " + token,
              "content-type": "application/json",
            },
            // OpenChamber resolves the directory from the session id.
            body: JSON.stringify({
              input: args, sessionID: context.sessionID, messageID: context.messageID, callID: context.id,
              ${carriesClaim ? 'poolFence, ' : ''}tool: ${JSON.stringify(name)}, ${name === 'openchamber' ? TEAM_WINDOW : ''}
            }),
            signal: ${answers ? 'waitSignal' : 'context.signal'},${answers ? ANSWER_FETCH_TIMEOUT : ''}
          }
          ${send}
          let result = null
          try { result = JSON.parse(content) } catch {}
          const valid = result?.schemaVersion === ${TOOL_SCHEMA_VERSION} && typeof result?.ok === "boolean" && typeof result?.action === "string"
          await progress({ ok: valid && result.ok === true${name === 'openchamber_render' ? ', ...accepted' : ''} })
          ${control ? 'if (valid) refusedInScript(result)\n          ' : ''}if (valid) return { content, metadata: { openchamber: { schemaVersion: ${TOOL_SCHEMA_VERSION}, ${callID}action: args.action, description: title, ok: result.ok === true${answers ? ANSWER_METADATA : ''}${card.result} } } }
          const verify = ${control ? 'recovery()' : 'undefined'}
          const invalid = response.status === 401 ? "OpenChamber did not accept this tool's credentials. " + (verify ?? "Try again; if it repeats, tell the user that restarting OpenChamber usually fixes it.") : verify ?? "OpenChamber returned an invalid response"
          return failure({ schemaVersion: ${TOOL_SCHEMA_VERSION}, ok: false, action: args.action, error: { message: invalid, kind: "runtime", status: response.status } })
        } catch (error) {
          // A stopped call stays a stopped call. Since OpenCode 2.3.0 a tool
          // that reads context.signal stops cooperatively, and what it returns
          // is recorded as the call's result: an ok:false envelope here would
          // read as an ordinary completed call, and the chat would drop the
          // page or secret card the user stopped.
          if (context.signal?.aborted || error?.refusedInScript) throw error${answers ? answerClosedInChat(answers.closedInChatNote) + answerConnectionLost(answers.connectionLostNote) : ''}
          return failure({ schemaVersion: ${TOOL_SCHEMA_VERSION}, ok: false, action: args.action, error: { message: ${control ? 'recovery() ?? ' : ''}(error instanceof Error ? error.message : String(error)), kind: "runtime" } })
        }${answers ? ANSWER_WAIT_RELEASE : ''}
      },
    })
`;
};
