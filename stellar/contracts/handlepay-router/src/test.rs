#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, BytesN, Env};

#[test]
fn initializes_router() {
    let env = Env::default();
    env.mock_all_auths();
    let authority = Address::generate(&env);
    let vault = Address::generate(&env);
    let policy = Address::generate(&env);
    let verifier = BytesN::from_array(&env, &[1; 32]);
    let id = env.register(HandlepayRouter, ());
    let client = HandlepayRouterClient::new(&env, &id);

    client.initialize(&authority, &vault, &policy, &verifier);

    assert_eq!(client.authority(), authority);
    assert_eq!(client.default_verifier(), verifier);
}
