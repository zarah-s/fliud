#![no_std]

use handlepay_types::MAX_FEE_BPS;
use soroban_sdk::token::TokenClient;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PolicyError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    InvalidFeeBps = 4,
    InvalidAmount = 5,
}

#[contractevent]
pub struct PolicyInitialized {
    pub authority: Address,
    pub router: Address,
    pub fee_bps: u32,
}

#[contractevent]
pub struct FeeReceived {
    pub verifier: Address,
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
pub struct FeeWithdrawn {
    pub verifier: Address,
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Authority,
    Router,
    FeeBps,
    Owed(Address, Address),
}

#[contract]
pub struct HandlepayPolicy;

#[contractimpl]
impl HandlepayPolicy {
    pub fn initialize(env: Env, authority: Address, router: Address, fee_bps: u32) {
        authority.require_auth();
        if fee_bps > MAX_FEE_BPS {
            panic_with_error!(&env, PolicyError::InvalidFeeBps);
        }
        if env.storage().instance().has(&DataKey::Authority) {
            panic_with_error!(&env, PolicyError::AlreadyInitialized);
        }
        env.storage()
            .instance()
            .set(&DataKey::Authority, &authority);
        env.storage().instance().set(&DataKey::Router, &router);
        env.storage().instance().set(&DataKey::FeeBps, &fee_bps);
        PolicyInitialized {
            authority,
            router,
            fee_bps,
        }
        .publish(&env);
    }

    pub fn fee_bps(env: Env) -> u32 {
        match env.storage().instance().get(&DataKey::FeeBps) {
            Some(value) => value,
            None => panic_with_error!(&env, PolicyError::NotInitialized),
        }
    }

    pub fn router(env: Env) -> Address {
        match env.storage().instance().get(&DataKey::Router) {
            Some(value) => value,
            None => panic_with_error!(&env, PolicyError::NotInitialized),
        }
    }

    /// Current fee rate. The router quotes this once at funding and freezes it into the deposit.
    pub fn quote_fee(env: Env, verifier: Address, token: Address) -> u32 {
        let _ = (verifier, token);
        Self::fee_bps(env)
    }

    /// Book a fee the router has already transferred to this contract.
    pub fn collect_fee(env: Env, verifier: Address, token: Address, amount: i128) {
        Self::router(env.clone()).require_auth();
        if amount <= 0 {
            panic_with_error!(&env, PolicyError::InvalidAmount);
        }
        let key = DataKey::Owed(verifier.clone(), token.clone());
        let owed: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage()
            .persistent()
            .set(&key, &(owed + amount));
        FeeReceived {
            verifier,
            token,
            amount,
        }
        .publish(&env);
    }

    pub fn owed(env: Env, verifier: Address, token: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Owed(verifier, token))
            .unwrap_or(0)
    }

    pub fn withdraw_fees(env: Env, verifier: Address, token: Address, to: Address, amount: i128) {
        authority_of(&env).require_auth();
        if amount <= 0 {
            panic_with_error!(&env, PolicyError::InvalidAmount);
        }
        let key = DataKey::Owed(verifier.clone(), token.clone());
        let owed: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if amount > owed {
            panic_with_error!(&env, PolicyError::InvalidAmount);
        }
        env.storage()
            .persistent()
            .set(&key, &(owed - amount));
        TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        FeeWithdrawn {
            verifier,
            token,
            to,
            amount,
        }
        .publish(&env);
    }
}

fn authority_of(env: &Env) -> Address {
    match env.storage().instance().get(&DataKey::Authority) {
        Some(value) => value,
        None => panic_with_error!(env, PolicyError::NotInitialized),
    }
}

mod test;
