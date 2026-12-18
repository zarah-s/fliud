#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, BytesN, Env};

#[test]
fn initializes_policy_and_quotes_fee() {
    let env = Env::default();
    env.mock_all_auths();
    let authority = Address::generate(&env);
    let router = Address::generate(&env);
    let token = Address::generate(&env);
    let verifier = BytesN::from_array(&env, &[1; 32]);
    let id = env.register(HandlepayPolicy, ());
    let client = HandlepayPolicyClient::new(&env, &id);

    client.initialize(&authority, &router, &25);

    assert_eq!(client.fee_bps(), 25);
    assert_eq!(client.quote_fee(&verifier, &token), 25);
}
