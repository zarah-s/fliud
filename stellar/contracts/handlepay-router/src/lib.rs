#![no_std]

use handlepay_types::{Deposit, OwnerCache};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    BytesN, Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum RouterError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    NotImplemented = 4,
    InvalidSetting = 5,
}

#[contractevent]
pub struct RouterInitialized {
    pub authority: Address,
    pub vault_implementation: Address,
    pub policy: Address,
    pub default_verifier: BytesN<32>,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Authority,
    VaultImplementation,
    Policy,
    DefaultVerifier,
    NextDepositId,
    Deposit(u64),
    Owner(BytesN<32>, BytesN<32>),
    LatestProofIat(BytesN<32>, BytesN<32>),
}

#[contract]
pub struct HandlepayRouter;

#[contractimpl]
impl HandlepayRouter {
    pub fn initialize(
        env: Env,
        authority: Address,
        vault_implementation: Address,
        policy: Address,
        default_verifier: BytesN<32>,
    ) {
        authority.require_auth();
        if env.storage().instance().has(&DataKey::Authority) {
            panic_with_error!(&env, RouterError::AlreadyInitialized);
        }
        env.storage()
            .instance()
            .set(&DataKey::Authority, &authority);
        env.storage()
            .instance()
            .set(&DataKey::VaultImplementation, &vault_implementation);
        env.storage().instance().set(&DataKey::Policy, &policy);
        env.storage()
            .instance()
            .set(&DataKey::DefaultVerifier, &default_verifier);
        env.storage().instance().set(&DataKey::NextDepositId, &0u64);
        RouterInitialized {
            authority,
            vault_implementation,
            policy,
            default_verifier,
        }
        .publish(&env);
    }

    pub fn authority(env: Env) -> Address {
        match env.storage().instance().get(&DataKey::Authority) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotInitialized),
        }
    }

    pub fn default_verifier(env: Env) -> BytesN<32> {
        match env.storage().instance().get(&DataKey::DefaultVerifier) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotInitialized),
        }
    }

    pub fn deposit(env: Env, id: u64) -> Deposit {
        match env.storage().persistent().get(&DataKey::Deposit(id)) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotImplemented),
        }
    }

    pub fn owner_cache(env: Env, factory: BytesN<32>, verifier: BytesN<32>) -> OwnerCache {
        match env
            .storage()
            .persistent()
            .get(&DataKey::Owner(factory, verifier))
        {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotImplemented),
        }
    }

    pub fn create_deposit(
        env: Env,
        identity_hash: BytesN<32>,
        verifier: BytesN<32>,
        token: Address,
        amount: i128,
        refund_window: u64,
        refunder: Option<Address>,
    ) -> u64 {
        let _ = (
            identity_hash,
            verifier,
            token,
            amount,
            refund_window,
            refunder,
        );
        panic_with_error!(&env, RouterError::NotImplemented)
    }

    pub fn set_owner_cache(
        env: Env,
        factory: BytesN<32>,
        verifier: BytesN<32>,
        wallet_hash: BytesN<32>,
        iat: u64,
    ) {
        let _ = (factory, verifier, wallet_hash, iat);
        panic_with_error!(&env, RouterError::NotImplemented)
    }

    pub fn settle(env: Env, id: u64, owner: Address, wallet_hash: BytesN<32>, proof_iat: u64) {
        let _ = (id, owner, wallet_hash, proof_iat);
        panic_with_error!(&env, RouterError::NotImplemented)
    }

    pub fn refund(env: Env, id: u64) {
        let _ = id;
        panic_with_error!(&env, RouterError::NotImplemented)
    }

    pub fn sweep_untracked(env: Env, token: Address, owner: Address) {
        let _ = (token, owner);
        panic_with_error!(&env, RouterError::NotImplemented)
    }
}

mod test;
