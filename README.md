# MemVault Drive

Private AI artifact portability, independent of MemVault Memory. Phase 1 tests whether a file generated in one AI platform can be preserved and retrieved from another without manual download/re-upload at ingestion.

**Status:** initial implementation and local security tests. Live R2, PostgreSQL, OAuth and ChatGPT/Claude acceptance gates require configuration and execution; they are not represented as completed. There is no frontend, billing or shared Memory infrastructure.

## Repository

```text
apps/api/              NestJS control plane, PostgreSQL and remote MCP
apps/worker/           Cloudflare Worker, bounded URL-to-R2 data plane
packages/core/        shared validation and artifact state transitions
tests/                dependency-free unit/security tests
docs/architecture.md  architecture, verified platform assumptions and acceptance gates
```

## Local setup

Use Node 22.13+, pnpm 10 and PostgreSQL. Run from the repository root:

```powershell
corepack enable
corepack prepare pnpm@10.12.1 --activate
pnpm install
Copy-Item apps/api/.env.example apps/api/.env
Copy-Item apps/worker/.dev.vars.example apps/worker/.dev.vars
```

Create a dedicated `memvault_drive` PostgreSQL database and restricted application role. Supply `DATABASE_URL` in the API env file. Create a **private** R2 development bucket and R2 API credentials scoped to it; populate the `R2_*` settings. Never use production credentials for development or commit environment files.

For local-only MCP auth, generate two high-entropy tokens with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Set `DEV_TOKENS_JSON` to a JSON object mapping the real generated strings to distinct user identifiers, e.g. `{"<token-a>":"alice","<token-b>":"bob"}` (placeholders are not valid tokens). Dev mode only binds to localhost; **never expose it through a public tunnel/reverse proxy**.

```powershell
pnpm db:migrate
pnpm build
pnpm test
pnpm dev:api
```

API listens on `http://127.0.0.1:3000`; MCP endpoint is `/mcp` via Streamable HTTP. `/health` reports process liveness, not downstream health. In a clean environment where package installation is blocked, `npm test` runs the dependency-free tests directly using installed Node 22; it does not validate the TypeScript builds or deployed runtime.

## Worker configuration

Source ingestion is deliberately disabled until an exact trusted source hostname is configured in **both** the API `SOURCE_ALLOWED_HOSTS` and the Worker `wrangler.toml`. Trust only provider-controlled hosts; do not allow arbitrary CDN, file sharing proxies or user-controlled domains. Redirects, unknown lengths and content encodings other than identity are rejected. The Worker and signed R2 API must target the same private bucket.

Set `TRANSFER_SECRET` in the API `.env` to a randomly generated secret (at least 32 characters). In the Worker use `pnpm --filter @memvault/worker exec wrangler secret put TRANSFER_SECRET` and enter the same secret. Set the bucket and host allowlist in `apps/worker/wrangler.toml`. Deploy with `pnpm --filter @memvault/worker deploy`. Put the resulting HTTPS origin in `TRANSFER_WORKER_URL`. The app never sends a raw source URL to storage logs; disable request body/query capture, header capture and sensitive URL logging in every proxy/observability product you configure.

## MCP contract

All tools require a verified identity. Writes require `drive:write`; reads require `drive:read`. The JSON result is available as `structuredContent.result` and text for clients that do not support structured results.

| Tool | Arguments | Behavior |
| --- | --- | --- |
| `prepare_upload` | `name`, `mimeType`, `sizeBytes` | Reserve quota, return `artifactId`, `upload.url`, `upload.headers`, `upload.expiresIn`; make an exact-length PUT with all required headers. |
| `save_artifact` | `artifactId` **or** `file` **or** `sourceUrl` with `name`, `mimeType` | Finalize a direct PUT or ingest an authorized remote file. `file` has required `download_url`, `file_id`, optional `mime_type`, `file_name`. |
| `search_artifacts` | Optional `query`, `limit` | Available files for current user, most recent first. |
| `get_artifact` | `artifactId` | Verified metadata and `download.url` (private, short-lived download capability). |

The signed upload capability is write-once. A failed transfer may leave a pending reservation; use the returned ID to retry finalization, not a second write. A successful save is the only signal that a file is available. Never include signed capability URLs in screenshots or logs.

## Live acceptance test

Use a disposable PostgreSQL DB and private development R2 bucket. The integration script starts a loopback NestJS app, connects three real remote MCP SDK clients (two with the same identity, one different), tests discovery, authentication, signed PUT constraints, write-once behavior, pending state, owner isolation, and byte-for-byte retrieval.

```powershell
pnpm db:migrate
$env:RUN_LIVE_INTEGRATION='1'
pnpm test:integration
```

To additionally exercise a deployed Worker, set `LIVE_SOURCE_URL` to an authorized test file URL on the trusted source host, and `LIVE_SOURCE_SHA256` to its known lowercase SHA-256 (use `Get-FileHash -Algorithm SHA256`). Do not paste a secret URL into shared logs or shell history. Invalid/missing expected hashes fail the test. The source URL must return 200 OK, a known `Content-Length`, not redirect, and remain valid long enough to fetch. Test objects and DB rows are intentionally left in the development bucket; delete only after all signed PUT capabilities have expired.

## Real ChatGPT to Claude test

1. Configure an external OAuth authorization server supporting authorization code + PKCE, resource/audience `https://<your-api-host>/mcp`, JWT access tokens signed RS256/ES256, stable `sub`, and `scope` including `drive:read drive:write`. Configure the provider's discovery metadata and client registration / redirects as required by each client. This API acts as the resource server, not the authorization server.
2. Set `AUTH_MODE=oauth`, `OAUTH_ISSUER`, `OAUTH_JWKS_URL`, `MCP_RESOURCE_URL`, `BIND_HOST` as needed behind HTTPS. Publish the API at the canonical URL. The protected-resource metadata endpoint is `/.well-known/oauth-protected-resource/mcp`. Verify TLS, proxy limits, OAuth discovery and user consent before connecting accounts. No endpoint is deployed by this repository alone.
3. Add a custom MCP plugin in ChatGPT; scan the four tools. Generate a small text/PDF/image artifact and explicitly request that ChatGPT save the actual file to MemVault Drive using `save_artifact`. Test whether the host supplies the documented file object. Do not treat a local `sandbox:` path, invented URL, inline text, or a link to a chat as a saved artifact. If the source host is unknown, ingestion must fail closed; inspect **only the hostname** of a genuine user-authorized file reference via a safe operator test, then configure the exact trusted provider host. Never print the download URL or access token. Try a newly generated file and a user-selected Library file separately; behavior may differ.
4. In Claude (or a compatible remote MCP client), configure the same server and sign in as the same user. Call `search_artifacts`, then `get_artifact` on the saved ID. Open the temporary download link and compare the file hash with the original. Claude's custom connector does not natively transfer files; user-accessible retrieval via a signed link is the first gate, not automatic attachment ingestion.
5. Sign in as a second identity and prove that both search and direct lookup fail. Repeat with a second artifact type. Record account/plan, tool visibility, supported artifact types, authorized host, file size, save success, retrieval success and whether manual intervention was required. Do not publish capability URLs.

## Operator notes

- Treat R2 bucket permissions, Worker internal secret and OAuth configuration as separate security boundaries. R2 API credentials must never reach the client. The Worker only needs its bucket binding, not R2 credentials.
- If pending reservations need cleanup, stop API and Worker traffic, wait beyond the longest issued PUT lifetime and any in-flight transfers, inspect the pending rows and delete the corresponding private keys first, then delete the rows. Never delete an available artifact or a key with an unexpired PUT URL. Keep cleanup manual until lifecycle semantics are tested; do not silently reclaim quota while orphaned objects may exist.
- This POC does not include malware scanning, automatic background capture, deletion, durable retries, billing, multi-part uploads, or provider-specific ownership attestation. Do not offer unrestricted public sign-ups yet.

See [architecture and acceptance criteria](docs/architecture.md) for the evidence and decision register.
