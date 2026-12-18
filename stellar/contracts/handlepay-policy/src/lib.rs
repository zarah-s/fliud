#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env,
};

const MAX_FEE_BPS: u32 = 100;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PolicyError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    InvalidFeeBps = 4,
    NotImplemented = 5,
}

#[contractevent]
pub struct PolicyInitialized {
    pub authority: Address,
    pub router: Address,
    pub fee_bps: u32,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Authority,
    Router,
    FeeBps,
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

    pub fn quote_fee(env: Env, verifier: BytesN<32>, token: Address) -> u32 {
        let _ = (verifier, token);
        Self::fee_bps(env)
    }

    pub fn collect_fee_sol(env: Env, amount: i128) {
        let _ = amount;
        panic_with_error!(&env, PolicyError::NotImplemented)
    }

    pub fn collect_fee_token(env: Env, token: Address, amount: i128) {
        let _ = (token, amount);
        panic_with_error!(&env, PolicyError::NotImplemented)
    }

    pub fn withdraw_fees(env: Env, to: Address) {
        let _ = to;
        panic_with_error!(&env, PolicyError::NotImplemented)
    }
}

mod test;
