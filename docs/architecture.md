# MemVault Drive — Phase 1 architecture

## Decision and risk register (2026-12-30)

Drive is a separate commercial artifact portability product. Memory remains separate; no shared database, deployment or authorization dependency. We are testing portability, not competing with general-purpose cloud storage on price or features.

| Assumption | Official documentation / current evidence | Phase 1 decision |
| --- | --- | --- |
| ChatGPT can call remote write tools | [Custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server) and [MCP server](https://developers.openai.com/plugins/concepts/mcp-server) | Streamable HTTP; tool discovery and explicit user-authorized save. Actual account/plugin permissions must be tested. |
| ChatGPT can pass a generated file | [Plugin reference, file inputs](https://developers.openai.com/plugins/reference) documents `_meta["openai/fileParams"]`, `download_url`, `file_id`, optional `mime_type` and `file_name` | Prefer host-authorized file references, not assuming Python/LLM sandbox network access. Whether this works for each generated artifact type, URL host, headers and size is unverified. |
| Claude can retrieve bytes | [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) documents remote connections from Anthropic infrastructure, but custom connectors do not support native file transfers | Return metadata plus private presigned GET link. Verify link download; do not claim automatic file attachment or model-side reading. |
| Presigned R2 PUT supports secure bounded upload | [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/) and [conditional writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/) | Sign Content-Length, Content-Type, If-None-Match and exact key; assert they are signed. Use private immutable keys. Real R2 negative tests are mandatory. |
| Worker can stream without buffering | [R2 Workers API](https://developers.cloudflare.com/workers/runtime-apis/bindings/r2/) and [FixedLengthStream](https://developers.cloudflare.com/workers/runtime-apis/streams/transformstream/) | Require known, bounded Content-Length; reject redirects and encoded bodies; exact-length streaming to conditional R2 put. Chunked and large multipart transfers deferred. |
| A bearer token alone works across vendor GUIs | [MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), [TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/server), [ChatGPT authentication](https://developers.openai.com/plugins/build/auth) | Public endpoint uses external OAuth authorization server with JWKS-backed JWT access tokens, issuer/audience/scopes; local-only dev tokens for automated MCP client testing. Real UI OAuth discovery and registration require a configured provider and deployment. |

## Control and data planes

```mermaid
flowchart LR
  C[AI MCP client] -->|OAuth + metadata| A[NestJS API /mcp]
  A --> P[(PostgreSQL)]
  A -->|Sign PUT / GET; HEAD| R[(Private R2 bucket)]
  C -->|Signed PUT / GET| R
  A -->|Internal authorized transfer request| W[Cloudflare Worker]
  W -->|HTTPS GET, exact trusted host| S[Authorized source URL]
  W -->|Bounded stream, create only| R
```

1. `prepare_upload` reserves quota and creates a pending artifact (UUID); returns a short-lived PUT URL and required headers. Binary goes directly to R2. `save_artifact` with artifact ID verifies HEAD (size, MIME metadata, ETag) before publishing.
2. `save_artifact` with a host file object or explicit source URL reserves the maximum allowed bytes, delegates to an authenticated Worker, then independently verifies the R2 HEAD. No binary enters the NestJS process. The source URL is never persisted or returned.
3. `search_artifacts` lists only available artifacts for the token subject, with bounded title search. `get_artifact` returns metadata and a short-lived GET capability. Browser viewing is not required; download is forced as an attachment.

## Threat model and limits

- Every external operation uses the verified token subject; caller-supplied ownership is forbidden. Read/write scopes are checked individually. Never share public URLs, keys or tokens in logs. Signed URLs are temporary bearer capabilities.
- The identity provider must issue a stable subject across both clients; pairwise subjects per OAuth client would split an account and must not be silently linked by email.
- Exact HTTPS source host allowlist (configured separately at both API and Worker). No IP literals, credentials, arbitrary ports, fragments, redirects, wildcards or arbitrary hostnames. Only add provider-controlled hosts that cannot be redirected/resolved into private networks or serve attacker-controlled outbound proxies; this trust boundary is intentional. Do not allow a wildcard CDN or an arbitrary user-owned domain. Possession of a source capability plus a write-authorized user request is the POC authorization model; no claim of independent provider ownership attestation.
- The Worker requires a high-entropy internal credential, validates key and size, and never forwards caller credentials to the source. It accepts only exact-length, 200 OK, unencoded content. Timeouts fail closed. The API independently checks R2 HEAD; MIME metadata is not a malware/content inspection guarantee.
- Default 25 MiB per artifact, 250 MiB reserved/available per user, 100 records per user. PostgreSQL locks quota reservation per owner. Pending rows count until operator cleanup (including failures), preventing repeated abandoned uploads from bypassing quota. No automatic deletion in this phase. Objects are write-once via conditional upload; never delete a pending key while its PUT capability can still be used. Failed/expired reservations remain invisible and can be removed through a documented operator procedure.
- Default PUT lifetime 300 seconds, GET 120 seconds; pending records can be finalized after URL expiration if immutable object was received. No partial data is published. Source-only reservations cannot be used to obtain direct PUT URLs; transfer reservations can be finalized if a successful write completed despite a timeout. No public bucket, no arbitrary source fetching, no cross-account artifact enumeration.
- Production gaps: malware scanning, deletion/retention UX, retry/idempotency keys, audit logs, abuse/rate limiting, asynchronous jobs, multipart/chunked sources, hardened provider-specific source attestation. Do not expose an unrestricted public beta until these are addressed.

## Acceptance gates

| Gate | Measurable evidence |
| --- | --- |
| A. Local security | Automated tests reject cross-owner reads/finalization, invalid sizes, untrusted hosts, redirects, missing/incorrect content length and unauthorized transfer. Verify no pending artifact is discoverable; exact metadata match required for availability. |
| B. Build/integration | `pnpm install`, `pnpm build`, tests, PostgreSQL migration. Integration test calls actual PostgreSQL and R2, checks signed headers, verifies wrong-size/overwrite PUT rejected, bytes round-trip and user isolation. |
| C. Worker live | Deploy Worker with private R2 binding and exact trusted source domain. Source test saves known bytes, verifies SHA-256 externally; invalid source host/redirect fails. No binary reaches API. |
| D. Product proof | Connect actual ChatGPT plugin with OAuth. Generate one small file, request save with file reference, note safe host/config and artifact UUID. Connect Claude (or standards-compatible remote MCP client) as same identity, search, retrieve and download. SHA-256 of original/download equal; different identity cannot find/get it. Repeat for a PDF and image to assess file eligibility. |
| E. Commercial signal | Observe at least 10 artifact-heavy creator/professional workflows; measure how frequently prompted capture succeeds without download/re-upload, time saved, willingness to pay. Automatic background coverage is a hypothesis, not an MVP claim. |

## Implementation sequence

1. Shared validation and security policy; PostgreSQL schema/repository with atomic quota reservation; private R2 adapter.
2. Artifact service with explicit pending/available state and ownership checks; four stateless MCP tools and OAuth boundary.
3. Worker transfer endpoint and file-input metadata; direct and source transfer tests.
4. Deploy with isolated credentials, validate each acceptance gate, record platform limitations before expanding scope.
