import { useLayoutEffect, useState } from 'react';
import { createLatestRequestGate } from '@/components/views/files/openChangedFileWithoutRepository';

export function useChangedFileOpenGate(sessionId: string | null, active: boolean) {
  const [gate] = useState(createLatestRequestGate);
  useLayoutEffect(() => gate.cancel, [gate, sessionId, active]);
  return gate;
}
