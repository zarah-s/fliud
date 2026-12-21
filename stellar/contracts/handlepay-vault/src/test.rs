#![cfg(test)]

use super::*;
use handlepay_router::{HandlepayRouter, HandlepayRouterClient};
use handlepay_types::{wallet_hash, Attestation};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Bytes, BytesN, Env,
};

const SIGNER: [u8; 64] = [9; 64];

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
    router: HandlepayRouterClient<'static>,
    verifier_id: Address,
    vault: HandlepayVaultClient<'static>,
    token: Address,
    funder: Address,
    owner: Address,
}

fn setup(env: &Env) -> Setup {
    env.mock_all_auths();
    env.ledger().set_timestamp(1000);

    let authority = Address::generate(env);
    let policy = Address::generate(env);
    let funder = Address::generate(env);
    let owner = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(authority.clone())
        .address();
    StellarAssetClient::new(env, &token).mint(&funder, &10_000);

    let router_id = env.register(HandlepayRouter, ());
    let router = HandlepayRouterClient::new(env, &router_id);
    let verifier_id = env.register(MockVerifier, ());
    let vault_id = env.register(HandlepayVault, ());
    let vault = HandlepayVaultClient::new(env, &vault_id);

    router.initialize(&authority, &vault_id, &policy, &verifier_id);
    router.set_signer_key(&BytesN::from_array(env, &SIGNER), &true);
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
    let identity_hash = handlepay_types::identity_hash(&env, 3, &identity);
    let reference = BytesN::from_array(&env, &[5; 32]);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &600,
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
    let identity_hash = handlepay_types::identity_hash(&env, 3, &identity);
    let reference = BytesN::from_array(&env, &[6; 32]);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &600,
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
fn rejects_wrong_wallet_and_stale_proof() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = handlepay_types::identity_hash(&env, 3, &identity);
    let reference = BytesN::from_array(&env, &[8; 32]);
    let wrong_owner = Address::generate(&env);
    let refunder: Option<Address> = None;

    let id = setup.vault.fund_token(
        &setup.funder,
        &setup.token,
        &identity,
        &setup.verifier_id,
        &100,
        &600,
        &refunder,
        &reference,
    );

    set_attestation(&env, &setup, identity_hash.clone(), 1000);
    assert!(setup
        .vault
        .try_claim_token(&id, &wrong_owner, &Some(proof_payload(&env)))
        .is_err());

    set_attestation(&env, &setup, identity_hash, 999);
    assert!(setup
        .vault
        .try_claim_token(&id, &setup.owner, &Some(proof_payload(&env)))
        .is_err());
}

#[test]
fn rejects_cached_claim_before_funding() {
    let env = Env::default();
    let setup = setup(&env);
    let identity = Bytes::from_slice(&env, b"user@example.com");
    let identity_hash = handlepay_types::identity_hash(&env, 3, &identity);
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
        &600,
        &refunder,
        &reference,
    );

    assert!(setup
        .vault
        .try_claim_token(&id, &setup.owner, &None)
        .is_err());
}
