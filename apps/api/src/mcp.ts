import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Artifacts } from '../../../packages/core/artifacts.ts';
import { DriveError, UUID } from '../../../packages/core/security.ts';
import type { Principal } from './auth.ts';

const name = z.string().min(1).max(200);
const mime = z.string().min(1).max(120);
const id = z.string().regex(UUID);
const sourceUrl = z.string().min(1).max(8192);
const readHints = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const writeHints = { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false };
const artifact = z.object({ artifactId: id, name, mimeType: mime, sizeBytes: z.number().int().positive().nullable(), state: z.enum(['pending','available']), createdAt: z.string(), availableAt: z.string().nullable() });
const capability = z.object({ url: z.string().url(), headers: z.record(z.string()), expiresIn: z.number().int().positive() });
const security = (scope: string) => [{ type: 'oauth2', scopes: [scope] }];

async function run(principal: Principal, scope: string, challenge: string, callback: () => Promise<unknown>) {
  try {
    if (!principal.scopes.has(scope)) return { isError: true, content: [{ type: 'text' as const, text: 'Insufficient permissions. Reconnect to authorize the required scope.' }], _meta: { 'mcp/www_authenticate': [`${challenge}, error="insufficient_scope"`] } };
    const data = await callback();
    return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: JSON.parse(JSON.stringify({ result: data })) as Record<string, unknown> };
  } catch (error) {
    // Do not expose SDK, database or network errors (which may contain capability URLs).
    return { isError: true, content: [{ type: 'text' as const, text: error instanceof DriveError ? error.message : 'Operation failed. Retry or contact the operator.' }] };
  }
}

export function createMcp(artifacts: Artifacts, principal: Principal, challenge: string) {
  const server = new McpServer({ name: 'memvault-drive', version: '0.1.0' });
  server.registerTool('prepare_upload', {
    title: 'Prepare direct artifact upload', description: 'Reserve an artifact and obtain a temporary write-once PUT URL. Use only if your client can upload the actual bytes; then call save_artifact with artifactId.',
    inputSchema: { name, mimeType: mime, sizeBytes: z.number().int().positive() }, annotations: writeHints,
    outputSchema: { result: artifact.extend({ expectedSizeBytes: z.number().int().positive(), upload: capability }) },
    _meta: { securitySchemes: security('drive:write') },
  }, input => run(principal, 'drive:write', challenge, () => artifacts.prepare(principal.owner, input)));
  server.registerTool('save_artifact', {
    title: 'Save an artifact', description: 'Save a user-authorized host file or HTTPS source URL, or finalize a completed direct upload. Pass exactly one of artifactId, file or sourceUrl. Do not invent file URLs; never pass a local path.',
    inputSchema: {
      artifactId: id.optional(),
      file: z.object({ download_url: sourceUrl, file_id: z.string().min(1).max(512), mime_type: mime.optional(), file_name: name.optional() }).strict().optional(),
      sourceUrl: sourceUrl.optional(), name: name.optional(), mimeType: mime.optional(),
    }, annotations: writeHints, outputSchema: { result: artifact }, _meta: { 'openai/fileParams': ['file'], securitySchemes: security('drive:write') },
  }, input => run(principal, 'drive:write', challenge, async () => {
    if ([input.artifactId, input.file, input.sourceUrl].filter(Boolean).length !== 1) throw new DriveError('invalid', 'Pass exactly one of artifactId, file or sourceUrl.');
    if (input.artifactId) return artifacts.finalize(principal.owner, input.artifactId);
    if (input.file) return artifacts.ingest(principal.owner, { name: input.name ?? input.file.file_name ?? 'artifact', mimeType: input.mimeType ?? input.file.mime_type ?? 'application/octet-stream', sourceUrl: input.file.download_url });
    if (!input.name || !input.mimeType) throw new DriveError('invalid', 'Source URL requires name and mimeType.');
    return artifacts.ingest(principal.owner, { name: input.name, mimeType: input.mimeType, sourceUrl: input.sourceUrl! });
  }));
  server.registerTool('search_artifacts', {
    title: 'Search saved artifacts', description: 'Search your available artifacts by filename, or list recent artifacts with an empty query.',
    inputSchema: { query: z.string().max(200).optional(), limit: z.number().int().min(1).max(50).optional() }, annotations: readHints,
    outputSchema: { result: z.array(artifact) }, _meta: { securitySchemes: security('drive:read') },
  }, input => run(principal, 'drive:read', challenge, () => artifacts.search(principal.owner, input.query, input.limit)));
  server.registerTool('get_artifact', {
    title: 'Retrieve artifact', description: 'Return your saved artifact metadata and a short-lived download link. Use the link immediately; it is a private bearer capability.',
    inputSchema: { artifactId: id }, annotations: readHints,
    outputSchema: { result: artifact.extend({ download: capability }) }, _meta: { securitySchemes: security('drive:read') },
  }, input => run(principal, 'drive:read', challenge, () => artifacts.get(principal.owner, input.artifactId)));
  return server;
}
