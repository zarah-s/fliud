#![cfg(test)]

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env,
};

#[test]
fn initializes_policy_quotes_collects_and_withdraws_fees() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1000);
    let authority = Address::generate(&env);
    let router = Address::generate(&env);
    let verifier = Address::generate(&env);
    let to = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(authority.clone())
        .address();
    let id = env.register(HandlepayPolicy, ());
    let client = HandlepayPolicyClient::new(&env, &id);

    client.initialize(&authority, &router, &25);
    assert_eq!(client.fee_bps(), 25);
    assert_eq!(client.router(), router);
    assert_eq!(client.quote_fee(&verifier, &token), 25);

    StellarAssetClient::new(&env, &token).mint(&id, &25);
    client.collect_fee(&verifier, &token, &25);
    assert_eq!(client.owed(&verifier, &token), 25);

    client.withdraw_fees(&verifier, &token, &to, &25);
    assert_eq!(client.owed(&verifier, &token), 0);
    assert_eq!(TokenClient::new(&env, &token).balance(&to), 25);
}
