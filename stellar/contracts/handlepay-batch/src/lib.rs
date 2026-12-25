#![no_std]

use handlepay_types::{fee_for, Deposit, MAX_FEE_BPS};
use soroban_sdk::token::TokenClient;
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, Address, Bytes, Env, Map, Vec,
};

#[contractclient(name = "RouterClient")]
pub trait RouterContract {
    fn deposit(env: Env, id: u64) -> Deposit;
}

#[contractclient(name = "VaultClient")]
pub trait VaultContract {
    fn claim(env: Env, id: u64, owner: Address, proof: Option<Bytes>);
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum BatchError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    InvalidSetting = 3,
    TooFewClaims = 4,
    InvalidClaim = 5,
    DepositConsumed = 6,
}

#[contractevent]
pub struct BatchInitialized {
    pub authority: Address,
    pub router: Address,
    pub fee_recipient: Address,
    pub bulk_fee_bps: u32,
}

#[contractevent]
pub struct ClaimAllSettled {
    pub owner: Address,
    pub count: u32,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Authority,
    Router,
    FeeRecipient,
    BulkFeeBps,
}

#[contract]
pub struct HandlepayBatch;

#[contractimpl]
impl HandlepayBatch {
    pub fn initialize(
        env: Env,
        authority: Address,
        router: Address,
        fee_recipient: Address,
        bulk_fee_bps: u32,
    ) {
        authority.require_auth();
        if env.storage().instance().has(&DataKey::Authority) {
            panic_with_error!(&env, BatchError::AlreadyInitialized);
        }
        if bulk_fee_bps > MAX_FEE_BPS {
            panic_with_error!(&env, BatchError::InvalidSetting);
        }
        env.storage()
            .instance()
            .set(&DataKey::Authority, &authority);
        env.storage().instance().set(&DataKey::Router, &router);
        env.storage()
            .instance()
            .set(&DataKey::FeeRecipient, &fee_recipient);
        env.storage()
            .instance()
            .set(&DataKey::BulkFeeBps, &bulk_fee_bps);
        BatchInitialized {
            authority,
            router,
            fee_recipient,
            bulk_fee_bps,
        }
        .publish(&env);
    }

    pub fn authority(env: Env) -> Address {
        match env.storage().instance().get(&DataKey::Authority) {
            Some(value) => value,
            None => panic_with_error!(&env, BatchError::NotInitialized),
        }
    }

    pub fn router(env: Env) -> Address {
        match env.storage().instance().get(&DataKey::Router) {
            Some(value) => value,
            None => panic_with_error!(&env, BatchError::NotInitialized),
        }
    }

    pub fn fee_recipient(env: Env) -> Address {
        match env.storage().instance().get(&DataKey::FeeRecipient) {
            Some(value) => value,
            None => panic_with_error!(&env, BatchError::NotInitialized),
        }
    }

    pub fn bulk_fee_bps(env: Env) -> u32 {
        match env.storage().instance().get(&DataKey::BulkFeeBps) {
            Some(value) => value,
            None => panic_with_error!(&env, BatchError::NotInitialized),
        }
    }

    pub fn set_fee_recipient(env: Env, fee_recipient: Address) {
        Self::authority(env.clone()).require_auth();
        env.storage()
            .instance()
            .set(&DataKey::FeeRecipient, &fee_recipient);
    }

    pub fn set_bulk_fee_bps(env: Env, bulk_fee_bps: u32) {
        Self::authority(env.clone()).require_auth();
        if bulk_fee_bps > MAX_FEE_BPS {
            panic_with_error!(&env, BatchError::InvalidSetting);
        }
        env.storage()
            .instance()
            .set(&DataKey::BulkFeeBps, &bulk_fee_bps);
    }

    /// Claim multiple deposits across vaults for `owner` and collect the configured
    /// per-payout convenience fee from `owner` in the same atomic invocation.
    /// Each claim is `(vault, deposit_id, proof)`.
    pub fn claim_all(
        env: Env,
        owner: Address,
        claims: Vec<(Address, u64, Option<Bytes>)>,
    ) {
        owner.require_auth();
        if claims.len() < 2 {
            panic_with_error!(&env, BatchError::TooFewClaims);
        }
        let router = RouterClient::new(&env, &Self::router(env.clone()));
        let fee_recipient = Self::fee_recipient(env.clone());
        let bulk_fee_bps = Self::bulk_fee_bps(env.clone());
        let mut fees: Map<Address, i128> = Map::new(&env);

        for claim in claims.iter() {
            let (vault, id, proof) = claim;
            let deposit = router.deposit(&id);
            if deposit.vault != vault {
                panic_with_error!(&env, BatchError::InvalidClaim);
            }
            if deposit.consumed {
                panic_with_error!(&env, BatchError::DepositConsumed);
            }
            let net = deposit.amount - fee_for(deposit.amount, deposit.fee_bps);
            let fee = fee_for(net, bulk_fee_bps);
            if fee > 0 {
                let total = fees.get(deposit.token.clone()).unwrap_or(0);
                fees.set(deposit.token.clone(), total + fee);
            }
            VaultClient::new(&env, &vault).claim(&id, &owner, &proof);
        }

        for (token, fee) in fees.iter() {
            if fee > 0 {
                TokenClient::new(&env, &token).transfer(&owner, &fee_recipient, &fee);
            }
        }

        ClaimAllSettled {
            owner,
            count: claims.len(),
        }
        .publish(&env);
    }
}

mod test;
