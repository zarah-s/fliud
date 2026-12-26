#![cfg(test)]

use super::*;
use fliud_policy::{FliudPolicy, FliudPolicyClient};
use fliud_router::{FliudRouter, FliudRouterClient};
use fliud_types::{identity_hash, wallet_hash, Attestation, MIN_REFUND_WINDOW, PROOF_PAYLOAD_LEN};
use fliud_vault::{FliudVault, FliudVaultClient};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Bytes, BytesN, Env,
};

const SIGNER: [u8; 64] = [
    0x52, 0x66, 0xcb, 0x49, 0xaf, 0xee, 0xb6, 0x4d, 0x14, 0xc0, 0x05, 0x47, 0x6e, 0xff, 0xb5,
    0xd9, 0xe5, 0xf7, 0x24, 0x4b, 0x7c, 0x06, 0x77, 0x0e, 0x40, 0x0c, 0x2c, 0xdc, 0x5b, 0xfe,
    0x36, 0x94, 0x97, 0x39, 0xa2, 0x45, 0x06, 0x9d, 0x15, 0x03, 0x28, 0x8c, 0x01, 0xbb, 0x2b,
    0x49, 0x15, 0x76, 0x01, 0xea, 0x30, 0xf0, 0x54, 0x62, 0xca, 0x8c, 0x48, 0xf3, 0xde, 0xc6,
    0xf1, 0xa1, 0xec, 0x9e,
];

#[contract]
pub struct MockVerifier;

#[contractimpl]
impl MockVerifier {
    pub fn set(env: Env, index: u32, attestation: Attestation) {
        env.storage().persistent().set(&index, &attestation);
    }

    pub fn verify(env: Env, proof: Bytes, _public_witness: Bytes) -> Attestation {
        let index = proof.get(0).unwrap() as u32;
        env.storage().persistent().get(&index).unwrap()
    }
}

struct Setup {
    batch: FliudBatchClient<'static>,
    router: FliudRouterClient<'static>,
    vault_a: FliudVaultClient<'static>,
    vault_b: FliudVaultClient<'static>,
    verifier_id: Address,
    token: Address,
    funder: Address,
    owner: Address,
    fee_recipient: Address,
}

fn proof_payload(env: &Env, index: u8) -> Bytes {
    let mut bytes = Bytes::new(env);
    bytes.push_back(index);
    for _ in 1..PROOF_PAYLOAD_LEN {
        bytes.push_back(0);
    }
    bytes
}

fn setup(env: &Env) -> Setup {
    env.mock_all_auths();
    env.ledger().set_timestamp(1000);

    let authority = Address::generate(env);
    let funder = Address::generate(env);
    let owner = Address::generate(env);
    let fee_recipient = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(authority.clone())
        .address();
    StellarAssetClient::new(env, &token).mint(&funder, &1_000_000);

    let router_id = env.register(FliudRouter, ());
    let router = FliudRouterClient::new(env, &router_id);
    let policy_id = env.register(FliudPolicy, ());
    let policy = FliudPolicyClient::new(env, &policy_id);
    let verifier_id = env.register(MockVerifier, ());
    let vault_a_id = env.register(FliudVault, ());
    let vault_a = FliudVaultClient::new(env, &vault_a_id);
    let vault_b_id = env.register(FliudVault, ());
    let vault_b = FliudVaultClient::new(env, &vault_b_id);
    let batch_id = env.register(FliudBatch, ());
    let batch = FliudBatchClient::new(env, &batch_id);

    policy.initialize(&authority, &router_id, &25);
    router.initialize(&authority, &vault_a_id, &policy_id, &verifier_id);
    router.set_signer_key(&verifier_id, &BytesN::from_array(env, &SIGNER), &true);
    router.set_vault(&vault_b_id, &true);
    vault_a.initialize(&authority, &router_id, &vault_a_id, &3);
    vault_b.initialize(&authority, &router_id, &vault_a_id, &5);
    batch.initialize(&authority, &router_id, &fee_recipient, &10);

    Setup {
        batch,
        router,
        vault_a,
        vault_b,
        verifier_id,
        token,
        funder,
        owner,
        fee_recipient,
    }
}

fn set_attestation(
    env: &Env,
    setup: &Setup,
    index: u32,
    identity_hash: BytesN<32>,
) {
    MockVerifierClient::new(env, &setup.verifier_id).set(
        &index,
        &Attestation {
            signer_key: BytesN::from_array(env, &SIGNER),
            identity_hash,
            wallet_hash: wallet_hash(env, &setup.owner),
            iat: 1000,
        },
    );
}

#[test]
fn claims_across_vaults_and_collects_on_chain_fee() {
    let env = Env::default();
    let setup = setup(&env);
    let identity_a = Bytes::from_slice(&env, b"user-a@example.com");
    let identity_b = Bytes::from_slice(&env, b"user-b@example.com");
    let hash_a = identity_hash(&env, 3, &identity_a);
    let hash_b = identity_hash(&env, 5, &identity_b);

    let id_a = setup.vault_a.fund(
        &setup.funder,
        &setup.token,
        &identity_a,
        &setup.verifier_id,
        &100_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[1; 32]),
    );
    let id_b = setup.vault_b.fund(
        &setup.funder,
        &setup.token,
        &identity_b,
        &setup.verifier_id,
        &200_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[2; 32]),
    );
    set_attestation(&env, &setup, 0, hash_a);
    set_attestation(&env, &setup, 1, hash_b);

    let claims = Vec::from_array(
        &env,
        [
            (
                setup.vault_a.address.clone(),
                id_a,
                Some(proof_payload(&env, 0)),
            ),
            (
                setup.vault_b.address.clone(),
                id_b,
                Some(proof_payload(&env, 1)),
            ),
        ],
    );
    setup.batch.claim_all(&setup.owner, &claims);

    assert!(setup.router.deposit(&id_a).consumed);
    assert!(setup.router.deposit(&id_b).consumed);
    let token = TokenClient::new(&env, &setup.token);
    // Gross 300,000; 25 bps settlement fee 750; net 299,250.
    // Claim all fee is 10 bps of each net payout: 99 + 199 = 298.
    assert_eq!(token.balance(&setup.owner), 298_952);
    assert_eq!(token.balance(&setup.fee_recipient), 298);
}

#[test]
fn rejects_batch_containing_refunded_deposit() {
    let env = Env::default();
    let setup = setup(&env);
    let identity_a = Bytes::from_slice(&env, b"user-a@example.com");
    let identity_b = Bytes::from_slice(&env, b"user-b@example.com");
    let hash_a = identity_hash(&env, 3, &identity_a);
    let hash_b = identity_hash(&env, 5, &identity_b);

    let id_a = setup.vault_a.fund(
        &setup.funder,
        &setup.token,
        &identity_a,
        &setup.verifier_id,
        &100_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[5; 32]),
    );
    let id_b = setup.vault_b.fund(
        &setup.funder,
        &setup.token,
        &identity_b,
        &setup.verifier_id,
        &200_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[6; 32]),
    );
    set_attestation(&env, &setup, 0, hash_a);
    set_attestation(&env, &setup, 1, hash_b);

    env.ledger().set_timestamp(1000 + MIN_REFUND_WINDOW + 1);
    setup.vault_a.refund(&id_a);
    let claims = Vec::from_array(
        &env,
        [
            (
                setup.vault_a.address.clone(),
                id_a,
                Some(proof_payload(&env, 0)),
            ),
            (
                setup.vault_b.address.clone(),
                id_b,
                Some(proof_payload(&env, 1)),
            ),
        ],
    );
    assert!(setup.batch.try_claim_all(&setup.owner, &claims).is_err());

    assert!(setup.router.deposit(&id_a).consumed);
    assert!(!setup.router.deposit(&id_b).consumed);
    let token = TokenClient::new(&env, &setup.token);
    assert_eq!(token.balance(&setup.owner), 0);
    assert_eq!(token.balance(&setup.fee_recipient), 0);
}

#[test]
fn claimed_batch_deposits_cannot_be_refunded() {
    let env = Env::default();
    let setup = setup(&env);
    let identity_a = Bytes::from_slice(&env, b"user-a@example.com");
    let identity_b = Bytes::from_slice(&env, b"user-b@example.com");
    let hash_a = identity_hash(&env, 3, &identity_a);
    let hash_b = identity_hash(&env, 5, &identity_b);

    let id_a = setup.vault_a.fund(
        &setup.funder,
        &setup.token,
        &identity_a,
        &setup.verifier_id,
        &100_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[7; 32]),
    );
    let id_b = setup.vault_b.fund(
        &setup.funder,
        &setup.token,
        &identity_b,
        &setup.verifier_id,
        &200_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[8; 32]),
    );
    set_attestation(&env, &setup, 0, hash_a);
    set_attestation(&env, &setup, 1, hash_b);

    let claims = Vec::from_array(
        &env,
        [
            (
                setup.vault_a.address.clone(),
                id_a,
                Some(proof_payload(&env, 0)),
            ),
            (
                setup.vault_b.address.clone(),
                id_b,
                Some(proof_payload(&env, 1)),
            ),
        ],
    );
    setup.batch.claim_all(&setup.owner, &claims);

    let token = TokenClient::new(&env, &setup.token);
    assert_eq!(token.balance(&setup.owner), 298_952);
    assert_eq!(token.balance(&setup.fee_recipient), 298);
    let funder_balance = token.balance(&setup.funder);

    env.ledger().set_timestamp(1000 + MIN_REFUND_WINDOW + 1);
    assert!(setup.vault_a.try_refund(&id_a).is_err());
    assert!(setup.vault_b.try_refund(&id_b).is_err());

    assert_eq!(token.balance(&setup.funder), funder_balance);
    assert_eq!(token.balance(&setup.owner), 298_952);
    assert_eq!(token.balance(&setup.fee_recipient), 298);
}

#[test]
fn uses_proof_backed_cache_for_repeat_identity_in_batch() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"repeat@example.com");
    let hash = identity_hash(&env, 3, &identity);

    let id_1 = setup.vault_a.fund(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[3; 32]),
    );
    let id_2 = setup.vault_a.fund(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &50_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[4; 32]),
    );
    set_attestation(&env, &setup, 0, hash);

    let claims = Vec::from_array(
        &env,
        [
            (
                setup.vault_a.address.clone(),
                id_1,
                Some(proof_payload(&env, 0)),
            ),
            (setup.vault_a.address.clone(), id_2, None),
        ],
    );
    setup.batch.claim_all(&setup.owner, &claims);

    let token = TokenClient::new(&env, &setup.token);
    // Gross 150,000; 25 bps fee 375; net 149,625.
    // Claim all fee: 99 + 49 = 148.
    assert_eq!(token.balance(&setup.owner), 149_477);
    assert_eq!(token.balance(&setup.fee_recipient), 148);
}

#[test]
fn rejects_single_claim_batch_and_bad_config() {
    let env = Env::default();
    let setup = setup(&env);
    let claims = Vec::from_array(
        &env,
        [(setup.vault_a.address.clone(), 0u64, None)],
    );
    assert!(setup.batch.try_claim_all(&setup.owner, &claims).is_err());

    let authority = Address::generate(&env);
    let batch_id = env.register(FliudBatch, ());
    let fresh = FliudBatchClient::new(&env, &batch_id);
    assert!(fresh
        .try_initialize(&authority, &setup.router.address, &setup.fee_recipient, &101)
        .is_err());
}

#[test]
fn rejects_wrong_vault_and_consumed_deposit() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let hash = identity_hash(&env, 3, &identity);
    let id = setup.vault_a.fund(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[5; 32]),
    );
    set_attestation(&env, &setup, 0, hash.clone());
    setup
        .vault_a
        .claim(&id, &setup.owner, &Some(proof_payload(&env, 0)));

    let wrong_vault = Vec::from_array(
        &env,
        [
            (setup.vault_b.address.clone(), id, None),
            (setup.vault_a.address.clone(), id + 1, None),
        ],
    );
    assert!(setup.batch.try_claim_all(&setup.owner, &wrong_vault).is_err());

    let id_2 = setup.vault_a.fund(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100_000,
        &MIN_REFUND_WINDOW,
        &None,
        &BytesN::from_array(&env, &[6; 32]),
    );
    let reused = Vec::from_array(
        &env,
        [
            (setup.vault_a.address.clone(), id, None),
            (
                setup.vault_a.address.clone(),
                id_2,
                Some(proof_payload(&env, 0)),
            ),
        ],
    );
    assert!(setup.batch.try_claim_all(&setup.owner, &reused).is_err());
    assert!(!setup.router.deposit(&id_2).consumed);
}
