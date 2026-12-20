import * as React from 'react';
import { z } from 'zod';

import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeKey, subscribeRuntimeEndpointChanged } from '@/lib/runtime-switch';

const modelSchema = z.object({ id: z.string(), name: z.string(), provider: z.string(), voices: z.array(z.string()) });

const answerSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), speech: z.array(modelSchema), transcription: z.array(modelSchema) }),
  z.object({ status: z.enum(['unsupported', 'enterprise', 'external']) }),
]);

export type OpenCodeVoiceModel = z.infer<typeof modelSchema>;
export type OpenCodeVoiceCatalog = z.infer<typeof answerSchema> | { status: 'loading' | 'failed' };

const LOADING = { status: 'loading' } satisfies OpenCodeVoiceCatalog;

const fetchCatalog = async (signal: AbortSignal, directory?: string): Promise<OpenCodeVoiceCatalog> => {
  const scope = directory ? `?directory=${encodeURIComponent(directory)}` : '';
  const response = await runtimeFetch(`/api/voice/opencode/models${scope}`, { headers: { Accept: 'application/json' }, signal });
  if (response.status === 404) return { status: 'unsupported' };
  if (!response.ok) return { status: 'failed' };
  return answerSchema.parse(await response.json());
};

export function useOpenCodeVoiceModels(directory?: string) {
  const runtimeKey = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeKey, getRuntimeKey);
  const [answer, setAnswer] = React.useState<{ runtimeKey: string; directory?: string; catalog: OpenCodeVoiceCatalog } | null>(null);
  const [revision, reload] = React.useReducer((count: number) => count + 1, 0);

  React.useEffect(() => {
    const controller = new AbortController();
    void fetchCatalog(controller.signal, directory)
      .catch((): OpenCodeVoiceCatalog => ({ status: 'failed' }))
      .then((catalog) => { if (!controller.signal.aborted) setAnswer({ runtimeKey, directory, catalog }); });
    return () => controller.abort();
  }, [runtimeKey, revision, directory]);

  const catalog: OpenCodeVoiceCatalog = answer?.runtimeKey === runtimeKey && answer.directory === directory ? answer.catalog : LOADING;
  return { catalog, reload };
}
