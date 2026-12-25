# http-prover

Generate identity attestations from Privy-signed tokens. The service proves a linked identity
and, when supplied, a linked wallet. Verify the output with the HandlePay verifier.

The Express API uses a shared bearer secret. Circuit solving runs in a worker thread with
`noir_js`. Proofs use the resident Sunspot Groth16 prover.

## API

`POST /attestations` — `Authorization: Bearer <AUTH_TOKEN>`

```json
{ "identityType": "email", "identityValue": "you@example.com", "jwt": "<privy identity token>", "wallet": "G...", "version": 4, "network": "stellar" }
```

`network` accepts `stellar` (default). `publicInputs` is the base64 encoding of Sunspot's complete
`.pw` public-witness file, and `publicWitness` is the same bytes. The response also includes the
Groth16 `proof` bytes.

Response:

```json
{ "proof": "<base64>", "publicInputs": "<base64>", "publicWitness": "<base64>", "proofPayload": "<base64>", "wallet": "G...", "identityType": "email", "issuedAt": 1789240094,
  "network": "stellar", "circuitVersion": 4, "vkHash": "0x648ac5a788d8bbaff726e7a46385abcea498bb201e2ffcdc34d019a13f3f337f", "kid": "…" }
```

`proofPayload` is the base64 encoding of `proof || publicWitness` (752 bytes: 388-byte Groth16 proof followed by the 364-byte Sunspot public witness). `publicInputs` and `publicWitness` are the same 364-byte witness encoding.

`version` defaults to the service's circuit version. Each instance serves one version and
returns 400 for a different requested version. Store `circuitVersion` with the attestation and
use the matching verifier. `issuedAt` is the token's issue time, not the time the proof was generated.

Synchronous responses:

| Status | Meaning |
| --- | --- |
| 200 | attestation generated |
| 400 | malformed body, unsupported network, identity or wallet not linked in the token, token too large |
| 401 | bad secret, or the token is not signed by a trusted Privy key |
| 413 | body over 64 KB |
| 500 | proof generation failed |
| 503 | concurrency and queue limits reached; retry after 10 seconds |

The service checks the token's signature before circuit solving or proof generation.

### Asynchronous mode

Add `"callbackUrl": "https://your-backend/hooks/attestation?secret=…"` to receive
`202 { jobId, status: "queued" }`. The service then POSTs the result to that URL:

```json
{ "jobId": "…", "status": "ok", "attestation": { … }, "identityType": "email", "identityValue": "…", "wallet": "G..." }
{ "jobId": "…", "status": "error", "error": "no linked account with …", "identityType": "email", "identityValue": "…", "wallet": "G..." }
```

Results are stored in a SQLite outbox (`DB_PATH`, using `node:sqlite`) before delivery. Pending
deliveries resume after a restart when the database is retained. Queued and proving jobs remain
in memory until a result is stored. Synchronous results are not stored.

Failed deliveries retry after 1 min, 5 min, 30 min, 2 h, then every 6 h. A 2xx response completes
delivery. A 4xx response ends retries, except for 408 and 429. Failed attempts after 48 hours also
end retries. `GET /jobs/:id` returns the delivery state and result.

Callbacks are unsigned. To authenticate delivery, include a secret in the callback URL and
check it at the receiver. Verify the attestation separately. URLs must use HTTPS unless
`ALLOW_HTTP_CALLBACKS=true`. Use callbacks when the caller should not wait for proof generation.

### Back-pressure

`MAX_CONCURRENCY` limits active proofs; `MAX_QUEUE` limits requests waiting for a slot. When both
limits are reached, new work receives 503 with a JSON error and `Retry-After: 10`.
`/healthz` reports `inFlight` and `queued`. Limits apply per process; the PM2 configuration runs
one instance.

### Repeated requests

A callback request matching an active job's network, identity type, normalized identity value,
wallet and callback URL returns `202 { jobId, status: "proving", deduplicated: true }`, including at
capacity. It does not start another proof. The JWT is excluded from this key: submitting a fresher
token can return the existing job's proof. A different callback URL starts a separate job.
Once the result is stored, a repeated request starts a new job.

### Status endpoints

`GET /healthz` — unauthenticated liveness check; reports `circuitVersion`, `vkHash`, concurrency
and queue counts and limits, and outbox counts by status.

`GET /jobs/:id` — bearer authentication required. Returns `proving` for an active job; stored
results include `pending`, `delivered` or `failed` delivery status, attempts and the last error.
Unknown job IDs return 404.

The service checks the artifacts against `circuit/version.json` at startup and refuses to come up
if keys/artifacts do not match. Every attestation carries the `vkHash` of the proving key it is for.

## Running

Run these commands from `http-prover/`.

```sh
cd http-prover
yarn install
cp .env.example .env && $EDITOR .env
yarn build && yarn start
```

The service needs Sunspot circuit artifacts and Groth16 proving/verifying keys configured in `.env`.
