# Detecting Unauthorized Use of a 9Router Instance or API

This guide explains how to determine whether another person or machine is using your 9Router deployment, and how to determine whether an upstream provider is seeing traffic routed through 9Router.

These are different questions:

1. **Incoming-use question:** Is somebody calling my 9Router `/v1/*` endpoint with one of my API keys?
2. **Upstream-detection question:** Does an API provider know that the request reached it through 9Router?

The first question can be answered reliably when API-key usage and network access logs are retained. The second question usually cannot be proven from a single header. It requires provider-side evidence, request-shape comparison, source IP, and possibly transport fingerprints.

## Executive Summary

Use this order during an investigation:

1. Restrict public access to the instance or disable suspected keys.
2. Inspect **Dashboard -> Usage** and group traffic by API key, time, endpoint, model, and volume.
3. Query the SQLite database directly when the dashboard is not detailed enough.
4. Check reverse-proxy or firewall access logs for source IP addresses. The current 9Router usage tables do not store client IP or User-Agent.
5. Compare activity with the key owner, expected schedule, expected model list, and expected token volume.
6. Rotate or disable the affected key, then review provider usage and credentials.
7. Preserve logs before changing configuration.

A User-Agent such as `claude-cli`, `codex-cli`, `gemini-cli`, or `9Router` is a **hint**, not proof. Headers are client-controlled on incoming requests and may be copied by another client.

## What the Current Project Records

### Durable records

The current SQLite database contains:

- `usageHistory`: timestamp, provider, model, selected provider connection, API key value, endpoint, token counts, estimated cost, and status.
- `requestDetails`: optional request/translation/response details, provider, model, connection, timestamp, and status.
- `apiKeys`: configured key name, active state, creation time, expiry, model restrictions, and usage limits.

The database is at:

```text
${DATA_DIR}/db/data.sqlite
```

`DATA_DIR` is resolved as follows:

- Explicit `DATA_DIR`, when it is writable.
- Windows default: `%APPDATA%\\9router\\db\\data.sqlite`.
- Linux/macOS default: `~/.9router/db/data.sqlite`.
- Docker default from the image: `/app/data/db/data.sqlite`.

The older architecture document mentions `db.json`; that is stale for the current persistence layer. Use the SQLite path above.

### Not stored in the current usage tables

The current `usageHistory` and `requestDetails` schemas do **not** have columns for:

- Client IP address.
- Client User-Agent.
- Client hostname.
- A durable incoming request ID.
- A cryptographic proof that the client is a 9Router installation.

Therefore, the dashboard can tell you **which configured key was used and what it did**, but it cannot identify the network source of an old request unless a reverse proxy, load balancer, firewall, or web-server log captured that information.

## Interpret "Somebody Uses This Project"

### Case A: Somebody uses your running 9Router endpoint

The person is calling your server, for example:

```text
https://router.example.com/v1/chat/completions
```

Strong evidence:

- A configured API key has requests at times the owner did not make.
- The key uses models, endpoints, or token volume outside its expected behavior.
- Reverse-proxy logs show an unexpected source IP.
- The same source IP repeatedly calls `/v1/models`, chat, embeddings, image, audio, search, or other `/v1/*` routes.
- Requests continue after the legitimate client is stopped.

This is the most useful investigation path because the router controls the API-key boundary and can attribute usage to a key.

### Case B: Somebody runs a copy of the 9Router project against your upstream API

The person is running their own copy and using an upstream credential issued to you, or the upstream provider is observing your own 9Router traffic.

Your local 9Router instance cannot see another copy running elsewhere. You need provider-side evidence:

- Provider dashboard request logs.
- Provider API-key usage and audit records.
- Provider source IP or region information.
- Provider request headers and client metadata.
- Request format and timing patterns.
- Your credential's last-use time compared with your local usage history.

A provider may recognize explicit 9Router attribution for some integrations. Current source examples include `User-Agent: 9Router` for one executor, `product=9router` attribution tags for a Nous integration, and `X-Msh-Platform: 9router` for a Kimi-related integration. These are provider-specific and are not present on every upstream request.

Do not treat a generic `User-Agent`, model name, translated JSON shape, or TLS fingerprint as conclusive proof by itself.

## First Response: Contain Before Investigating

If unauthorized use is plausible, take these steps before doing broad testing:

1. **Disable the suspected API key** in Dashboard -> Endpoint -> API Keys.
2. If several keys may be compromised, disable all remote-use keys.
3. Keep the database and access logs. Copy them to a protected location before cleanup.
4. Check upstream providers for unexpected usage and revoke exposed provider credentials if needed.
5. Change the dashboard password if the attacker may have reached management routes.
6. Rotate `JWT_SECRET` and `API_KEY_SECRET` during a planned restart if those secrets may have been exposed.
7. Check whether a tunnel, Tailscale exposure, port-forward, Docker port mapping, or reverse proxy is still public.

Disabling a key is less destructive than deleting it. Deleting a key removes its name and configuration even though historical usage rows may remain. Disable first; delete only after evidence is preserved.

## Dashboard Investigation

Open:

```text
Dashboard -> Usage
```

Use the following views:

- **Overview:** totals, recent requests, providers, models, endpoints, token volume, and estimated cost.
- **Logs:** recent request history loaded from the usage database.
- **Details:** request details when observability is enabled.

Filter or compare:

- Time window: Today, 24h, 7D, 30D, 60D, or All.
- API key.
- Provider.
- Model.
- Endpoint.
- Status.
- Exact request timestamp.

Look for:

- A key's `lastUsed` time when its owner was offline.
- A sudden increase in requests or tokens.
- New endpoints that the client never uses.
- A model outside a key's intended allow-list.
- Repeated requests from a tool or workflow that is not yours.
- Requests clustered immediately after a key was copied or sent to another person.

The API key name is more useful than the masked key value. Give every user, machine, or automation a separate named key.

## Querying the Usage API

The management routes require an authenticated dashboard cookie or the local CLI authentication mechanism. Do not send an API key in a URL when a dashboard cookie is available.

### Create a dashboard cookie

Use a protected shell. Do not paste a real password into shell history or a shared terminal transcript.

```bash
base=http://127.0.0.1:20128
curl -sS -c cookies.txt \
  -H 'Content-Type: application/json' \
  -d '{"password":"<DASHBOARD_PASSWORD>"}' \
  "$base/api/auth/login"
```

Verify that the login response is successful before continuing.

### List usage by key

```bash
curl -sS -b cookies.txt \
  "$base/api/usage/keys?period=7d"
```

This returns one row per configured key with:

- `keyId`
- `keyName`
- request count
- prompt and completion tokens
- estimated cost
- latest recorded request time

Useful periods are `today`, `24h`, `7d`, `30d`, `60d`, and `all`.

### Inspect one key

Use the internal `keyId`, not the secret key value:

```bash
key_id=<KEY_ID_FROM_PREVIOUS_RESPONSE>

curl -sS -b cookies.txt \
  "$base/api/usage/keys?period=30d&keyId=$key_id"

curl -sS -b cookies.txt \
  "$base/api/usage/stats?period=30d&keyId=$key_id"
```

The stats response includes breakdowns by provider, model, account, endpoint, recent request, and token volume.

### Read request details

```bash
curl -sS -b cookies.txt \
  "$base/api/usage/request-details?page=1&pageSize=100&startDate=2026-12-01T00:00:00Z&endDate=2026-12-31T23:59:59Z"
```

Request details are optional and controlled by observability settings. They can include prompts, translated requests, provider responses, and client responses. Treat this endpoint as sensitive conversation data.

The route redacts payload fields unless the request contains a verified dashboard JWT cookie. This is an access-control feature, not encryption at rest.

## Direct SQLite Investigation

Use a read-only copy when possible. The examples below use the `sqlite3` command-line client. If it is not installed, use the dashboard API or a SQLite viewer that opens the database without modifying it.

### Locate the database

Linux/macOS:

```bash
DB="${DATA_DIR:-$HOME/.9router}/db/data.sqlite"
```

Windows PowerShell:

```powershell
$db = if ($env:DATA_DIR) {
  Join-Path $env:DATA_DIR 'db/data.sqlite'
} else {
  Join-Path $env:APPDATA '9router/db/data.sqlite'
}
```

Docker:

```bash
docker exec 9router ls -l /app/data/db/data.sqlite
```

Stop or quiesce the instance before copying the database for an offline investigation. SQLite WAL mode may also have `data.sqlite-wal` and `data.sqlite-shm` files; copy them with the database if the process is still running.

### Confirm the schema

```sql
.tables
.schema usageHistory
.schema requestDetails
.schema apiKeys
```

Current `usageHistory` columns include:

```text
timestamp, provider, model, connectionId, apiKey, endpoint,
promptTokens, completionTokens, cost, status, tokens, meta
```

### Usage grouped by key

This query masks the secret key while preserving enough prefix and suffix to compare records.

```sql
SELECT
  COALESCE(k.name, '(deleted or unknown key)') AS key_name,
  CASE
    WHEN h.apiKey IS NULL OR h.apiKey = '' THEN '(no key)'
    WHEN length(h.apiKey) <= 12 THEN substr(h.apiKey, 1, 1) || '***'
    ELSE substr(h.apiKey, 1, 8) || '***' || substr(h.apiKey, -4)
  END AS key_fingerprint,
  COUNT(*) AS requests,
  MIN(h.timestamp) AS first_seen,
  MAX(h.timestamp) AS last_seen,
  SUM(h.promptTokens) AS prompt_tokens,
  SUM(h.completionTokens) AS completion_tokens,
  ROUND(SUM(h.cost), 6) AS estimated_cost
FROM usageHistory h
LEFT JOIN apiKeys k ON k.key = h.apiKey
GROUP BY key_name, key_fingerprint
ORDER BY last_seen DESC;
```

Rows with `(no key)` are possible for local requests when API-key enforcement is disabled or when the request was accepted through a local path. Rows with `(deleted or unknown key)` mean the usage row references a key no longer present in `apiKeys`, or the key record is inconsistent.

### Full activity for one key

Use the exact secret only inside the local database query. Do not paste the result into chat, tickets, or shared logs.

```sql
SELECT
  timestamp,
  provider,
  model,
  endpoint,
  status,
  promptTokens,
  completionTokens,
  ROUND(cost, 6) AS estimated_cost
FROM usageHistory
WHERE apiKey = '<SECRET_KEY>'
ORDER BY timestamp DESC;
```

Prefer matching by the masked prefix/suffix or by an internal key ID through the usage API. The database stores the API-key value in `usageHistory`; protect the database accordingly.

### Activity by endpoint and model

```sql
SELECT
  endpoint,
  provider,
  model,
  status,
  COUNT(*) AS requests,
  MAX(timestamp) AS last_seen,
  SUM(promptTokens + completionTokens) AS total_tokens
FROM usageHistory
GROUP BY endpoint, provider, model, status
ORDER BY last_seen DESC;
```

### Activity in a suspected time window

```sql
SELECT
  timestamp,
  provider,
  model,
  endpoint,
  status,
  promptTokens,
  completionTokens,
  ROUND(cost, 6) AS estimated_cost
FROM usageHistory
WHERE timestamp >= '2026-12-24T00:00:00.000Z'
  AND timestamp <  '2026-12-25T00:00:00.000Z'
ORDER BY timestamp ASC;
```

Adjust timestamps to the stored ISO-8601 values. Confirm the server timezone before comparing dashboard calendar periods with UTC queries.

### Find requests after a key should have been disabled

```sql
SELECT
  h.timestamp,
  k.name,
  h.endpoint,
  h.provider,
  h.model,
  h.status
FROM usageHistory h
LEFT JOIN apiKeys k ON k.key = h.apiKey
WHERE k.id = '<KEY_ID>'
  AND h.timestamp > '<DISABLE_TIME_ISO>'
ORDER BY h.timestamp ASC;
```

A request after the disable time may indicate a timestamp or timezone mistake, an instance that was not restarted or connected to the same database, a different key, or a separate router copy. Check the actual response status and access logs before concluding that the disabled key was accepted.

## Network Logs: The Missing Attribution Layer

Because the current SQLite usage tables do not store client IP or User-Agent, retain access logs at the first network boundary that receives external traffic.

Capture at least:

- UTC timestamp.
- Source IP as seen by the trusted proxy or firewall.
- HTTP method.
- Request path and query string, with secrets removed.
- Response status.
- Response bytes and request duration.
- User-Agent.
- Origin and Referer when present.
- A generated request ID.
- TLS SNI and client certificate identity when mTLS is used.

Never log:

- `Authorization` values.
- `x-api-key` values.
- `x-goog-api-key` values.
- Dashboard cookies.
- Provider access tokens.
- Full request bodies in a general access log.

### Nginx example

Put this on the reverse proxy in front of 9Router. Do not use this as a substitute for TLS, key restrictions, or firewall rules.

```nginx
log_format ninerouter_access
  '$time_iso8601 request_id=$request_id '
  'remote=$remote_addr method=$request_method uri="$request_uri" '
  'status=$status bytes=$body_bytes_sent request_time=$request_time '
  'ua="$http_user_agent" origin="$http_origin" referer="$http_referer"';

access_log /var/log/nginx/9router-access.log ninerouter_access;

location / {
    proxy_pass http://127.0.0.1:20128;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Request-ID $request_id;
}
```

The request ID is useful in proxy logs. The current application does not persist that ID in `usageHistory`, so correlate by timestamp, path, model, and duration unless you add request-ID persistence.

### Important trusted-proxy behavior

When started through `custom-server.js`, 9Router derives the peer address from the TCP socket. It only trusts forwarded IP headers when the TCP peer is loopback. It stamps internal headers and removes client-supplied copies before the app sees them.

This protection is bypassed if the deployment is configured with a proxy that is reachable directly by untrusted clients, or if the proxy accepts spoofed forwarding headers. Ensure that:

- The application port is not publicly reachable except through the intended proxy.
- The proxy overwrites, rather than appends to, the client IP headers used by your deployment.
- The proxy itself is not reachable through an alternate public port.
- `TRUST_PROXY=true` is only used when the proxy is trusted and overwrites `X-Forwarded-For`.

## Client Fingerprints and Their Reliability

### Useful incoming hints

The application detects some client tools from headers or body fields, including:

- Claude CLI / Claude Code.
- Gemini CLI.
- Codex CLI / Codex Desktop.
- GitHub Copilot-compatible clients.
- DeepSeek TUI.
- Antigravity, when the body identifies it.

These detections are used for routing and format handling. They are not a security boundary. A caller can send the same headers.

### Explicit outbound 9Router markers

Some provider integrations intentionally send 9Router attribution, for example:

- `User-Agent: 9Router` in a ChatGPT-related executor.
- Nous attribution tags containing `product=9router`, `client=9router`, and `user=9router`.
- Kimi-related headers containing `X-Msh-Platform: 9router` and a 9Router version.
- Some provider-specific model, route, or session conventions.

These markers are useful to the upstream provider, but they are not universal. Absence of a marker does not prove that 9Router was not used. Presence of a marker is strong evidence only when the provider confirms that the marker is generated by 9Router and cannot be set by the client.

### Request-shape evidence

9Router may:

- Translate between OpenAI, Claude, Gemini, Responses, and provider-specific formats.
- Change the model identifier.
- Add or remove provider-specific headers.
- Retry through another account or model.
- Use streaming even when the client requested a non-streaming response for a provider that requires it.
- Add token-saving or prompt-rewrite behavior when enabled.

These patterns can suggest a router, but another proxy can produce the same shape. Use them with provider-side logs, source IP, and credential history.

### TLS and transport fingerprints

JA3/JA4-style TLS fingerprints can cluster requests by client implementation. They are not proof of a specific project because:

- Operating-system and runtime versions change the fingerprint.
- Reverse proxies terminate and recreate TLS.
- Multiple applications can share a runtime fingerprint.
- A client can intentionally alter the transport.

Treat transport fingerprints as provider-side risk signals. Do not use them alone to accuse a user or to bypass a provider's gateway-detection policy.

## API-Key Hardening

### Require keys for remote use

The dashboard setting is the authoritative control in the current application:

```text
Dashboard -> Endpoint -> Require API key
```

The current settings default is `requireApiKey: true`. Confirm the value in the dashboard after deployment. Do not assume that an environment variable named `REQUIRE_API_KEY` changes the running setting; the current request handlers read the persisted setting.

Local access is treated separately by the dashboard guard. A local request may be allowed without an API key for local development behavior. Do not expose a local-only deployment through a public tunnel without testing the remote path.

### Use one key per user or machine

Create separate named keys such as:

```text
alice-laptop
build-server
home-agent
temporary-contractor-2026-12
```

Benefits:

- Usage attribution is immediate.
- A single user can be revoked without interrupting everyone.
- Limits and model allow-lists can be different per consumer.
- An unexpected key name identifies the likely owner or workflow.

### Restrict models

Use per-key allow-lists for keys that do not need every provider or model. A restricted key is checked against resolved model identities, so aliases that resolve to the same provider/model are handled consistently.

### Set expiry and limits

Use an expiry for temporary access. Set USD or token limits for remote or shared keys. A key over its limit receives HTTP 429 and is marked non-retryable for compatible clients. An expired or disabled key receives HTTP 401.

### Protect key storage

API keys are written to local configuration and to the SQLite usage history. Protect:

- `${DATA_DIR}`.
- `%APPDATA%\\9router` on Windows when `DATA_DIR` is unset.
- Docker volumes containing `/app/data`.
- Backups of `data.sqlite`.
- CLI configuration files created by `9router connect`.
- Shell history and CI logs.

The CLI writes credential files with owner-only mode on POSIX systems. Windows ACLs still need review.

## Observability Settings

### Database request details

Enable observability from the dashboard when you need request/response detail:

```text
Dashboard -> Settings or Endpoint -> Observability
```

The current settings include:

- `enableObservability`.
- `observabilityMaxRecords`, default 1000.
- `observabilityBatchSize`, default 20.
- `observabilityFlushIntervalMs`, default 5000.
- `observabilityMaxJsonSize`, default 5 KB per stored JSON field.

Request details are buffered and written in batches. A very recent request may not appear immediately. The database keeps only the configured maximum number of detail records.

Stored details can include user prompts, tool calls, translated provider requests, provider responses, and client responses. Enable only for the shortest useful period and restrict database access.

### File request logs

`ENABLE_REQUEST_LOGS=true` enables per-request folders under:

```text
<current-working-directory>/logs/
```

Folders use a pattern similar to:

```text
<source-format>_<target-format>_<model>_<timestamp>/
```

These logs can contain request and response bodies. The current `maskSensitiveHeaders()` implementation returns headers unchanged; do not assume authorization headers are masked in file logs. Inspect and protect the directory, then disable the feature after the investigation.

### Live console headers

The dashboard console-log settings can display received or outgoing headers live. This is useful for identifying client tools, but it can expose credentials in the dashboard or process logs. Never enable it on a public dashboard. Disable it immediately after collecting the minimum evidence.

## Incident Classification

### Likely stolen or shared 9Router key

Indicators:

- One named key has unexplained requests.
- Requests come from an unexpected proxy-log IP.
- Model and endpoint usage do not match the key owner's tool.
- Activity stops after that key is disabled.

Response:

1. Disable the key.
2. Export the key's usage rows and proxy-log rows.
3. Identify the source IP and owner.
4. Rotate the key.
5. Add expiry, limits, and an allow-list.
6. Review whether the key was stored in a public repository, CI log, screenshot, shell history, or shared tool configuration.

### Likely dashboard compromise

Indicators:

- Unknown API keys appear.
- Provider connections, combos, settings, or tunnel settings changed.
- Login failures or successful management activity come from unexpected sources.
- Provider credentials were changed without an expected operator.

Response:

1. Disconnect public access.
2. Change the dashboard password.
3. Rotate `JWT_SECRET`, `API_KEY_SECRET`, and any exposed provider credentials.
4. Disable tunnels and public port mappings.
5. Review database modification time and backups.
6. Reinstall from a known-good source if the host itself is not trusted.

### Likely upstream credential compromise outside this instance

Indicators:

- Provider usage continues after every local 9Router key is disabled.
- Provider logs show source IPs that never reach your router.
- Provider credentials are used at times with no matching local `usageHistory` row.
- A copied provider token exists in another application or host.

Response:

1. Revoke the provider credential at the provider.
2. Search hosts, CI/CD variables, shell history, backups, and tool configuration for the credential.
3. Compare provider audit records with local router and proxy records.
4. Reissue the credential with the minimum scope.
5. Do not rely on 9Router key rotation alone; that only protects the router boundary.

## Limitations and False Positives

- Local development calls can be accepted without an API key depending on the local-request path and settings.
- A reverse proxy may aggregate many users behind one source IP.
- Mobile, corporate, VPN, and cloud egress can change source IPs.
- Streaming requests may produce one usage record after the stream completes.
- Usage writes and request-detail writes are asynchronous and buffered.
- Retries and combo/account fallback can create provider activity that looks like multiple client requests unless you compare the endpoint request and provider account fields.
- A deleted key can leave historical usage rows without a current key name.
- Dashboard calendar periods use the server's local date behavior; direct SQL timestamps are ISO timestamps.
- Request details are capped and can be evicted by newer records.
- A User-Agent, Origin, Referer, model name, translated body, or TLS fingerprint can be forged or shared.
- The current application does not persist client IP or User-Agent with each usage record.

## Recommended Production Baseline

Use this minimum setup for an internet-exposed deployment:

- Bind the application behind a real reverse proxy or private network boundary.
- Keep the direct application port closed to the internet.
- Require API keys for remote `/v1/*` access.
- Use one named key per person, machine, or automation.
- Set expiry and token/USD limits on shared or temporary keys.
- Restrict models per key.
- Keep dashboard login enabled.
- Keep management APIs off public paths unless protected by the intended dashboard authentication.
- Use HTTPS and `AUTH_COOKIE_SECURE=true` when TLS terminates at the application boundary or forwarded HTTPS is correctly configured.
- Retain proxy access logs with IP, path, status, time, duration, and User-Agent, but never raw credentials.
- Protect `${DATA_DIR}` and its backups.
- Enable database observability only during a controlled investigation.
- Disable full request logs and live header display after the investigation.
- Monitor upstream provider usage independently of 9Router.
- Test key revocation from an external network before sharing the endpoint.

## External Revocation Test

Run this from a machine that is not the router host and is not behind a trusted local proxy:

```bash
curl -i "$PUBLIC_BASE_URL/v1/models"
```

Expected result for a remote request without a valid key:

```text
HTTP/1.1 401 Unauthorized
```

Then test a valid key without exposing it in the URL:

```bash
curl -i \
  -H "Authorization: Bearer <API_KEY>" \
  "$PUBLIC_BASE_URL/v1/models"
```

Disable the key and repeat the second request. It should fail with HTTP 401. Test the actual public hostname, not only `127.0.0.1`.

Also test that management access is not public:

```bash
curl -i "$PUBLIC_BASE_URL/api/keys"
curl -i "$PUBLIC_BASE_URL/api/settings"
curl -i "$PUBLIC_BASE_URL/api/usage/stats"
```

These should not return management data to an unauthenticated remote caller.

## Evidence Worksheet

Record the following for each suspected event:

```text
Incident ID:
Investigator:
First observed UTC:
Last observed UTC:
Router instance / hostname:
Database path:
Public endpoint:
Suspected key name:
Masked key fingerprint:
Key ID:
Key created at:
Key disabled at:
Key expiry:
Key allow-list / limits:
Unexpected source IP(s):
Expected source IP(s):
Unexpected User-Agent(s):
Unexpected endpoint(s):
Unexpected provider/model(s):
Request count:
Prompt tokens:
Completion tokens:
Estimated cost:
Matching provider-side event IDs:
Matching proxy-log lines:
Containment performed:
Credentials rotated:
Remaining uncertainty:
```

Keep the original database, WAL files, proxy logs, firewall logs, and provider exports read-only. Hash evidence files before sharing them. Redact API keys, dashboard cookies, prompts, provider tokens, and personal data from reports.

## Source References in This Repository

The behavior documented here comes from these current files:

- `src/lib/db/schema.js`: SQLite tables and columns.
- `src/lib/dataDir.js`: platform-specific data directory resolution.
- `src/lib/db/repos/usageRepo.js`: usage persistence, key masking, and dashboard aggregation.
- `src/lib/db/repos/requestDetailsRepo.js`: observability retention and header sanitization.
- `src/sse/handlers/chat.js`: API-key enforcement and client request construction.
- `src/sse/services/keyAccess.js`: key extraction, expiry, limits, and allow-list enforcement.
- `src/dashboardGuard.js`: remote API-key gating and management-route protection.
- `custom-server.js`: trusted peer-IP stamping and forwarded-header handling.
- `open-sse/utils/clientDetector.js`: client-tool detection hints.
- `open-sse/utils/requestLogger.js`: optional file logging behavior.
- `open-sse/config/appConstants.js`: provider-specific 9Router attribution examples.
- `docs/usage-by-key.md`: usage API examples.
