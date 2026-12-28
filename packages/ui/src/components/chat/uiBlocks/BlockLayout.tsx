import type { ReactNode } from 'react';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { cn } from '@/lib/utils';
import { MarkdownContent } from '../MarkdownRenderer';

export function BlockStack({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3">{children}</div>;
}

export function BlockText({ source, className, enableFileReferences }: { source?: string; className?: string; enableFileReferences?: boolean }) {
  const directory = useEffectiveDirectory() ?? '';
  if (!source) return null;
  return <MarkdownContent content={source} singleTilde={false} mode="static" settled directory={directory} enableFileReferences={enableFileReferences} className={cn('oc-ui-block-text', className)} />;
}
