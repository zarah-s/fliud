import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AttestationService, buildProofPayload } from '../src/attestation.js';
import { configFromEnv } from '../src/config.js';
import { InputError } from '../src/errors.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, '..', '..', 'circuit', 'test', 'fixtures');
const jwt = readFileSync(join(fixtures, 'sample_token.jwt'), 'utf8').trim();
const SERVED_VERSION: number = JSON.parse(readFileSync(join(here, '..', 'circuit', 'version.json'), 'utf8')).circuitVersion;
const pemFile = join(fixtures, 'test_es256_public.pem');
const WALLET = 'GCRWK2JRTLTWT5L6H7V3XBBZLQVQXXAM455MUN3KLPF4VN5JKQVIW2MR';

const cfg = configFromEnv({ ...process.env, PRIVY_JWKS_URL: undefined, PRIVY_PUBLIC_KEY_PEM_FILE: pemFile,
  CIRCUIT_JSON: join(here, '..', 'circuit', 'handlepay_identity.json'), VK_PATH: join(here, '..', 'circuit', 'vk'),
  CIRCUIT_VERSION_JSON: join(here, '..', 'circuit', 'version.json'), ALLOW_HTTP_CALLBACKS: 'true', DB_PATH: ':memory:' });
const canProve = existsSync(cfg.circuitJson)
  && existsSync(cfg.sunspotAcirPath)
  && !!cfg.sunspotPkPath && existsSync(cfg.sunspotPkPath)
  && !!cfg.sunspotVkPath && existsSync(cfg.sunspotVkPath)
  && (cfg.sunspotdBin.includes('/') ? existsSync(cfg.sunspotdBin) : true);

test('bad requests fail fast without proving', async () => {
  const service = new AttestationService(cfg);
  try {
    await assert.rejects(() => service.generate({ identityType: 'email', identityValue: 'x', jwt: 'not.a.jwt.at.all', wallet: WALLET }), InputError);
    await assert.rejects(() => service.generate({ identityType: 'nope' as never, identityValue: 'x', jwt, wallet: WALLET }), InputError);
    await assert.rejects(() => service.generate({ identityType: 'email', identityValue: 'other@privy.io', jwt, wallet: WALLET }), InputError);
    assert.throws(() => service.validateRequest({ identityType: 'email', identityValue: 'x', jwt, network: 'other' as never }), InputError);
    assert.doesNotThrow(() => service.validateRequest({ identityType: 'email', identityValue: 'x', jwt, network: 'STELLAR' }));
  } finally {
    await service.close();
  }
});

test('buildProofPayload encodes proof then public witness', () => {
  const proof = Buffer.alloc(388, 1);
  const publicWitness = Buffer.alloc(364, 2);
  const encoded = buildProofPayload(proof, publicWitness);
  const decoded = Buffer.from(encoded, 'base64');
  assert.equal(decoded.length, 752);
  assert.deepEqual(decoded.subarray(0, 388), proof);
  assert.deepEqual(decoded.subarray(388), publicWitness);
});

test('async job delivers a real attestation to the callback', { skip: !canProve && 'Sunspot prover artifacts not available' }, async () => {
  const { createServer } = await import('node:http');
  const { runWebhookJob } = await import('../src/webhook.js');
  const { Outbox } = await import('../src/outbox.js');
  const outbox = new Outbox(':memory:');
  let resolveBody: (b: string) => void;
  const got = new Promise<string>((r) => (resolveBody = r));
  const s = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { res.end('ok'); resolveBody(b); }); });
  await new Promise<void>((ok) => s.listen(0, ok));
  const service = new AttestationService(cfg);
  try {
    const url = new URL(`http://127.0.0.1:${(s.address() as { port: number }).port}/hook?secret=abc`);
    await runWebhookJob(service, outbox, { identityType: 'email', identityValue: 'test-9988@privy.io', jwt, wallet: WALLET }, url, 'job-1');
    assert.equal(outbox.get('job-1')!.status, 'delivered');
    const d = JSON.parse(await got) as { jobId: string; status: string; attestation: { circuitVersion: number; wallet: string } };
    assert.equal(d.jobId, 'job-1');
    assert.equal(d.status, 'ok');
    assert.equal(d.attestation.wallet, WALLET);
    assert.equal(d.attestation.circuitVersion, SERVED_VERSION);
  } finally {
    s.close();
    outbox.close();
    await service.close();
  }
});

test('a repeated callback request while proving gets the same job, not a second proving run', { skip: !canProve && 'Sunspot prover artifacts not available' }, async () => {
  const { createServer } = await import('node:http');
  const { createApp } = await import('../src/app.js');
  const calls: string[] = [];
  let resolveFirst: () => void;
  const firstCall = new Promise<void>((r) => (resolveFirst = r));
  const hook = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { calls.push(b); res.end('ok'); resolveFirst(); }); });
  await new Promise<void>((ok) => hook.listen(0, ok));
  const app = createApp({ ...cfg, maxQueue: 0 }, 'tok');
  const server = await new Promise<import('node:http').Server>((ok) => { const s = app.listen(0, () => ok(s)); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const callbackUrl = `http://127.0.0.1:${(hook.address() as { port: number }).port}/hook?secret=abc`;
  const post = (body: object) => fetch(`${base}/attestations`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok' }, body: JSON.stringify(body) });
  const request = { identityType: 'email', identityValue: 'test-9988@privy.io', jwt, wallet: WALLET, callbackUrl };
  try {
    const first = await post(request);
    assert.equal(first.status, 202);
    const a = (await first.json()) as { jobId: string; status: string };
    assert.equal(a.status, 'queued');

    // Same proof, same receiver, while the first is proving (email case does not matter).
    const again = await post({ ...request, identityValue: 'TEST-9988@privy.io' });
    assert.equal(again.status, 202); // not 503, although the prover is at capacity
    const b = (await again.json()) as { jobId: string; status: string; deduplicated: boolean };
    assert.equal(b.jobId, a.jobId);
    assert.equal(b.status, 'proving');
    assert.equal(b.deduplicated, true);

    // A different proof is a different job, and the prover really is busy for it.
    assert.equal((await post({ ...request, identityType: 'github_oauth', identityValue: 'dephizee' })).status, 503);

    // The job can be looked up before it has a result.
    const lookup = (await (await fetch(`${base}/jobs/${a.jobId}`, { headers: { authorization: 'Bearer tok' } })).json()) as { status: string };
    assert.equal(lookup.status, 'proving');

    await firstCall;
    await new Promise((r) => setTimeout(r, 300)); // a second delivery would have arrived by now
    assert.equal(calls.length, 1);
    assert.equal((JSON.parse(calls[0]) as { jobId: string; status: string }).jobId, a.jobId);
    assert.equal((JSON.parse(calls[0]) as { status: string }).status, 'ok');
    const done = (await (await fetch(`${base}/jobs/${a.jobId}`, { headers: { authorization: 'Bearer tok' } })).json()) as { status: string };
    assert.equal(done.status, 'delivered');
  } finally {
    server.close();
    hook.close();
    await app.locals.close();
  }
});

test('generates an attestation with expected shape', { skip: !canProve && 'Sunspot prover artifacts not available' }, async (t) => {
  const service = new AttestationService(cfg);
  const started = Date.now();
  const a = await service.generate({ identityType: 'email', identityValue: 'test-9988@privy.io', jwt, wallet: WALLET });
  t.diagnostic(`attestation generated in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  assert.equal(a.issuedAt, 1789240094);
  assert.equal(a.wallet, WALLET);
  assert.equal(a.circuitVersion, SERVED_VERSION);
  assert.equal(a.network, 'stellar');
  assert.equal(a.publicWitness, a.publicInputs);
  assert.match(a.vkHash!, /^0x[0-9a-f]{64}$/);
  const proof = Buffer.from(a.proof, 'base64');
  const publicWitness = Buffer.from(a.publicWitness, 'base64');
  const publicInputs = Buffer.from(a.publicInputs, 'base64');
  assert.equal(publicWitness.length, 364);
  assert.equal(publicInputs.length, 364);
  assert.equal(proof.length, 388);
  const payload = Buffer.from(a.proofPayload, 'base64');
  assert.equal(payload.length, 752);
  assert.deepEqual(payload.subarray(0, 388), proof);
  assert.deepEqual(payload.subarray(388), publicWitness);
  await service.close();
});
