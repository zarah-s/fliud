#![no_std]

use soroban_sdk::{contracttype, Address, Bytes, BytesN, Env};

pub const IDENTITY_DOMAIN_PREFIX: &[u8] = b"p2id.identity.v1";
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

pub fn identity_hash(env: &Env, identity_type: u32, value: &Bytes) -> BytesN<32> {
    let mut input = Bytes::new(env);
    input.append(&Bytes::from_slice(env, IDENTITY_DOMAIN_PREFIX));
    input.push_back(identity_type as u8);
    input.append(value);
    env.crypto().sha256(&input).into()
}

pub fn wallet_hash(env: &Env, wallet: &Address) -> BytesN<32> {
    let address = wallet.to_string();
    identity_hash(env, IDENTITY_TYPE_WALLET, &address.to_bytes())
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
    pub funded_at: u64,
    pub refund_window: u64,
    pub refunder: Option<Address>,
    pub consumed: bool,
}

#[contracttype]
#[derive(Clone)]
pub struct OwnerCache {
    pub verifier: Address,
    pub identity_hash: BytesN<32>,
    pub wallet_hash: BytesN<32>,
    pub iat: u64,
}
