import { bareActionAliases } from '../openchamber-control/actions.js';

export interface ActionDefinition {
  action: string;
  description: string;
}

export const multiActionSchema = (definitions: readonly ActionDefinition[], control = false) => {
  const actions = definitions.map((entry) => entry.action);
  const aliases = bareActionAliases(actions);
  return {
    property: {
      type: 'string',
      enum: [...actions, ...Object.keys(aliases)],
      description: control
        ? 'For combinations and examples use {action:"help",parameters:{topic:"session.send"}} with any full action name. Use session.markDone only on the user’s word. Only all:true stops all waits or watches.'
        : `OpenChamber action to perform (${definitions.map((entry) => `${entry.action}: ${entry.description}`).join('; ')})`,
    },
    required: ['action'],
    normalize: String.raw`        const actionAliases = ${JSON.stringify(aliases)}
        if (Object.hasOwn(actionAliases, args.action)) args.action = actionAliases[args.action]
`,
  };
};

export const singleActionSchema = (definition: ActionDefinition) => ({
  property: { type: 'string', description: `${definition.action}: ${definition.description}` },
  required: [],
  normalize: String.raw`        if (typeof args.action === "string" && args.action.trim().startsWith("{")) {
          try {
            const revived = JSON.parse(args.action)
            if (revived !== null && typeof revived === "object" && !Array.isArray(revived)) {
              const { action: _revivedAction, parameters: revivedParameters, ...revivedFields } = revived
              const nested = revivedParameters !== null && typeof revivedParameters === "object" && !Array.isArray(revivedParameters) ? revivedParameters : {}
              for (const [field, value] of Object.entries({ ...revivedFields, ...nested })) {
                if (!Object.hasOwn(args, field)) args[field] = value
              }
            }
          } catch {}
        }
        args.action = ${JSON.stringify(definition.action)}
`,
});
