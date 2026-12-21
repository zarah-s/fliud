#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env,
};

struct Setup {
    authority: Address,
    vault: Address,
    policy: Address,
    verifier: Address,
    token: Address,
    funder: Address,
    identity_hash: BytesN<32>,
    signer_key: BytesN<64>,
}

fn setup(env: &Env) -> Setup {
    env.mock_all_auths();
    env.ledger().set_timestamp(1000);

    let authority = Address::generate(env);
    let vault = Address::generate(env);
    let policy = Address::generate(env);
    let verifier = Address::generate(env);
    let funder = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(authority.clone())
        .address();
    StellarAssetClient::new(env, &token).mint(&funder, &10_000);

    Setup {
        authority,
        vault,
        policy,
        verifier,
        token,
        funder,
        identity_hash: BytesN::from_array(env, &[7; 32]),
        signer_key: BytesN::from_array(env, &[9; 64]),
    }
}

fn fund_deposit(
    env: &Env,
    client: &HandlepayRouterClient<'_>,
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
    )
}

fn init<'a>(env: &'a Env, setup: &Setup) -> HandlepayRouterClient<'a> {
    let id = env.register(HandlepayRouter, ());
    let client = HandlepayRouterClient::new(env, &id);
    client.initialize(
        &setup.authority,
        &setup.vault,
        &setup.policy,
        &setup.verifier,
    );
    client.set_signer_key(&setup.signer_key, &true);
    client
}

#[test]
fn initializes_router() {
    let env = Env::default();
    let setup = setup(&env);
    let client = init(&env, &setup);

    assert_eq!(client.authority(), setup.authority);
    assert_eq!(client.default_verifier(), setup.verifier);
    assert_eq!(client.policy(), setup.policy);
    assert!(client.verifier_allowed(&setup.verifier));
    assert!(client.signer_allowed(&setup.signer_key));
}

#[test]
fn settles_deposit_with_proof() {
    let env = Env::default();
    let setup = setup(&env);
    let client = init(&env, &setup);
    let owner = Address::generate(&env);

    let id = fund_deposit(&env, &client, &setup, 100, 600);
    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.funder),
        9_900
    );
    assert!(!client.deposit(&id).consumed);

    client.settle(
        &setup.vault,
        &id,
        &owner,
        &handlepay_types::wallet_hash(&env, &owner),
        &Some((setup.signer_key.clone(), 1000)),
    );

    assert_eq!(TokenClient::new(&env, &setup.token).balance(&owner), 100);
    assert!(client.deposit(&id).consumed);
}

#[test]
fn settles_deposit_from_fresh_cache_without_proof() {
    let env = Env::default();
    let setup = setup(&env);
    let client = init(&env, &setup);
    let owner = Address::generate(&env);

    let id = fund_deposit(&env, &client, &setup, 100, 600);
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
        &id,
        &owner,
        &handlepay_types::wallet_hash(&env, &owner),
        &None,
    );

    assert_eq!(TokenClient::new(&env, &setup.token).balance(&owner), 100);
    assert!(client.deposit(&id).consumed);
}

#[test]
fn rejects_consumed_deposit() {
    let env = Env::default();
    let setup = setup(&env);
    let client = init(&env, &setup);
    let owner = Address::generate(&env);

    let id = fund_deposit(&env, &client, &setup, 100, 600);
    client.settle(
        &setup.vault,
        &id,
        &owner,
        &handlepay_types::wallet_hash(&env, &owner),
        &Some((setup.signer_key.clone(), 1000)),
    );

    assert!(client
        .try_settle(
            &setup.vault,
            &id,
            &owner,
            &handlepay_types::wallet_hash(&env, &owner),
            &Some((setup.signer_key.clone(), 1000)),
        )
        .is_err());
}

#[test]
fn rejects_unallowed_verifier() {
    let env = Env::default();
    let setup = setup(&env);
    let client = init(&env, &setup);
    let refunder: Option<Address> = None;

    client.set_verifier(&setup.verifier, &false);
    assert!(client
        .try_create_deposit(
            &setup.vault,
            &setup.funder,
            &setup.verifier,
            &setup.identity_hash,
            &setup.token,
            &100,
            &600,
            &refunder,
        )
        .is_err());
}

#[test]
fn refunds_after_window() {
    let env = Env::default();
    let setup = setup(&env);
    let client = init(&env, &setup);

    let id = fund_deposit(&env, &client, &setup, 100, 600);
    env.ledger().set_timestamp(1600);
    client.refund(&id);

    assert_eq!(
        TokenClient::new(&env, &setup.token).balance(&setup.funder),
        10_000
    );
    assert!(client.deposit(&id).consumed);
}
