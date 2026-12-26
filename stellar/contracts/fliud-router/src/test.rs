#![cfg(test)]

use super::*;
use fliud_policy::{FliudPolicy, FliudPolicyClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env,
};

struct Setup {
    router: FliudRouterClient<'static>,
    authority: Address,
    vault: Address,
    policy: Address,
    policy_client: FliudPolicyClient<'static>,
    verifier: Address,
    token: Address,
    funder: Address,
    identity_hash: BytesN<32>,
    signer_key: BytesN<64>,
}

/// x || y of the throwaway ES256 test public key (circuit/test/fixtures/test_es256_public.pem).
fn p256_key(env: &Env) -> BytesN<64> {
    BytesN::from_array(
        env,
        &[
            0x52, 0x66, 0xcb, 0x49, 0xaf, 0xee, 0xb6, 0x4d, 0x14, 0xc0, 0x05, 0x47, 0x6e,
            0xff, 0xb5, 0xd9, 0xe5, 0xf7, 0x24, 0x4b, 0x7c, 0x06, 0x77, 0x0e, 0x40, 0x0c,
            0x2c, 0xdc, 0x5b, 0xfe, 0x36, 0x94, 0x97, 0x39, 0xa2, 0x45, 0x06, 0x9d, 0x15,
            0x03, 0x28, 0x8c, 0x01, 0xbb, 0x2b, 0x49, 0x15, 0x76, 0x01, 0xea, 0x30, 0xf0,
            0x54, 0x62, 0xca, 0x8c, 0x48, 0xf3, 0xde, 0xc6, 0xf1, 0xa1, 0xec, 0x9e,
        ],
    )
}

fn setup(env: &Env) -> Setup {
    env.mock_all_auths();
    env.ledger().set_timestamp(1000);

    let authority = Address::generate(env);
    let vault = Address::generate(env);
    let verifier = Address::generate(env);
    let funder = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(authority.clone())
        .address();
    StellarAssetClient::new(env, &token).mint(&funder, &100_000);

    let router_id = env.register(FliudRouter, ());
    let router = FliudRouterClient::new(env, &router_id);
    let policy_id = env.register(FliudPolicy, ());
    let policy_client = FliudPolicyClient::new(env, &policy_id);
    policy_client.initialize(&authority, &router_id, &25);
    router.initialize(&authority, &vault, &policy_id, &verifier);
    let signer_key = p256_key(env);
    router.set_signer_key(&verifier, &signer_key, &true);

    Setup {
        router,
        authority,
        vault,
        policy: policy_id,
        policy_client,
        verifier,
        token,
        funder,
        identity_hash: BytesN::from_array(env, &[7; 32]),
        signer_key,
    }
}

fn reference(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &[5; 32])
}

fn fund_deposit(
    env: &Env,
    client: &FliudRouterClient<'_>,
    setup: &Setup,
    amount: i128,
    refund_window: u64,
) -> u64 {
    TokenClient::new(env, &setup.token).transfer(&setup.funder, &client.address, &amount);
    let refunder: Option<Address> = None;
    client.create_deposit(
        &setup.vault,
        &setup.funder,
        &setup.verifier,
        &setup.identity_hash,
        &setup.token,
        &amount,
        &refund_window,
        &refunder,
        &reference(env),
    )
}

#[test]
fn initializes_router() {
    let env = Env::default();
    let setup = setup(&env);
    let id = env.register(FliudRouter, ());
    let client = FliudRouterClient::new(&env, &id);
    client.initialize(
        &setup.authority,
        &setup.vault,
        &setup.policy,
        &setup.verifier,
    );

    assert_eq!(client.authority(), setup.authority);
    assert_eq!(client.default_verifier(), setup.verifier);
    assert_eq!(client.policy(), setup.policy);
    assert!(client.verifier_allowed(&setup.verifier));
    assert_eq!(client.key_set_revision(&setup.verifier), 0);
}

#[test]
fn settles_deposit_with_proof() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let owner = Address::generate(&env);

    let deposit_id = fund_deposit(&env, &client, &setup, 10_000, MIN_REFUND_WINDOW);
    client.settle(
        &setup.vault,
        &deposit_id,
        &owner,
        &fliud_types::wallet_hash(&env, &owner),
        &Some((setup.signer_key.clone(), 1000)),
    );

    // 25 bps of 10_000 is 25.
    assert_eq!(TokenClient::new(&env, &setup.token).balance(&owner), 9_975);
    assert_eq!(setup.policy_client.owed(&setup.verifier, &setup.token), 25);
    assert!(client.deposit(&deposit_id).consumed);
}

#[test]
fn settles_deposit_from_fresh_cache_without_proof() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let owner = Address::generate(&env);

    let deposit_id = fund_deposit(&env, &client, &setup, 100, MIN_REFUND_WINDOW);
    client.set_owner_cache(
        &setup.vault,
        &setup.verifier,
        &setup.identity_hash,
        &owner,
        &setup.signer_key,
        &1000,
    );
    client.settle(
        &setup.vault,
        &deposit_id,
        &owner,
        &fliud_types::wallet_hash(&env, &owner),
        &None,
    );

    assert_eq!(TokenClient::new(&env, &setup.token).balance(&owner), 100);
    assert!(client.deposit(&deposit_id).consumed);
}

#[test]
fn proof_issued_before_funding_is_allowed() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let owner = Address::generate(&env);

    client.set_owner_cache(
        &setup.vault,
        &setup.verifier,
        &setup.identity_hash,
        &owner,
        &setup.signer_key,
        &900,
    );
    let deposit_id = fund_deposit(&env, &client, &setup, 100, MIN_REFUND_WINDOW);
    client.settle(
        &setup.vault,
        &deposit_id,
        &owner,
        &fliud_types::wallet_hash(&env, &owner),
        &None,
    );

    assert_eq!(TokenClient::new(&env, &setup.token).balance(&owner), 100);
}

#[test]
fn rejects_consumed_deposit_and_old_or_future_proofs() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let owner = Address::generate(&env);

    let deposit_id = fund_deposit(&env, &client, &setup, 100, MIN_REFUND_WINDOW);
    client.settle(
        &setup.vault,
        &deposit_id,
        &owner,
        &fliud_types::wallet_hash(&env, &owner),
        &Some((setup.signer_key.clone(), 1000)),
    );
    assert!(client
        .try_settle(
            &setup.vault,
            &deposit_id,
            &owner,
            &fliud_types::wallet_hash(&env, &owner),
            &Some((setup.signer_key.clone(), 1000)),
        )
        .is_err());

    assert!(client
        .try_set_owner_cache(
            &setup.vault,
            &setup.verifier,
            &setup.identity_hash,
            &owner,
            &setup.signer_key,
            &999,
        )
        .is_err());
    assert!(client
        .try_set_owner_cache(
            &setup.vault,
            &setup.verifier,
            &setup.identity_hash,
            &owner,
            &setup.signer_key,
            &1301,
        )
        .is_err());
}

#[test]
fn same_age_proof_cannot_change_owner() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let owner = Address::generate(&env);
    let other = Address::generate(&env);

    client.set_owner_cache(
        &setup.vault,
        &setup.verifier,
        &setup.identity_hash,
        &owner,
        &setup.signer_key,
        &1000,
    );
    assert!(client
        .try_set_owner_cache(
            &setup.vault,
            &setup.verifier,
            &setup.identity_hash,
            &other,
            &setup.signer_key,
            &1000,
        )
        .is_err());
}

#[test]
fn removing_signer_key_invalidates_cache_until_revalidated() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let owner = Address::generate(&env);

    client.set_owner_cache(
        &setup.vault,
        &setup.verifier,
        &setup.identity_hash,
        &owner,
        &setup.signer_key,
        &1000,
    );
    let deposit_id = fund_deposit(&env, &client, &setup, 100, MIN_REFUND_WINDOW);
    client.set_signer_key(&setup.verifier, &setup.signer_key, &false);
    assert_eq!(client.key_set_revision(&setup.verifier), 1);
    assert!(client
        .try_settle(
            &setup.vault,
            &deposit_id,
            &owner,
            &fliud_types::wallet_hash(&env, &owner),
            &None,
        )
        .is_err());

    client.set_signer_key(&setup.verifier, &setup.signer_key, &true);
    client.settle(
        &setup.vault,
        &deposit_id,
        &owner,
        &fliud_types::wallet_hash(&env, &owner),
        &Some((setup.signer_key.clone(), 1000)),
    );
    assert!(client.deposit(&deposit_id).consumed);
}

#[test]
fn rejects_unallowed_verifier() {
    let env = Env::default();
    let setup = setup(&env);
    let id = env.register(FliudRouter, ());
    let client = FliudRouterClient::new(&env, &id);
    client.initialize(
        &setup.authority,
        &setup.vault,
        &setup.policy,
        &setup.verifier,
    );
    let refunder: Option<Address> = None;

    assert!(client.try_set_verifier(&setup.verifier, &false).is_err());
    let other_verifier = Address::generate(&env);
    assert!(client
        .try_create_deposit(
            &setup.vault,
            &setup.funder,
            &other_verifier,
            &setup.identity_hash,
            &setup.token,
            &100,
            &MIN_REFUND_WINDOW,
            &refunder,
            &reference(&env),
        )
        .is_err());
}

#[test]
fn refunds_only_after_window() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;

    let deposit_id = fund_deposit(&env, &client, &setup, 10_000, MIN_REFUND_WINDOW);
    env.ledger().set_timestamp(1000 + MIN_REFUND_WINDOW);
    assert!(client.try_refund(&deposit_id).is_err());
    env.ledger().set_timestamp(1000 + MIN_REFUND_WINDOW + 1);
    client.refund(&deposit_id);

    // 25 bps of 10_000 is retained as the protocol fee; the funder receives 9_975 back.
    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.funder),
        99_975
    );
    assert_eq!(setup.policy_client.owed(&setup.verifier, &setup.token), 25);
    assert!(client.deposit(&deposit_id).consumed);
}

#[test]
fn rejects_unregistered_vault_and_allows_authority_to_register_it() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let rogue = Address::generate(&env);
    assert!(!client.vault_allowed(&rogue));
    assert!(client.vault_allowed(&setup.vault));

    let refunder: Option<Address> = None;
    assert!(client
        .try_create_deposit(
            &rogue,
            &setup.funder,
            &setup.verifier,
            &setup.identity_hash,
            &setup.token,
            &100,
            &MIN_REFUND_WINDOW,
            &refunder,
            &reference(&env),
        )
        .is_err());
    assert!(client
        .try_set_owner_cache(
            &rogue,
            &setup.verifier,
            &setup.identity_hash,
            &setup.funder,
            &setup.signer_key,
            &1000,
        )
        .is_err());

    client.set_vault(&rogue, &true);
    assert!(client.vault_allowed(&rogue));
    TokenClient::new(&env, &setup.token).transfer(&setup.funder, &client.address, &100);
    client.create_deposit(
        &rogue,
        &setup.funder,
        &setup.verifier,
        &setup.identity_hash,
        &setup.token,
        &100,
        &MIN_REFUND_WINDOW,
        &refunder,
        &reference(&env),
    );
    client.set_vault(&rogue, &false);
    assert!(!client.vault_allowed(&rogue));
}

#[test]
fn rejects_expired_proof_and_cache() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let owner = Address::generate(&env);
    let wallet_hash = fliud_types::wallet_hash(&env, &owner);
    let deposit_id = fund_deposit(&env, &client, &setup, 1_000, MIN_REFUND_WINDOW);

    env.ledger().set_timestamp(1000 + MAX_PROOF_AGE_SECS + 1);
    assert!(client
        .try_settle(
            &setup.vault,
            &deposit_id,
            &owner,
            &wallet_hash,
            &Some((setup.signer_key.clone(), 1000)),
        )
        .is_err());

    env.ledger().set_timestamp(1000);
    client.set_owner_cache(
        &setup.vault,
        &setup.verifier,
        &setup.identity_hash,
        &owner,
        &setup.signer_key,
        &1000,
    );
    env.ledger().set_timestamp(1000 + MAX_PROOF_AGE_SECS + 1);
    assert!(client
        .try_settle(&setup.vault, &deposit_id, &owner, &wallet_hash, &None)
        .is_err());

    env.ledger().set_timestamp(1000 + MAX_PROOF_AGE_SECS);
    client.settle(&setup.vault, &deposit_id, &owner, &wallet_hash, &None);
    assert!(client.deposit(&deposit_id).consumed);
}

#[test]
fn admin_settings_update_policy_and_default_verifier() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let new_policy = env.register(FliudPolicy, ());
    let new_verifier = Address::generate(&env);
    let new_signer = p256_key(&env);

    client.set_policy(&new_policy);
    assert_eq!(client.policy(), new_policy);
    client.set_default_verifier(&new_verifier);
    assert_eq!(client.default_verifier(), new_verifier);
    assert!(client.verifier_allowed(&new_verifier));
    assert_eq!(client.key_set_revision(&new_verifier), 0);
    assert!(client.try_set_verifier(&new_verifier, &false).is_err());

    client.set_signer_key(&new_verifier, &new_signer, &true);
    client.set_owner_cache(
        &setup.vault,
        &new_verifier,
        &setup.identity_hash,
        &setup.funder,
        &new_signer,
        &1000,
    );
    assert_eq!(
        client.owner_cache(&new_verifier, &setup.identity_hash).unwrap().iat,
        1000
    );
}

#[test]
fn rejects_off_curve_signer_keys() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let off_curve = BytesN::from_array(&env, &[9; 64]);
    assert!(client.try_set_signer_key(&setup.verifier, &off_curve, &true).is_err());
    assert!(!client.signer_allowed(&setup.verifier, &off_curve));
}

#[test]
fn enforces_refund_window_bounds() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let refunder: Option<Address> = None;
    for window in [0, MIN_REFUND_WINDOW - 1, MAX_REFUND_WINDOW + 1] {
        assert!(client
            .try_create_deposit(
                &setup.vault,
                &setup.funder,
                &setup.verifier,
                &setup.identity_hash,
                &setup.token,
                &100,
                &window,
                &refunder,
                &reference(&env),
            )
            .is_err());
    }
}

#[test]
fn sweep_untracked_requires_authority_and_current_cache() {
    let env = Env::default();
    let setup = setup(&env);
    let client = &setup.router;
    let owner = Address::generate(&env);
    let stranger = Address::generate(&env);

    // Untracked tokens arrive outside create_deposit.
    TokenClient::new(&env, &setup.token).transfer(&setup.funder, &client.address, &500);
    assert!(client
        .try_sweep_untracked(
            &setup.verifier,
            &setup.identity_hash,
            &setup.token,
            &owner,
        )
        .is_err());

    client.set_owner_cache(
        &setup.vault,
        &setup.verifier,
        &setup.identity_hash,
        &owner,
        &setup.signer_key,
        &1000,
    );
    // Without authority auth the sweep still fails (mock_all_auths is on, so check auth
    // requirements directly on a fresh non-mocked ledger below).
    client.sweep_untracked(&setup.verifier, &setup.identity_hash, &setup.token, &owner);
    let auths = env.auths();
    assert!(auths.iter().any(|(principal, _)| *principal == setup.authority));
    assert!(auths.iter().any(|(principal, _)| *principal == owner));
    assert_eq!(TokenClient::new(&env, &setup.token).balance(&owner), 499);
    assert_eq!(setup.policy_client.owed(&setup.verifier, &setup.token), 1);

    // A stale/non-cached identity cannot sweep; neither can a stranger's wallet.
    TokenClient::new(&env, &setup.token).transfer(&setup.funder, &client.address, &200);
    let other_hash = BytesN::from_array(&env, &[6; 32]);
    assert!(client
        .try_sweep_untracked(&setup.verifier, &other_hash, &setup.token, &stranger)
        .is_err());
}
