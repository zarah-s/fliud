#![cfg(test)]

use super::*;
use fliud_policy::{FliudPolicy, FliudPolicyClient};
use fliud_router::{FliudRouter, FliudRouterClient};
use fliud_types::{wallet_hash, Attestation, MIN_REFUND_WINDOW};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Bytes, BytesN, Env,
};

/// x || y of the throwaway ES256 test public key (circuit/test/fixtures/test_es256_public.pem).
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
    pub fn set(env: Env, attestation: Attestation) {
        env.storage().instance().set(&0u32, &attestation);
    }

    pub fn verify(env: Env, _proof: Bytes, _public_witness: Bytes) -> Attestation {
        env.storage().instance().get(&0u32).unwrap()
    }
}

struct Setup {
    router: FliudRouterClient<'static>,
    verifier_id: Address,
    vault: FliudVaultClient<'static>,
    token: Address,
    funder: Address,
    owner: Address,
}

fn setup(env: &Env) -> Setup {
    env.mock_all_auths();
    env.ledger().set_timestamp(1000);

    let authority = Address::generate(env);
    let funder = Address::generate(env);
    let owner = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(authority.clone())
        .address();
    StellarAssetClient::new(env, &token).mint(&funder, &10_000);

    let router_id = env.register(FliudRouter, ());
    let router = FliudRouterClient::new(env, &router_id);
    let policy_id = env.register(FliudPolicy, ());
    let policy_client = FliudPolicyClient::new(env, &policy_id);
    let verifier_id = env.register(MockVerifier, ());
    let vault_id = env.register(FliudVault, ());
    let vault = FliudVaultClient::new(env, &vault_id);

    policy_client.initialize(&authority, &router_id, &0);
    router.initialize(&authority, &vault_id, &policy_id, &verifier_id);
    router.set_signer_key(&verifier_id, &BytesN::from_array(env, &SIGNER), &true);
    vault.initialize(&authority, &router_id, &vault_id, &3);

    Setup {
        router,
        verifier_id,
        vault,
        token,
        funder,
        owner,
    }
}

fn proof_payload(env: &Env) -> Bytes {
    let mut bytes = Bytes::new(env);
    bytes.extend_from_array(&[1u8; 388]);
    bytes.extend_from_array(&[2u8; 364]);
    bytes
}

fn set_attestation(env: &Env, setup: &Setup, identity_hash: BytesN<32>, iat: u64) {
    let client = MockVerifierClient::new(env, &setup.verifier_id);
    client.set(&Attestation {
        signer_key: BytesN::from_array(env, &SIGNER),
        identity_hash,
        wallet_hash: wallet_hash(env, &setup.owner),
        iat,
    });
}

#[test]
fn initializes_vault() {
    let env = Env::default();
    let setup = setup(&env);
    assert_eq!(setup.vault.identity_type(), 3);
}

#[test]
fn funds_claims_with_proof_and_blocks_replay() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = fliud_types::identity_hash(&env, 3, &identity);
    let reference = BytesN::from_array(&env, &[5; 32]);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &reference,
    );
    set_attestation(&env, &setup, identity_hash.clone(), 1000);

    setup
        .vault
        .claim_token(&id, &setup.owner, &Some(proof_payload(&env)));

    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.owner),
        100
    );
    assert!(setup.router.deposit(&id).consumed);
    assert!(setup
        .vault
        .try_claim_token(&id, &setup.owner, &Some(proof_payload(&env)))
        .is_err());
}

#[test]
fn claims_without_proof_from_cached_owner() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = fliud_types::identity_hash(&env, 3, &identity);
    let reference = BytesN::from_array(&env, &[6; 32]);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &reference,
    );
    set_attestation(&env, &setup, identity_hash, 1000);
    setup.vault.refresh_proof(
        &setup.verifier_id,
        &identity,
        &setup.owner,
        &proof_payload(&env),
    );

    setup.vault.claim_token(&id, &setup.owner, &None);
    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.owner),
        100
    );
}

#[test]
fn refunds_after_window_via_vault() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let refunder: Option<Address> = None;
    let reference = BytesN::from_array(&env, &[11; 32]);

    let id = setup.vault.fund(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &reference,
    );
    env.ledger().set_timestamp(1000 + MIN_REFUND_WINDOW);
    assert!(setup.vault.try_refund(&id).is_err());
    env.ledger().set_timestamp(1000 + MIN_REFUND_WINDOW + 1);
    setup.vault.refund(&id);
    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.funder),
        10_000
    );
    assert!(setup.router.deposit(&id).consumed);
}

#[test]
fn refunded_deposit_cannot_be_claimed_by_proof_or_cached_owner() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = fliud_types::identity_hash(&env, 3, &identity);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &BytesN::from_array(&env, &[13; 32]),
    );
    set_attestation(&env, &setup, identity_hash, 1000);
    setup.vault.refresh_proof(
        &setup.verifier_id,
        &identity,
        &setup.owner,
        &proof_payload(&env),
    );

    env.ledger().set_timestamp(1000 + MIN_REFUND_WINDOW + 1);
    setup.vault.refund(&id);
    assert!(setup.router.deposit(&id).consumed);
    assert!(setup
        .vault
        .try_claim_token(&id, &setup.owner, &Some(proof_payload(&env)))
        .is_err());
    assert!(setup
        .vault
        .try_claim_token(&id, &setup.owner, &None)
        .is_err());

    let token = TokenClient::new(&env, &setup.token);
    assert_eq!(token.balance(&setup.funder), 10_000);
    assert_eq!(token.balance(&setup.owner), 0);
}

#[test]
fn claimed_deposit_cannot_be_refunded() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = fliud_types::identity_hash(&env, 3, &identity);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &BytesN::from_array(&env, &[14; 32]),
    );
    set_attestation(&env, &setup, identity_hash, 1000);
    setup
        .vault
        .claim_token(&id, &setup.owner, &Some(proof_payload(&env)));
    env.ledger().set_timestamp(1000 + MIN_REFUND_WINDOW + 1);
    assert!(setup.vault.try_refund(&id).is_err());

    let token = TokenClient::new(&env, &setup.token);
    assert_eq!(token.balance(&setup.funder), 9_900);
    assert_eq!(token.balance(&setup.owner), 100);
}

#[test]
fn rejects_wrong_wallet_and_stale_proof() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = fliud_types::identity_hash(&env, 3, &identity);
    let reference = BytesN::from_array(&env, &[8; 32]);
    let wrong_owner = Address::generate(&env);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &reference,
    );

    set_attestation(&env, &setup, identity_hash.clone(), 1000);
    assert!(setup
        .vault
        .try_claim_token(&id, &wrong_owner, &Some(proof_payload(&env)))
        .is_err());

    setup.vault.refresh_proof(
        &setup.verifier_id,
        &identity,
        &setup.owner,
        &proof_payload(&env),
    );
    set_attestation(&env, &setup, identity_hash, 999);
    assert!(setup
        .vault
        .try_claim_token(&id, &setup.owner, &Some(proof_payload(&env)))
        .is_err());
}

#[test]
fn rejects_expired_proof_and_cached_owner() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = fliud_types::identity_hash(&env, 3, &identity);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &BytesN::from_array(&env, &[12; 32]),
    );
    set_attestation(&env, &setup, identity_hash.clone(), 1000);
    env.ledger().set_timestamp(1000 + MAX_PROOF_AGE_SECS + 1);
    assert!(setup
        .vault
        .try_claim_token(&id, &setup.owner, &Some(proof_payload(&env)))
        .is_err());

    // A cache refreshed at the boundary is valid, but expires on the following second.
    env.ledger().set_timestamp(1000);
    setup.vault.refresh_proof(
        &setup.verifier_id,
        &identity,
        &setup.owner,
        &proof_payload(&env),
    );
    env.ledger().set_timestamp(1000 + MAX_PROOF_AGE_SECS + 1);
    assert!(setup
        .vault
        .try_claim_token(&id, &setup.owner, &None)
        .is_err());

    env.ledger().set_timestamp(1000 + MAX_PROOF_AGE_SECS);
    setup.vault.claim_token(&id, &setup.owner, &None);
    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.owner),
        100
    );
}

#[test]
fn allows_cached_claim_from_proof_issued_before_funding() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = fliud_types::identity_hash(&env, 3, &identity);
    let refunder: Option<Address> = None;

    set_attestation(&env, &setup, identity_hash, 1000);
    setup.vault.refresh_proof(
        &setup.verifier_id,
        &identity,
        &setup.owner,
        &proof_payload(&env),
    );

    env.ledger().set_timestamp(1100);
    let reference = BytesN::from_array(&env, &[10; 32]);
    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &reference,
    );

    setup.vault.claim_token(&id, &setup.owner, &None);
    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.owner),
        100
    );
}
