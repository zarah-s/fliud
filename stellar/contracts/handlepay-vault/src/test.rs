#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env};

#[test]
fn initializes_vault() {
    let env = Env::default();
    env.mock_all_auths();
    let authority = Address::generate(&env);
    let router = Address::generate(&env);
    let factory = Address::generate(&env);
    let id = env.register(HandlepayVault, ());
    let client = HandlepayVaultClient::new(&env, &id);

    client.initialize(&authority, &router, &factory, &3);

    assert_eq!(client.identity_type(), 3);
}
