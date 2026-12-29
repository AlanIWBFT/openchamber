import type { SessionSwitchModelInput } from '@opencode/client';
import type { ModelSelection } from './catalog-models.js';
import type { BoardDispatch } from './create-session.js';
import type { SessionClient } from './opencode-client-contract.js';
import { withSessionLocation } from './session-location-gate.js';
import type { createSessionMetadataStore } from './session-metadata-store.js';

type SwitchModel = { -readonly [Key in keyof SessionSwitchModelInput['model']]: SessionSwitchModelInput['model'][Key] };

export async function applySessionSelection({ client, sessionID, model, agent, variant }: {
  client: SessionClient;
  sessionID: string;
  model: ModelSelection;
  agent: string | null | undefined;
  variant: string | null | undefined;
}) {
  const selected: SwitchModel = { id: model.modelID, providerID: model.providerID };
  if (variant) selected.variant = variant;
  await client.session.switchModel({ sessionID, model: selected });
  if (agent) await client.session.switchAgent({ sessionID, agent });
}

export function withSessionTarget(store: ReturnType<typeof createSessionMetadataStore>, sessionID: string, agent: string | null | undefined,
  recheck: BoardDispatch['recheckSessionTarget'], selectForSend: BoardDispatch['selectForSend']) {
  const verify = () => recheck?.(agent);
  const checked = async <T>(apply: () => Promise<T>) => {
    await verify();
    return apply();
  };
  const admit = <T>(apply: () => Promise<T>) => recheck
    ? withSessionLocation(sessionID, () => store.runForSession(sessionID, () => checked(apply)))
    : apply();
  const select = (apply: () => Promise<void>) => {
    const start = () => {
      recheck?.startSelection?.();
      return apply();
    };
    if (!selectForSend) return admit(start);
    const lead = () => selectForSend(agent ?? undefined, () => checked(start));
    return recheck ? withSessionLocation(sessionID, lead) : lead();
  };
  return { verify, admit, select };
}
