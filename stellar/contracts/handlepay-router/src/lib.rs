#![no_std]

use handlepay_types::{wallet_hash, Deposit, OwnerCache, FUTURE_SLACK_SECS};
use soroban_sdk::token::TokenClient;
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
    InvalidSetting = 4,
    InvalidDeposit = 5,
    DepositConsumed = 6,
    RefundNotDue = 7,
    InvalidWallet = 8,
    InvalidProof = 9,
    CacheStale = 10,
    CacheMismatch = 11,
    NotFound = 12,
}

#[contractevent]
pub struct RouterInitialized {
    pub authority: Address,
    pub vault_implementation: Address,
    pub policy: Address,
    pub default_verifier: Address,
}

#[contractevent]
pub struct DepositCreated {
    pub id: u64,
    pub vault: Address,
    pub identity_hash: BytesN<32>,
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
pub struct DepositSettled {
    pub id: u64,
    pub owner: Address,
    pub amount: i128,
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
    Owner(Address, BytesN<32>),
    AllowedVerifier(Address),
    AllowedSigner(BytesN<64>),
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
        default_verifier: Address,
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
        env.storage()
            .persistent()
            .set(&DataKey::AllowedVerifier(default_verifier.clone()), &true);
        RouterInitialized {
            authority,
            vault_implementation,
            policy,
            default_verifier,
        }
        .publish(&env);
    }

    pub fn authority(env: Env) -> Address {
        authority_of(&env)
    }

    pub fn default_verifier(env: Env) -> Address {
        match env.storage().instance().get(&DataKey::DefaultVerifier) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotInitialized),
        }
    }

    pub fn policy(env: Env) -> Address {
        match env.storage().instance().get(&DataKey::Policy) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotInitialized),
        }
    }

    pub fn deposit(env: Env, id: u64) -> Deposit {
        match env.storage().persistent().get(&DataKey::Deposit(id)) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotFound),
        }
    }

    pub fn owner_cache(
        env: Env,
        verifier: Address,
        identity_hash: BytesN<32>,
    ) -> Option<OwnerCache> {
        owner_cache_of(&env, verifier, identity_hash)
    }

    pub fn verifier_allowed(env: Env, verifier: Address) -> bool {
        verifier_allowed(&env, verifier)
    }

    pub fn signer_allowed(env: Env, signer_key: BytesN<64>) -> bool {
        signer_allowed(&env, signer_key)
    }

    pub fn set_verifier(env: Env, verifier: Address, allowed: bool) {
        authority_of(&env).require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::AllowedVerifier(verifier), &allowed);
    }

    pub fn set_signer_key(env: Env, signer_key: BytesN<64>, allowed: bool) {
        authority_of(&env).require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::AllowedSigner(signer_key), &allowed);
    }

    pub fn create_deposit(
        env: Env,
        vault: Address,
        funder: Address,
        verifier: Address,
        identity_hash: BytesN<32>,
        token: Address,
        amount: i128,
        refund_window: u64,
        refunder: Option<Address>,
    ) -> u64 {
        vault.require_auth();
        if amount <= 0 || !verifier_allowed(&env, verifier.clone()) {
            panic_with_error!(&env, RouterError::InvalidDeposit);
        }

        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextDepositId)
            .unwrap();
        env.storage()
            .instance()
            .set(&DataKey::NextDepositId, &(id + 1));
        env.storage().persistent().set(
            &DataKey::Deposit(id),
            &Deposit {
                id,
                funder: funder.clone(),
                vault: vault.clone(),
                verifier,
                identity_hash: identity_hash.clone(),
                token: token.clone(),
                amount,
                funded_at: env.ledger().timestamp(),
                refund_window,
                refunder,
                consumed: false,
            },
        );
        DepositCreated {
            id,
            vault,
            identity_hash,
            token,
            amount,
        }
        .publish(&env);
        id
    }

    pub fn set_owner_cache(
        env: Env,
        vault: Address,
        verifier: Address,
        identity_hash: BytesN<32>,
        owner: Address,
        signer_key: BytesN<64>,
        iat: u64,
    ) {
        vault.require_auth();
        require_proof_metadata(&env, &verifier, &signer_key, iat, None);
        apply_cache(
            &env,
            verifier,
            identity_hash,
            wallet_hash(&env, &owner),
            iat,
        );
    }

    pub fn settle(
        env: Env,
        vault: Address,
        id: u64,
        owner: Address,
        wallet_hash: BytesN<32>,
        proof: Option<(BytesN<64>, u64)>,
    ) {
        vault.require_auth();
        let mut deposit: Deposit = match env.storage().persistent().get(&DataKey::Deposit(id)) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotFound),
        };
        if deposit.vault != vault {
            panic_with_error!(&env, RouterError::Unauthorized);
        }
        if deposit.consumed {
            panic_with_error!(&env, RouterError::DepositConsumed);
        }
        if wallet_hash != handlepay_types::wallet_hash(&env, &owner) {
            panic_with_error!(&env, RouterError::InvalidWallet);
        }

        match proof {
            Some((signer_key, iat)) => {
                require_proof_metadata(
                    &env,
                    &deposit.verifier,
                    &signer_key,
                    iat,
                    Some(deposit.funded_at),
                );
                apply_cache(
                    &env,
                    deposit.verifier.clone(),
                    deposit.identity_hash.clone(),
                    wallet_hash.clone(),
                    iat,
                );
            }
            None => {
                let cache = match owner_cache_of(
                    &env,
                    deposit.verifier.clone(),
                    deposit.identity_hash.clone(),
                ) {
                    Some(value) => value,
                    None => panic_with_error!(&env, RouterError::NotFound),
                };
                if cache.wallet_hash != wallet_hash || cache.iat < deposit.funded_at {
                    panic_with_error!(&env, RouterError::CacheStale);
                }
            }
        }

        deposit.consumed = true;
        env.storage()
            .persistent()
            .set(&DataKey::Deposit(id), &deposit);
        TokenClient::new(&env, &deposit.token).transfer(
            &env.current_contract_address(),
            &owner,
            &deposit.amount,
        );
        DepositSettled {
            id,
            owner,
            amount: deposit.amount,
        }
        .publish(&env);
    }

    pub fn refund(env: Env, id: u64) {
        let mut deposit: Deposit = match env.storage().persistent().get(&DataKey::Deposit(id)) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotFound),
        };
        if deposit.consumed {
            panic_with_error!(&env, RouterError::DepositConsumed);
        }
        if env.ledger().timestamp() < deposit.funded_at.saturating_add(deposit.refund_window) {
            panic_with_error!(&env, RouterError::RefundNotDue);
        }
        let recipient = deposit
            .refunder
            .clone()
            .unwrap_or_else(|| deposit.funder.clone());
        recipient.require_auth();
        deposit.consumed = true;
        env.storage()
            .persistent()
            .set(&DataKey::Deposit(id), &deposit);
        TokenClient::new(&env, &deposit.token).transfer(
            &env.current_contract_address(),
            &recipient,
            &deposit.amount,
        );
    }

    pub fn sweep_untracked(env: Env, token: Address, to: Address, amount: i128) {
        authority_of(&env).require_auth();
        if amount <= 0 {
            panic_with_error!(&env, RouterError::InvalidSetting);
        }
        TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
    }
}

fn authority_of(env: &Env) -> Address {
    match env.storage().instance().get(&DataKey::Authority) {
        Some(value) => value,
        None => panic_with_error!(env, RouterError::NotInitialized),
    }
}

fn owner_cache_of(env: &Env, verifier: Address, identity_hash: BytesN<32>) -> Option<OwnerCache> {
    env.storage()
        .persistent()
        .get(&DataKey::Owner(verifier, identity_hash))
}

fn verifier_allowed(env: &Env, verifier: Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::AllowedVerifier(verifier))
        .unwrap_or(false)
}

fn signer_allowed(env: &Env, signer_key: BytesN<64>) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::AllowedSigner(signer_key))
        .unwrap_or(false)
}

fn require_proof_metadata(
    env: &Env,
    verifier: &Address,
    signer_key: &BytesN<64>,
    iat: u64,
    funded_at: Option<u64>,
) {
    if !verifier_allowed(env, verifier.clone())
        || !signer_allowed(env, signer_key.clone())
        || iat > env.ledger().timestamp().saturating_add(FUTURE_SLACK_SECS)
        || match funded_at {
            Some(funded_at) => iat < funded_at,
            None => false,
        }
    {
        panic_with_error!(env, RouterError::InvalidProof);
    }
}

fn apply_cache(
    env: &Env,
    verifier: Address,
    identity_hash: BytesN<32>,
    wallet_hash: BytesN<32>,
    iat: u64,
) {
    let key = DataKey::Owner(verifier.clone(), identity_hash.clone());
    if let Some(cache) = env.storage().persistent().get::<_, OwnerCache>(&key) {
        if iat < cache.iat {
            panic_with_error!(env, RouterError::CacheStale);
        }
        if iat == cache.iat && cache.wallet_hash != wallet_hash {
            panic_with_error!(env, RouterError::CacheMismatch);
        }
    }
    env.storage().persistent().set(
        &key,
        &OwnerCache {
            verifier,
            identity_hash,
            wallet_hash,
            iat,
        },
    );
}

mod test;
