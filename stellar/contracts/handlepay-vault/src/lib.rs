#![no_std]

use handlepay_types::{
    identity_hash, wallet_hash, Attestation, Deposit, FUTURE_SLACK_SECS, MAX_PROOF_AGE_SECS,
    PROOF_LEN, PROOF_PAYLOAD_LEN,
};
use soroban_sdk::token::TokenClient;
use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error, vec,
    Address, Bytes, BytesN, Env, IntoVal, Symbol,
};

#[contractclient(name = "RouterClient")]
pub trait RouterContract {
    fn create_deposit(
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
    ) -> u64;
    fn set_owner_cache(
        env: Env,
        vault: Address,
        verifier: Address,
        identity_hash: BytesN<32>,
        owner: Address,
        signer_key: BytesN<64>,
        iat: u64,
    );
    fn settle(
        env: Env,
        vault: Address,
        id: u64,
        owner: Address,
        wallet_hash: BytesN<32>,
        proof: Option<(BytesN<64>, u64)>,
    );
    fn deposit(env: Env, id: u64) -> Deposit;
    fn refund(env: Env, id: u64);
}

#[contractclient(name = "VerifierClient")]
pub trait VerifierContract {
    fn verify(env: Env, proof: Bytes, public_witness: Bytes) -> Attestation;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VaultError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    InvalidProofPayload = 4,
    InvalidAttestation = 5,
    StaleProof = 6,
    WrongVault = 7,
    DepositConsumed = 8,
    InvalidIdentityType = 9,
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
        if identity_type > handlepay_types::IDENTITY_TYPE_WALLET {
            panic_with_error!(&env, VaultError::InvalidIdentityType);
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

    pub fn factory(env: Env) -> Address {
        match env.storage().instance().get(&DataKey::Factory) {
            Some(value) => value,
            None => panic_with_error!(&env, VaultError::NotInitialized),
        }
    }

    /// Record a payment to this vault's identity. `token` may be the native XLM asset contract
    /// or any Stellar asset contract; the same path handles both.
    pub fn fund(
        env: Env,
        funder: Address,
        token: Address,
        identity_value: Bytes,
        verifier: Address,
        amount: i128,
        refund_window: u64,
        refunder: Option<Address>,
        reference: BytesN<32>,
    ) -> u64 {
        fund(
            &env,
            funder,
            token,
            identity_value,
            verifier,
            amount,
            refund_window,
            refunder,
            reference,
        )
    }

    /// Compatibility alias for clients that group funding by asset type.
    pub fn fund_token(
        env: Env,
        funder: Address,
        token: Address,
        identity_value: Bytes,
        verifier: Address,
        amount: i128,
        refund_window: u64,
        refunder: Option<Address>,
        reference: BytesN<32>,
    ) -> u64 {
        Self::fund(
            env,
            funder,
            token,
            identity_value,
            verifier,
            amount,
            refund_window,
            refunder,
            reference,
        )
    }

    pub fn refresh_proof(
        env: Env,
        verifier: Address,
        identity_value: Bytes,
        owner: Address,
        proof: Bytes,
    ) {
        let identity = identity_hash(&env, Self::identity_type(env.clone()), &identity_value);
        let (signer_key, iat) = verify_attestation(&env, &verifier, &identity, &owner, &proof);
        Self::router(&env).set_owner_cache(
            &env.current_contract_address(),
            &verifier,
            &identity,
            &owner,
            &signer_key,
            &iat,
        );
    }

    /// Pay deposit `id` to `owner`. With a proof, the owner cache is updated first; without one,
    /// the cached owner is used. Both paths are finally authorized by the router.
    pub fn claim(env: Env, id: u64, owner: Address, proof: Option<Bytes>) {
        claim(&env, id, owner, proof)
    }

    /// Compatibility alias for clients that group claims by asset type.
    pub fn claim_token(env: Env, id: u64, owner: Address, proof: Option<Bytes>) {
        Self::claim(env, id, owner, proof)
    }

    /// Return a deposit to its refunder after the refund window. The recipient authorizes this
    /// root invocation, and the vault delegates the matching sub-invocation to the router where
    /// the payout is executed.
    pub fn refund(env: Env, id: u64) {
        let router = Self::router(&env);
        let deposit = router.deposit(&id);
        let recipient = deposit.refunder.unwrap_or(deposit.funder);
        recipient.require_auth();
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: router.address.clone(),
                    fn_name: Symbol::new(&env, "refund"),
                    args: vec![&env, id.into_val(&env)],
                },
                sub_invocations: vec![&env],
            }),
        ]);
        router.refund(&id);
    }

    fn router(env: &Env) -> RouterClient<'_> {
        let address: Address = match env.storage().instance().get(&DataKey::Router) {
            Some(value) => value,
            None => panic_with_error!(env, VaultError::NotInitialized),
        };
        RouterClient::new(env, &address)
    }
}

fn fund(
    env: &Env,
    funder: Address,
    token: Address,
    identity_value: Bytes,
    verifier: Address,
    amount: i128,
    refund_window: u64,
    refunder: Option<Address>,
    reference: BytesN<32>,
) -> u64 {
    funder.require_auth();
    let identity = identity_hash(
        env,
        HandlepayVault::identity_type(env.clone()),
        &identity_value,
    );
    let router = HandlepayVault::router(env);
    TokenClient::new(env, &token).transfer(&funder, &router.address, &amount);
    router.create_deposit(
        &env.current_contract_address(),
        &funder,
        &verifier,
        &identity,
        &token,
        &amount,
        &refund_window,
        &refunder,
        &reference,
    )
}

fn claim(env: &Env, id: u64, owner: Address, proof: Option<Bytes>) {
    let router = HandlepayVault::router(env);
    let deposit = router.deposit(&id);
    let self_address = env.current_contract_address();
    if deposit.vault != self_address {
        panic_with_error!(env, VaultError::WrongVault);
    }
    if deposit.consumed {
        panic_with_error!(env, VaultError::DepositConsumed);
    }

    let bound_wallet = wallet_hash(env, &owner);
    let attestation = match proof {
        Some(payload) => Some(verify_attestation(
            env,
            &deposit.verifier,
            &deposit.identity_hash,
            &owner,
            &payload,
        )),
        None => None,
    };
    router.settle(&self_address, &id, &owner, &bound_wallet, &attestation);
}

fn verify_attestation(
    env: &Env,
    verifier: &Address,
    identity_hash: &BytesN<32>,
    owner: &Address,
    payload: &Bytes,
) -> (BytesN<64>, u64) {
    if payload.len() != PROOF_PAYLOAD_LEN {
        panic_with_error!(env, VaultError::InvalidProofPayload);
    }
    let attestation = VerifierClient::new(env, verifier)
        .verify(&payload.slice(..PROOF_LEN), &payload.slice(PROOF_LEN..));
    let now = env.ledger().timestamp();
    if attestation.identity_hash != *identity_hash
        || attestation.wallet_hash != wallet_hash(env, owner)
        || attestation.iat > now.saturating_add(FUTURE_SLACK_SECS)
    {
        panic_with_error!(env, VaultError::InvalidAttestation);
    }
    if now.saturating_sub(attestation.iat) > MAX_PROOF_AGE_SECS {
        panic_with_error!(env, VaultError::StaleProof);
    }
    (attestation.signer_key, attestation.iat)
}

#[cfg(test)]
mod e2e_test;
mod test;
