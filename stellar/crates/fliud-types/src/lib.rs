#![no_std]

use soroban_sdk::{contracttype, Address, Bytes, BytesN, Env};

pub const IDENTITY_DOMAIN_PREFIX: &[u8] = b"fliud.identity.v1";
pub const IDENTITY_TYPE_EMAIL: u32 = 0;
pub const IDENTITY_TYPE_PHONE: u32 = 1;
pub const IDENTITY_TYPE_GOOGLE_OAUTH: u32 = 2;
pub const IDENTITY_TYPE_TWITTER_OAUTH: u32 = 3;
pub const IDENTITY_TYPE_DISCORD_OAUTH: u32 = 4;
pub const IDENTITY_TYPE_GITHUB_OAUTH: u32 = 5;
pub const IDENTITY_TYPE_LINKEDIN_OAUTH: u32 = 6;
pub const IDENTITY_TYPE_APPLE_OAUTH: u32 = 7;
pub const IDENTITY_TYPE_TELEGRAM: u32 = 8;
pub const IDENTITY_TYPE_TIKTOK_OAUTH: u32 = 9;
pub const IDENTITY_TYPE_INSTAGRAM_OAUTH: u32 = 10;
pub const IDENTITY_TYPE_FARCASTER: u32 = 11;
pub const IDENTITY_TYPE_WALLET: u32 = 12;

pub const PROOF_LEN: u32 = 388;
pub const PUBLIC_WITNESS_LEN: u32 = 364;
pub const PROOF_PAYLOAD_LEN: u32 = PROOF_LEN + PUBLIC_WITNESS_LEN;
pub const FUTURE_SLACK_SECS: u64 = 300;
pub const MAX_PROOF_AGE_SECS: u64 = 7 * 24 * 60 * 60;
pub const MAX_FEE_BPS: u32 = 100;
pub const BPS_DENOMINATOR: i128 = 10_000;
pub const MIN_REFUND_WINDOW: u64 = 24 * 60 * 60;
pub const MAX_REFUND_WINDOW: u64 = 30 * 24 * 60 * 60;

/// Match the circuit's normalization: ASCII-lowercase every identity type except `phone`
/// (case-sensitive numeric strings) and Stellar `wallet` strkeys (case-sensitive base32).
pub fn normalize_identity_value(env: &Env, identity_type: u32, value: &Bytes) -> Bytes {
    let mut normalized = Bytes::new(env);
    let lowercase = identity_type != IDENTITY_TYPE_PHONE && identity_type != IDENTITY_TYPE_WALLET;
    for i in 0..value.len() {
        let byte = value.get(i).unwrap();
        normalized.push_back(if lowercase && (b'A'..=b'Z').contains(&byte) {
            byte + 32
        } else {
            byte
        });
    }
    normalized
}

pub fn identity_hash(env: &Env, identity_type: u32, value: &Bytes) -> BytesN<32> {
    let mut input = Bytes::new(env);
    input.append(&Bytes::from_slice(env, IDENTITY_DOMAIN_PREFIX));
    input.push_back(identity_type as u8);
    input.append(&normalize_identity_value(env, identity_type, value));
    env.crypto().sha256(&input).into()
}

pub fn wallet_hash(env: &Env, wallet: &Address) -> BytesN<32> {
    let address = wallet.to_string();
    identity_hash(env, IDENTITY_TYPE_WALLET, &address.to_bytes())
}

/// Fee charged on a payout, using the rate frozen when the deposit was funded.
pub fn fee_for(amount: i128, fee_bps: u32) -> i128 {
    amount
        .checked_mul(fee_bps.min(MAX_FEE_BPS) as i128)
        .expect("fee overflow")
        / BPS_DENOMINATOR
}

#[contracttype]
#[derive(Clone)]
pub struct Attestation {
    pub signer_key: BytesN<64>,
    pub identity_hash: BytesN<32>,
    pub wallet_hash: BytesN<32>,
    pub iat: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct Deposit {
    pub id: u64,
    pub funder: Address,
    pub vault: Address,
    pub verifier: Address,
    pub identity_hash: BytesN<32>,
    pub token: Address,
    pub amount: i128,
    pub fee_bps: u32,
    pub funded_at: u64,
    pub refund_window: u64,
    pub refunder: Option<Address>,
    pub reference: BytesN<32>,
    pub consumed: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct OwnerCache {
    pub verifier: Address,
    pub identity_hash: BytesN<32>,
    pub wallet_hash: BytesN<32>,
    pub iat: u64,
    /// Signer-key set revision seen when this owner was proven. Removing a signer key bumps it,
    /// so a cache proven under the older set can no longer release funds without revalidation.
    pub key_set_revision: u64,
}
