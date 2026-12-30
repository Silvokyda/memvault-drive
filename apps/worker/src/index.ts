import { handleIngest, type TransferEnv } from './ingest.ts';

interface Env extends TransferEnv { ARTIFACTS: R2Bucket }

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleIngest(request, env, {
      fetch: (input, init) => fetch(input, init),
      fixedLength: length => new FixedLengthStream(length),
      storage: {
        async put(key, stream, mime) {
          const result = await env.ARTIFACTS.put(key, stream, { onlyIf: new Headers({ 'If-None-Match': '*' }), httpMetadata: { contentType: mime, contentDisposition: 'attachment', cacheControl: 'private, no-store' } });
          return result !== null;
        },
      },
    });
  },
};
