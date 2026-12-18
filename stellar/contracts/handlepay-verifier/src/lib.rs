#![no_std]

use soroban_sdk::{contract, contracterror, contractimpl, panic_with_error, Bytes, Env};

pub const MAX_PROOF_LEN: u32 = 64 * 1024;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VerifierError {
    NotImplemented = 1,
    InvalidPayload = 2,
}

#[contract]
pub struct HandlepayVerifier;

#[contractimpl]
impl HandlepayVerifier {
    pub fn verify(env: Env, proof: Bytes) -> Bytes {
        if proof.len() == 0 || proof.len() > MAX_PROOF_LEN {
            panic_with_error!(&env, VerifierError::InvalidPayload);
        }
        panic_with_error!(&env, VerifierError::NotImplemented)
    }
}

mod test;
