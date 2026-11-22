import { z } from 'zod';
import { isLoopbackUrl } from '@/lib/browser/url';
import { spaceIdOfDirectory } from '@/lib/spaces/space-route';

export const browserOpenUrlSchema = z.string().min(1);

export const addressMarkOf = (directory: string, address: string, label: string): { icon: 'instance'; label: string } | undefined => (
  spaceIdOfDirectory(directory) !== null && isLoopbackUrl(address) ? { icon: 'instance', label } : undefined
);
