#![no_std]

use handlepay_types::{
    fee_for, wallet_hash, Deposit, OwnerCache, FUTURE_SLACK_SECS, MAX_FEE_BPS, MAX_PROOF_AGE_SECS,
    MAX_REFUND_WINDOW, MIN_REFUND_WINDOW,
};
use num_bigint::BigUint;
use soroban_sdk::token::TokenClient;
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, Address, BytesN, Env,
};

#[contractclient(name = "PolicyClient")]
pub trait PolicyContract {
    fn quote_fee(env: Env, verifier: Address, token: Address) -> u32;
    fn collect_fee(env: Env, verifier: Address, token: Address, amount: i128);
}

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
    InvalidSignerKey = 13,
    NothingToSweep = 14,
    ProofExpired = 15,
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
    pub fee_bps: u32,
}

#[contractevent]
pub struct DepositSettled {
    pub id: u64,
    pub owner: Address,
    pub amount: i128,
    pub fee: i128,
}

#[contractevent]
pub struct DepositRefunded {
    pub id: u64,
    pub to: Address,
    pub amount: i128,
    pub fee: i128,
}

#[contractevent]
pub struct OwnerCacheUpdated {
    pub verifier: Address,
    pub identity_hash: BytesN<32>,
    pub owner: Address,
    pub iat: u64,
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
    AllowedVault(Address),
    AllowedSigner(Address, BytesN<64>),
    KeySetRevision(Address),
    Tracked(Address),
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
        env.storage()
            .persistent()
            .set(&DataKey::AllowedVault(vault_implementation.clone()), &true);
        env.storage()
            .persistent()
            .set(&DataKey::KeySetRevision(default_verifier.clone()), &0u64);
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
        policy_of(&env)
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

    pub fn vault_allowed(env: Env, vault: Address) -> bool {
        vault_allowed(&env, &vault)
    }

    pub fn signer_allowed(env: Env, verifier: Address, signer_key: BytesN<64>) -> bool {
        signer_allowed(&env, verifier, signer_key)
    }

    pub fn key_set_revision(env: Env, verifier: Address) -> u64 {
        key_set_revision(&env, verifier)
    }

    pub fn set_verifier(env: Env, verifier: Address, allowed: bool) {
        authority_of(&env).require_auth();
        if !allowed && verifier == Self::default_verifier(env.clone()) {
            panic_with_error!(&env, RouterError::InvalidSetting);
        }
        env.storage()
            .persistent()
            .set(&DataKey::AllowedVerifier(verifier), &allowed);
    }

    /// Register or deregister a vault instance allowed to create deposits and update the owner
    /// cache. Only authority-signed vaults can touch router state, so a hostile contract cannot
    /// inject proof metadata or create untracked deposits.
    pub fn set_vault(env: Env, vault: Address, allowed: bool) {
        authority_of(&env).require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::AllowedVault(vault), &allowed);
    }

    pub fn set_policy(env: Env, policy: Address) {
        authority_of(&env).require_auth();
        env.storage().instance().set(&DataKey::Policy, &policy);
    }

    pub fn set_default_verifier(env: Env, verifier: Address) {
        authority_of(&env).require_auth();
        env.storage()
            .instance()
            .set(&DataKey::DefaultVerifier, &verifier);
        env.storage()
            .persistent()
            .set(&DataKey::AllowedVerifier(verifier.clone()), &true);
        if !env.storage().persistent().has(&DataKey::KeySetRevision(verifier.clone())) {
            env.storage()
                .persistent()
                .set(&DataKey::KeySetRevision(verifier), &0u64);
        }
    }

    /// Add or remove a Privy P-256 key for a verifier. Adding a key checks that `x || y` is an
    /// actual P-256 point so a malformed key can never be registered. Additions are effective
    /// immediately here; removals also invalidate owner caches proven under the older key set.
    pub fn set_signer_key(env: Env, verifier: Address, signer_key: BytesN<64>, allowed: bool) {
        authority_of(&env).require_auth();
        if allowed && !is_valid_p256_key(&signer_key) {
            panic_with_error!(&env, RouterError::InvalidSignerKey);
        }
        let key = DataKey::AllowedSigner(verifier.clone(), signer_key.clone());
        let previous: bool = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or(false);
        if previous == allowed {
            return;
        }
        if !allowed {
            let revision = key_set_revision(&env, verifier.clone());
            env.storage()
                .persistent()
                .set(&DataKey::KeySetRevision(verifier), &(revision + 1));
        }
        env.storage().persistent().set(&key, &allowed);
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
        reference: BytesN<32>,
    ) -> u64 {
        vault.require_auth();
        require_vault(&env, &vault);
        if amount <= 0
            || !verifier_allowed(&env, verifier.clone())
            || !(MIN_REFUND_WINDOW..=MAX_REFUND_WINDOW).contains(&refund_window)
            || env.ledger().timestamp().checked_add(refund_window).is_none()
        {
            panic_with_error!(&env, RouterError::InvalidDeposit);
        }
        let fee_bps = PolicyClient::new(&env, &policy_of(&env)).quote_fee(&verifier, &token);
        if fee_bps > MAX_FEE_BPS {
            panic_with_error!(&env, RouterError::InvalidSetting);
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
                verifier: verifier.clone(),
                identity_hash: identity_hash.clone(),
                token: token.clone(),
                amount,
                fee_bps,
                funded_at: env.ledger().timestamp(),
                refund_window,
                refunder,
                reference,
                consumed: false,
            },
        );
        let tracked: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Tracked(token.clone()))
            .unwrap_or(0);
        env.storage()
            .persistent()
            .set(&DataKey::Tracked(token.clone()), &(tracked + amount));
        DepositCreated {
            id,
            vault,
            identity_hash,
            token,
            amount,
            fee_bps,
        }
        .publish(&env);
        id
    }

    /// Store the newest verified owner for an identity. The monotonic issue-time and same-age
    /// rules are the router's, so an old or hostile implementation cannot roll the owner back.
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
        require_vault(&env, &vault);
        require_proof_metadata(&env, &verifier, &signer_key, iat);
        apply_cache(
            &env,
            verifier,
            identity_hash,
            wallet_hash(&env, &owner),
            owner,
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
        require_vault(&env, &vault);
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

        if let Some((signer_key, iat)) = proof {
            require_proof_metadata(&env, &deposit.verifier, &signer_key, iat);
            apply_cache(
                &env,
                deposit.verifier.clone(),
                deposit.identity_hash.clone(),
                wallet_hash.clone(),
                owner.clone(),
                iat,
            );
        }
        require_current_cache(
            &env,
            &deposit.verifier,
            &deposit.identity_hash,
            &wallet_hash,
        );

        let fee = fee_for(deposit.amount, deposit.fee_bps);
        let net = deposit.amount - fee;
        let policy = policy_of(&env);
        if fee > 0 {
            TokenClient::new(&env, &deposit.token).transfer(
                &env.current_contract_address(),
                &policy,
                &fee,
            );
            PolicyClient::new(&env, &policy).collect_fee(
                &deposit.verifier,
                &deposit.token,
                &fee,
            );
        }
        TokenClient::new(&env, &deposit.token).transfer(
            &env.current_contract_address(),
            &owner,
            &net,
        );

        deposit.consumed = true;
        env.storage()
            .persistent()
            .set(&DataKey::Deposit(id), &deposit);
        let tracked_key = DataKey::Tracked(deposit.token.clone());
        let tracked: i128 = env.storage().persistent().get(&tracked_key).unwrap_or(0);
        env.storage()
            .persistent()
            .set(&tracked_key, &(tracked - deposit.amount));
        DepositSettled {
            id,
            owner,
            amount: net,
            fee,
        }
        .publish(&env);
    }

    /// Return an unconsumed deposit to its refunder after the window, keeping the protocol fee
    /// already earned on the payment. The recipient's signature is required, so a third party
    /// cannot redirect the refund.
    pub fn refund(env: Env, id: u64) {
        let mut deposit: Deposit = match env.storage().persistent().get(&DataKey::Deposit(id)) {
            Some(value) => value,
            None => panic_with_error!(&env, RouterError::NotFound),
        };
        if deposit.consumed {
            panic_with_error!(&env, RouterError::DepositConsumed);
        }
        let deadline = deposit
            .funded_at
            .checked_add(deposit.refund_window)
            .expect("refund deadline overflow");
        if env.ledger().timestamp() <= deadline {
            panic_with_error!(&env, RouterError::RefundNotDue);
        }
        let recipient = deposit
            .refunder
            .clone()
            .unwrap_or_else(|| deposit.funder.clone());
        recipient.require_auth();

        let fee = fee_for(deposit.amount, deposit.fee_bps);
        let net = deposit.amount - fee;
        let policy = policy_of(&env);
        if fee > 0 {
            TokenClient::new(&env, &deposit.token).transfer(
                &env.current_contract_address(),
                &policy,
                &fee,
            );
            PolicyClient::new(&env, &policy).collect_fee(
                &deposit.verifier,
                &deposit.token,
                &fee,
            );
        }
        deposit.consumed = true;
        env.storage()
            .persistent()
            .set(&DataKey::Deposit(id), &deposit);
        TokenClient::new(&env, &deposit.token).transfer(
            &env.current_contract_address(),
            &recipient,
            &net,
        );
        let tracked_key = DataKey::Tracked(deposit.token.clone());
        let tracked: i128 = env.storage().persistent().get(&tracked_key).unwrap_or(0);
        env.storage()
            .persistent()
            .set(&tracked_key, &(tracked - deposit.amount));
        DepositRefunded {
            id,
            to: recipient,
            amount: net,
            fee,
        }
        .publish(&env);
    }

    /// Pay funds received outside a recorded deposit to the current owner of that identity.
    /// Soroban token transfers carry no identity tag, so untracked tokens cannot be attributed
    /// to a specific identity on-chain; only the router authority may direct a sweep, and only
    /// to a wallet with a current proof-backed owner cache. There is no arbitrary withdrawal.
    pub fn sweep_untracked(
        env: Env,
        verifier: Address,
        identity_hash: BytesN<32>,
        token: Address,
        owner: Address,
    ) {
        authority_of(&env).require_auth();
        owner.require_auth();
        if !verifier_allowed(&env, verifier.clone()) {
            panic_with_error!(&env, RouterError::InvalidProof);
        }
        let bound_wallet = wallet_hash(&env, &owner);
        require_current_cache(&env, &verifier, &identity_hash, &bound_wallet);
        let tracked: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Tracked(token.clone()))
            .unwrap_or(0);
        let balance = TokenClient::new(&env, &token).balance(&env.current_contract_address());
        let gross = match balance.checked_sub(tracked) {
            Some(value) if value > 0 => value,
            _ => panic_with_error!(&env, RouterError::NothingToSweep),
        };
        let fee_bps = PolicyClient::new(&env, &policy_of(&env)).quote_fee(&verifier, &token);
        if fee_bps > MAX_FEE_BPS {
            panic_with_error!(&env, RouterError::InvalidSetting);
        }
        let fee = fee_for(gross, fee_bps);
        let net = gross - fee;
        let policy = policy_of(&env);
        if fee > 0 {
            TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &policy, &fee);
            PolicyClient::new(&env, &policy).collect_fee(&verifier, &token, &fee);
        }
        TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &owner, &net);
    }
}

fn authority_of(env: &Env) -> Address {
    match env.storage().instance().get(&DataKey::Authority) {
        Some(value) => value,
        None => panic_with_error!(env, RouterError::NotInitialized),
    }
}

fn policy_of(env: &Env) -> Address {
    match env.storage().instance().get(&DataKey::Policy) {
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

fn vault_allowed(env: &Env, vault: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::AllowedVault(vault.clone()))
        .unwrap_or(false)
}

fn require_vault(env: &Env, vault: &Address) {
    if !vault_allowed(env, vault) {
        panic_with_error!(env, RouterError::Unauthorized);
    }
}

fn signer_allowed(env: &Env, verifier: Address, signer_key: BytesN<64>) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::AllowedSigner(verifier, signer_key))
        .unwrap_or(false)
}

fn key_set_revision(env: &Env, verifier: Address) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::KeySetRevision(verifier))
        .unwrap_or(0)
}

fn require_proof_metadata(env: &Env, verifier: &Address, signer_key: &BytesN<64>, iat: u64) {
    if !verifier_allowed(env, verifier.clone())
        || !signer_allowed(env, verifier.clone(), signer_key.clone())
        || iat > env.ledger().timestamp().saturating_add(FUTURE_SLACK_SECS)
    {
        panic_with_error!(env, RouterError::InvalidProof);
    }
    if env.ledger().timestamp().saturating_sub(iat) > MAX_PROOF_AGE_SECS {
        panic_with_error!(env, RouterError::ProofExpired);
    }
}

fn apply_cache(
    env: &Env,
    verifier: Address,
    identity_hash: BytesN<32>,
    wallet_hash: BytesN<32>,
    owner: Address,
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
    let revision = key_set_revision(env, verifier.clone());
    env.storage().persistent().set(
        &key,
        &OwnerCache {
            verifier: verifier.clone(),
            identity_hash: identity_hash.clone(),
            wallet_hash,
            iat,
            key_set_revision: revision,
        },
    );
    OwnerCacheUpdated {
        verifier,
        identity_hash,
        owner,
        iat,
    }
    .publish(env);
}

fn require_current_cache(
    env: &Env,
    verifier: &Address,
    identity_hash: &BytesN<32>,
    wallet_hash: &BytesN<32>,
) {
    let cache = match owner_cache_of(env, verifier.clone(), identity_hash.clone()) {
        Some(value) => value,
        None => panic_with_error!(env, RouterError::CacheStale),
    };
    if !verifier_allowed(env, verifier.clone())
        || cache.wallet_hash != *wallet_hash
        || &cache.verifier != verifier
        || cache.key_set_revision != key_set_revision(env, verifier.clone())
    {
        panic_with_error!(env, RouterError::CacheStale);
    }
    if env.ledger().timestamp().saturating_sub(cache.iat) > MAX_PROOF_AGE_SECS {
        panic_with_error!(env, RouterError::ProofExpired);
    }
}

/// Check `x || y` (64 big-endian bytes) lies on NIST P-256: y^2 = x^3 - 3x + b (mod p).
fn is_valid_p256_key(key: &BytesN<64>) -> bool {
    const P: [u8; 32] = [
        0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
        0xff, 0xff, 0xff, 0xff,
    ];
    const B: [u8; 32] = [
        0x5a, 0xc6, 0x35, 0xd8, 0xaa, 0x3a, 0x93, 0xe7, 0xb3, 0xeb, 0xbd, 0x55, 0x76, 0x98,
        0x86, 0xbc, 0x65, 0x1d, 0x06, 0xb0, 0xcc, 0x53, 0xb0, 0xf6, 0x3b, 0xce, 0x3c, 0x3e,
        0x27, 0xd2, 0x60, 0x4b,
    ];
    let bytes = key.to_array();
    let x = BigUint::from_bytes_be(&bytes[..32]);
    let y = BigUint::from_bytes_be(&bytes[32..]);
    let p = BigUint::from_bytes_be(&P);
    if x >= p || y >= p {
        return false;
    }
    let lhs = (&y * &y) % &p;
    // Add 3p before subtracting 3x so the unsigned BigUint subtraction cannot underflow.
    let rhs = ((&x * &x * &x) + (BigUint::from(3u8) * &p) + BigUint::from_bytes_be(&B)
        - (BigUint::from(3u8) * &x))
        % &p;
    lhs == rhs
}

mod test;
