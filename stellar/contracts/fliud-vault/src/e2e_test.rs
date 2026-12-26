#![cfg(test)]
//! End-to-end tests driving the real Groth16 verifier, vault, router, and policy together with a
//! proof produced by `zk-prover` from the v5 Sunspot artifacts.

extern crate alloc;

use super::*;
use fliud_policy::{FliudPolicy, FliudPolicyClient};
use fliud_router::{FliudRouter, FliudRouterClient};
use fliud_test_fixtures::{
    proof_payload, EXPECTED_IDENTITY_HASH, EXPECTED_IAT, EXPECTED_SIGNER_KEY,
    EXPECTED_WALLET_HASH, IDENTITY_VALUE, PROOF_PAYLOAD_LEN, WALLET_ADDRESS,
};
use fliud_types::{identity_hash, wallet_hash, IDENTITY_TYPE_EMAIL, MIN_REFUND_WINDOW};
use fliud_verifier::{FliudVerifier, FliudVerifierClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    xdr::{self, ScAddress},
    Address, Bytes, BytesN, Env, IntoVal,
};
use alloc::rc::Rc;

/// Create a classic Stellar account entry for a G-address so the Stellar Asset Contract
/// can create its trustline and settle to it.
fn ensure_account(env: &Env, address: &Address) {
    let account_id = match ScAddress::from(address.clone()) {
        ScAddress::Account(id) => id,
        other => panic!("not an account address: {other:?}"),
    };
    let key = Rc::new(xdr::LedgerKey::Account(xdr::LedgerKeyAccount {
        account_id: account_id.clone(),
    }));
    let entry = Rc::new(xdr::LedgerEntry {
        last_modified_ledger_seq: 0,
        data: xdr::LedgerEntryData::Account(xdr::AccountEntry {
            account_id,
            balance: 0,
            flags: 0,
            home_domain: Default::default(),
            inflation_dest: None,
            num_sub_entries: 0,
            seq_num: xdr::SequenceNumber(0),
            thresholds: xdr::Thresholds([1; 4]),
            signers: xdr::VecM::default(),
            ext: xdr::AccountEntryExt::V0,
        }),
        ext: xdr::LedgerEntryExt::V0,
    });
    env.host().add_ledger_entry(&key, &entry, None).unwrap();
}

const WRONG_WALLET_ADDRESS: &str =
    "GBQA5BHKSNSCC74YNPUPBGDQQGREXHPLI2HWH3ECE3H44P7FYZCGJINM";

struct RealSetup {
    router: FliudRouterClient<'static>,
    vault: FliudVaultClient<'static>,
    policy: FliudPolicyClient<'static>,
    verifier: FliudVerifierClient<'static>,
    signer_key: BytesN<64>,
    token: Address,
    funder: Address,
    owner: Address,
    wrong_owner: Address,
}

fn setup(env: &Env, fee_bps: u32) -> RealSetup {
    let mut budget = env.cost_estimate().budget();
    budget.reset_unlimited();
    env.mock_all_auths();
    env.ledger().set_timestamp(EXPECTED_IAT);

    let authority = Address::generate(env);
    let funder = Address::generate(env);
    let owner = Address::from_str(env, WALLET_ADDRESS);
    let wrong_owner = Address::from_str(env, WRONG_WALLET_ADDRESS);
    let token = env
        .register_stellar_asset_contract_v2(authority.clone())
        .address();
    StellarAssetClient::new(env, &token).mint(&funder, &100_000);
    // Claim recipients are real Stellar G-accounts, which need an account entry and trustline.
    for account in [&owner, &wrong_owner] {
        ensure_account(env, account);
        env.invoke_contract::<()>(&token, &symbol_short!("trust"), (account.clone(),).into_val(env));
    }

    let router_id = env.register(FliudRouter, ());
    let router = FliudRouterClient::new(env, &router_id);
    let policy_id = env.register(FliudPolicy, ());
    let policy = FliudPolicyClient::new(env, &policy_id);
    let verifier_id = env.register(FliudVerifier, ());
    let verifier = FliudVerifierClient::new(env, &verifier_id);
    let vault_id = env.register(FliudVault, ());
    let vault = FliudVaultClient::new(env, &vault_id);

    policy.initialize(&authority, &router_id, &fee_bps);
    router.initialize(&authority, &vault_id, &policy_id, &verifier_id);
    let signer_key = BytesN::from_array(env, &EXPECTED_SIGNER_KEY);
    router.set_signer_key(&verifier_id, &signer_key, &true);
    vault.initialize(&authority, &router_id, &vault_id, &IDENTITY_TYPE_EMAIL);

    RealSetup {
        router,
        vault,
        policy,
        verifier,
        signer_key,
        token,
        funder,
        owner,
        wrong_owner,
    }
}

fn real_proof(env: &Env) -> Bytes {
    Bytes::from_slice(env, &proof_payload())
}

fn identity(env: &Env) -> Bytes {
    Bytes::from_slice(env, IDENTITY_VALUE)
}

fn fund(env: &Env, setup: &RealSetup, identity_value: &Bytes, amount: i128, window: u64) -> u64 {
    setup.vault.fund(
        &setup.funder,
        &setup.token,
        identity_value,
        &setup.verifier.address,
        &amount,
        &window,
        &None,
        &BytesN::from_array(env, &[7; 32]),
    )
}

#[test]
fn real_v5_proof_funds_proves_claims_and_settles() {
    let env = Env::default();
    let setup = setup(&env, 25);
    let identity = identity(&env);
    let expected_identity_hash = BytesN::from_array(&env, &EXPECTED_IDENTITY_HASH);
    let expected_wallet_hash = BytesN::from_array(&env, &EXPECTED_WALLET_HASH);

    // On-chain hashing matches the circuit's public outputs exactly.
    assert_eq!(
        identity_hash(&env, IDENTITY_TYPE_EMAIL, &identity),
        expected_identity_hash
    );
    assert_eq!(wallet_hash(&env, &setup.owner), expected_wallet_hash);

    let id = fund(&env, &setup, &identity, 1000, MIN_REFUND_WINDOW);
    assert_eq!(setup.router.deposit(&id).fee_bps, 25);

    setup
        .vault
        .claim(&id, &setup.owner, &Some(real_proof(&env)));
    assert_eq!(TokenClient::new(&env, &setup.token).balance(&setup.owner), 998);
    assert_eq!(setup.policy.owed(&setup.verifier.address, &setup.token), 2);
    assert!(setup.router.deposit(&id).consumed);
    let cache = setup
        .router
        .owner_cache(&setup.verifier.address, &expected_identity_hash)
        .unwrap();
    assert_eq!(cache.wallet_hash, expected_wallet_hash);
    assert_eq!(cache.iat, EXPECTED_IAT);
    assert_eq!(cache.key_set_revision, 0);

    // Replaying the same proof on the same deposit is rejected.
    assert!(setup
        .vault
        .try_claim(&id, &setup.owner, &Some(real_proof(&env)))
        .is_err());

    // A second deposit to the same identity can be claimed from the proof-backed cache.
    let id2 = fund(&env, &setup, &identity, 500, MIN_REFUND_WINDOW);
    setup.vault.claim(&id2, &setup.owner, &None);
    assert_eq!(TokenClient::new(&env, &setup.token).balance(&setup.owner), 1497);
    assert_eq!(setup.policy.owed(&setup.verifier.address, &setup.token), 3);
    assert!(setup.router.deposit(&id2).consumed);
}

#[test]
fn real_v5_proof_rejects_wrong_wallet_identity_and_tampered_payload() {
    let env = Env::default();
    let setup = setup(&env, 0);
    let identity = identity(&env);
    let id = fund(&env, &setup, &identity, 100, MIN_REFUND_WINDOW);

    // The proof binds to the owner's Stellar wallet, so a different wallet cannot claim.
    assert!(setup
        .vault
        .try_claim(&id, &setup.wrong_owner, &Some(real_proof(&env)))
        .is_err());
    assert!(setup
        .vault
        .try_refresh_proof(
            &setup.verifier.address,
            &identity,
            &setup.wrong_owner,
            &real_proof(&env),
        )
        .is_err());

    // A tampered proof or public witness fails Groth16 verification.
    let mut tampered = proof_payload();
    tampered[PROOF_PAYLOAD_LEN - 1] ^= 1;
    assert!(setup
        .vault
        .try_claim(&id, &setup.owner, &Some(Bytes::from_slice(&env, &tampered)))
        .is_err());
    assert_eq!(setup.router.deposit(&id).consumed, false);

    // The proof binds to the identity hash, so a different identity cannot use it.
    let other_identity = Bytes::from_slice(&env, b"someone-else@example.com");
    let other_id = fund(&env, &setup, &other_identity, 100, MIN_REFUND_WINDOW);
    assert!(setup
        .vault
        .try_claim(&other_id, &setup.owner, &Some(real_proof(&env)))
        .is_err());
    assert_eq!(
        PROOF_PAYLOAD_LEN,
        (fliud_types::PROOF_LEN + fliud_types::PUBLIC_WITNESS_LEN) as usize
    );
}

#[test]
fn signer_key_revocation_invalidates_cache_until_reproven() {
    let env = Env::default();
    let setup = setup(&env, 0);
    let identity = identity(&env);

    let id = fund(&env, &setup, &identity, 100, MIN_REFUND_WINDOW);
    setup
        .vault
        .claim(&id, &setup.owner, &Some(real_proof(&env)));

    setup.router.set_signer_key(
        &setup.verifier.address,
        &setup.signer_key,
        &false,
    );
    assert_eq!(setup.router.key_set_revision(&setup.verifier.address), 1);

    let id2 = fund(&env, &setup, &identity, 200, MIN_REFUND_WINDOW);
    assert!(setup.vault.try_claim(&id2, &setup.owner, &None).is_err());

    // Re-adding the key does not resurrect the old cache; a fresh proof must revalidate it.
    setup.router.set_signer_key(&setup.verifier.address, &setup.signer_key, &true);
    assert!(setup.vault.try_claim(&id2, &setup.owner, &None).is_err());
    setup.vault.refresh_proof(
        &setup.verifier.address,
        &identity,
        &setup.owner,
        &real_proof(&env),
    );
    setup.vault.claim(&id2, &setup.owner, &None);
    assert_eq!(TokenClient::new(&env, &setup.token).balance(&setup.owner), 300);
}

#[test]
fn refund_after_window_with_real_verifier_registered() {
    let env = Env::default();
    let setup = setup(&env, 25);
    let id = fund(&env, &setup, &identity(&env), 10_000, MIN_REFUND_WINDOW);

    env.ledger().set_timestamp(EXPECTED_IAT + MIN_REFUND_WINDOW);
    assert!(setup.vault.try_refund(&id).is_err());
    env.ledger().set_timestamp(EXPECTED_IAT + MIN_REFUND_WINDOW + 1);
    setup.vault.refund(&id);
    // 25 bps of 10_000 is retained by the policy; the funder receives 9_975 back.
    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.funder),
        99_975
    );
    assert_eq!(setup.policy.owed(&setup.verifier.address, &setup.token), 25);
    assert!(setup.router.deposit(&id).consumed);
}

#[test]
fn verifies_identity_normalization_matches_circuit() {
    let env = Env::default();
    let _ = setup(&env, 0);

    let upper = Bytes::from_slice(&env, b"TEST-9988@PRIVY.IO");
    let lower = Bytes::from_slice(&env, IDENTITY_VALUE);
    assert_eq!(
        identity_hash(&env, IDENTITY_TYPE_EMAIL, &upper),
        identity_hash(&env, IDENTITY_TYPE_EMAIL, &lower)
    );
    // Phone and Stellar wallet strkeys remain case-sensitive.
    assert_ne!(
        identity_hash(&env, fliud_types::IDENTITY_TYPE_PHONE, &Bytes::from_slice(&env, b"+15551234")),
        identity_hash(&env, fliud_types::IDENTITY_TYPE_PHONE, &Bytes::from_slice(&env, b"+1555ABCD")),
    );
    assert_ne!(
        identity_hash(&env, fliud_types::IDENTITY_TYPE_WALLET, &Bytes::from_slice(&env, WALLET_ADDRESS.as_bytes())),
        identity_hash(&env, fliud_types::IDENTITY_TYPE_WALLET, &Bytes::from_slice(&env, WALLET_ADDRESS.to_lowercase().as_bytes())),
    );
}
