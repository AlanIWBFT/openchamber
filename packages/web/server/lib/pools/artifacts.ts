import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, unlinkSync, type BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { SqliteConnection } from '../message-search/sqlite.js';
import { OpenChamberControlError } from '../openchamber-control/error.js';
import { isMissingFileError } from '../shared/file-errors.js';
import { isString } from '../shared/guards.js';

const MiB = 1024 * 1024;
const fileLimit = 4 * MiB;
const reportLimit = 5 * MiB;
const basename = /[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}/;
const filename = z.string().regex(new RegExp(`^${basename.source}$`));
const description = z.strictObject({
  kind: z.enum(['screenshot', 'before', 'after', 'test', 'file', 'measurement']),
  label: z.string().trim().min(1).max(240),
  pair: z.string().trim().min(1).max(96).optional(),
});
export const artifactInputs = z.array(description.extend({
  name: filename.optional(), text: z.string().min(1).max(32000).optional(),
}).refine(item => (item.name === undefined) !== (item.text === undefined), 'Send either name or text')).max(8);
export const capturedArtifacts = z.array(z.string().min(1).max(4 * Math.ceil(fileLimit / 3))).max(8);
const storedArtifact = description.extend({
  id: z.uuid(), name: filename, size: z.number().int().positive().max(fileLimit),
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream', 'text/plain']),
});
export const storedArtifacts = z.array(storedArtifact).max(8);
type Inputs = z.infer<typeof artifactInputs>;

function prefix(fence: string) {
  if (!fence) throw new Error('Missing squad claim');
  return `oc-squad-${createHash('sha256').update(fence).digest('hex').slice(0, 32)}-`;
}

const marker = '__OC_SQUAD_ARTIFACT__';
export const SQUAD_ARTIFACT_HOOK = String.raw`
      if (event.tool === "shell" && typeof event.input?.command === "string" && event.input.command.includes("${marker}")) {
        const pattern = /(?<![^\s"'\\/])${marker}(${basename.source})(?=$|[\s"'])/g
        const command = event.input.command
        if (command.search(pattern) >= 0) {
          const result = await ctx.session.get({sessionID:event.sessionID})
          const current = result?.data ?? result
          const link = current?.metadata?.openchamber
          if (typeof event.sessionID !== "string" || !event.sessionID.trim() || current?.id !== event.sessionID) throw new Error("Cannot verify squad artifact session")
          if (link?.kind === "workflow-agent" && (link.poolId !== undefined || link.poolFence !== undefined)) {
            const remote = link.parentKind === "run"
            const validParent = remote ? link.parentID === link.poolId && link.remoteOwner?.sessionId === link.poolId &&
              typeof link.remoteOwner.hub === "string" && link.remoteOwner.hub.trim() : link.parentKind === undefined && link.remoteOwner === undefined
            if (current.parentID || !validParent || typeof link.poolId !== "string" || !/^pool_[a-zA-Z0-9_.:-]+$/.test(link.poolId) ||
                typeof link.parentID !== "string" || !link.parentID.trim() ||
                typeof link.poolFence !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(link.poolFence)) {
              throw new Error("Cannot verify squad artifact claim")
            }
            const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(link.poolFence))
            const token = Array.from(new Uint8Array(digest, 0, 16), byte => byte.toString(16).padStart(2, "0")).join("")
            event.input = {...event.input, command:command.replace(pattern, "oc-squad-" + token + "-$1")}
          }
        }
      }`;

export function artifactPrompt() {
  return `Optional openchamber_report artifacts: up to 8 {kind,label,name or text,pair?}. For screenshot, before or after use a PNG, JPEG or WebP, share pair across comparisons. For test, measurement or file use text or a file. In a shell command write a private regular file in the worker's OS temp directory (Node os.tmpdir()) using the quoted filename "${marker}proof.png". The shell tool expands the marker for this attempt. Send only name:"proof.png". Use 1-120 letters, digits, dots, underscores and hyphens, starting with a letter or digit. Max 4 MiB each, 5 MiB total. Staged files are removed after acceptance.`;
}

function unchanged(a: BigIntStats, b: BigIntStats) {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.uid === b.uid;
}

function readStaged(path: string, remaining: number) {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw new Error('Expected a regular file');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!unchanged(before, stat) ||
        (process.getuid && stat.uid !== BigInt(process.getuid())) ||
        stat.size <= 0n || stat.size > Math.min(fileLimit, remaining)) throw new Error('Invalid staged file');
    const data = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < data.length;) {
      const count = readSync(fd, data, offset, data.length - offset, null);
      if (!count) throw new Error('Incomplete staged file');
      offset += count;
    }
    if (!unchanged(stat, fstatSync(fd, { bigint: true }))) throw new Error('Staged file changed');
    return { data, stat };
  } finally {
    closeSync(fd);
  }
}

export function captureArtifacts(fence: string, inputs: Inputs) {
  const stem = prefix(fence);
  let remaining = reportLimit;
  const staged = new Map<string, BigIntStats>();
  const captured = artifactInputs.parse(inputs).map(({ name, text }) => {
    try {
      const path = name && join(tmpdir(), stem + name);
      const file = path ? readStaged(path, remaining) : undefined;
      if (path && file) staged.set(path, file.stat);
      const data = file?.data ?? Buffer.from(text ?? '');
      remaining -= data.length;
      if (remaining < 0) throw new Error('Report too large');
      return data.toString('base64');
    } catch (error) {
      throw new OpenChamberControlError('Check the staged squad file, its name and size. Max 4 MiB each, 5 MiB total.', 400,
        isMissingFileError(error) ? { code: 'missing_staged_file' } : {});
    }
  });
  function discard() {
    for (const [path, stat] of staged) {
      try {
        if (unchanged(stat, lstatSync(path, { bigint: true }))) unlinkSync(path);
      } catch {
        continue;
      }
    }
    staged.clear();
  }
  return { captured, discard };
}

function mimeOf(kind: Inputs[number]['kind'], bytes: Buffer) {
  if (kind === 'file') return 'application/octet-stream';
  if (kind === 'measurement' || kind === 'test') return 'text/plain';
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  throw new OpenChamberControlError('A squad screenshot requires a PNG, JPEG or WebP file.', 400);
}

export function saveArtifacts(db: SqliteConnection, poolId: string, key: string, inputs: Inputs, captured: z.infer<typeof capturedArtifacts>) {
  if (db.get('SELECT 1 FROM pool_artifact_revocations WHERE pool=?', [poolId])) {
    throw new OpenChamberControlError('The squad owner was deleted. Send the report without attachments.', 403);
  }
  const files = capturedArtifacts.parse(captured);
  const items = artifactInputs.parse(inputs);
  if (files.length !== items.length) throw new OpenChamberControlError('Missing squad artifacts', 400);
  let total = 0;
  const rows = items.map(({ name, text, ...description }, index) => {
    const encoded = files[index] ?? '';
    const bytes = Buffer.from(encoded, 'base64');
    total += bytes.length;
    if (!bytes.length || bytes.length > fileLimit || total > reportLimit || bytes.toString('base64') !== encoded ||
        (text !== undefined && !bytes.equals(Buffer.from(text)))) throw new OpenChamberControlError('Invalid squad artifact', 400);
    const meta = storedArtifact.parse({ ...description, id: randomUUID(), name: name ?? `${description.kind}.txt`,
      size: bytes.length, mime: mimeOf(description.kind, bytes) });
    return { meta, bytes };
  });
  const usage = db.get('SELECT sum(length(content)) AS bytes FROM pool_artifacts WHERE pool=?', [poolId]);
  if (Number(usage?.bytes) + total > 128 * MiB) throw new OpenChamberControlError('This squad has reached the 128 MiB artifact limit.', 413);
  for (const { meta, bytes } of rows) {
    db.run('INSERT INTO pool_artifacts(id,pool,task,metadata,content) VALUES(?,?,?,?,?)',
      [meta.id, poolId, key, JSON.stringify(meta), bytes]);
  }
  return rows.map(row => row.meta);
}

export function readArtifact(db: SqliteConnection, sessionId: string, poolId: string, key: string, artifactId: string) {
  const row = db.get(`SELECT a.metadata,a.content FROM pool_artifacts a JOIN pools p ON p.id=a.pool
    WHERE p.owner=? AND a.pool=? AND a.task=? AND a.id=? AND length(a.content) BETWEEN 1 AND ?
    AND EXISTS (SELECT 1 FROM json_each(p.body,'$.tasks') t, json_tree(t.value) j
      WHERE json_extract(t.value,'$.key')=a.task AND j.key='id' AND j.atom=a.id
        AND j.path GLOB '*.artifacts[[]*]')`, [sessionId, poolId, key, artifactId, fileLimit]);
  if (!row || !isString(row.metadata) || !(row.content instanceof Uint8Array)) {
    throw new OpenChamberControlError('Squad artifact not found', 404);
  }
  const { id, name, mime, size } = storedArtifact.parse(JSON.parse(row.metadata));
  if (id !== artifactId || size !== row.content.length) throw new OpenChamberControlError('Damaged squad artifact', 500);
  return { id, name, mime, base64: Buffer.from(row.content).toString('base64') };
}
