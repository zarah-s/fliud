#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, Bytes, BytesN,
    Env,
};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VaultError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    NotImplemented = 3,
    Unauthorized = 4,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Authority,
    Router,
    Factory,
    IdentityType,
}

#[contract]
pub struct HandlepayVault;

#[contractimpl]
impl HandlepayVault {
    pub fn initialize(
        env: Env,
        authority: Address,
        router: Address,
        factory: Address,
        identity_type: u32,
    ) {
        authority.require_auth();
        if env.storage().instance().has(&DataKey::Authority) {
            panic_with_error!(&env, VaultError::AlreadyInitialized);
        }
        env.storage()
            .instance()
            .set(&DataKey::Authority, &authority);
        env.storage().instance().set(&DataKey::Router, &router);
        env.storage().instance().set(&DataKey::Factory, &factory);
        env.storage()
            .instance()
            .set(&DataKey::IdentityType, &identity_type);
    }

    pub fn identity_type(env: Env) -> u32 {
        match env.storage().instance().get(&DataKey::IdentityType) {
            Some(value) => value,
            None => panic_with_error!(&env, VaultError::NotInitialized),
        }
    }

    pub fn fund_sol(
        env: Env,
        identity_hash: BytesN<32>,
        verifier: BytesN<32>,
        amount: i128,
        refund_window: u64,
        refunder: Option<Address>,
        reference: BytesN<32>,
    ) {
        let _ = (
            identity_hash,
            verifier,
            amount,
            refund_window,
            refunder,
            reference,
        );
        panic_with_error!(&env, VaultError::NotImplemented)
    }

    pub fn fund_token(
        env: Env,
        identity_hash: BytesN<32>,
        verifier: BytesN<32>,
        token: Address,
        amount: i128,
        refund_window: u64,
        refunder: Option<Address>,
        reference: BytesN<32>,
    ) {
        let _ = (
            identity_hash,
            verifier,
            token,
            amount,
            refund_window,
            refunder,
            reference,
        );
        panic_with_error!(&env, VaultError::NotImplemented)
    }

    pub fn refresh_proof(env: Env, verifier: BytesN<32>, proof: Bytes, owner: Address) {
        let _ = (verifier, proof, owner);
        panic_with_error!(&env, VaultError::NotImplemented)
    }

    pub fn claim_sol(env: Env, id: u64, owner: Address, proof: Option<Bytes>) {
        let _ = (id, owner, proof);
        panic_with_error!(&env, VaultError::NotImplemented)
    }

    pub fn claim_token(env: Env, id: u64, owner: Address, proof: Option<Bytes>) {
        let _ = (id, owner, proof);
        panic_with_error!(&env, VaultError::NotImplemented)
    }
}

mod test;
