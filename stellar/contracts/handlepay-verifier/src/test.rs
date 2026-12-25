#![cfg(test)]

use super::*;

use handlepay_test_fixtures::{
    EXPECTED_IDENTITY_HASH, EXPECTED_IAT, EXPECTED_SIGNER_KEY, EXPECTED_WALLET_HASH, PROOF,
    PUBLIC_WITNESS,
};
use soroban_sdk::{Bytes, BytesN, Env};

#[test]
fn verifies_real_groth16_proof_and_decodes_attestation() {
    let env = Env::default();
    let mut budget = env.cost_estimate().budget();
    budget.reset_unlimited();
    let id = env.register(HandlepayVerifier, ());
    let client = HandlepayVerifierClient::new(&env, &id);

    let attestation = client.verify(
        &Bytes::from_slice(&env, &PROOF),
        &Bytes::from_slice(&env, &PUBLIC_WITNESS),
    );

    assert_eq!(
        attestation.signer_key,
        BytesN::from_array(&env, &EXPECTED_SIGNER_KEY)
    );
    assert_eq!(
        attestation.identity_hash,
        BytesN::from_array(&env, &EXPECTED_IDENTITY_HASH)
    );
    assert_eq!(
        attestation.wallet_hash,
        BytesN::from_array(&env, &EXPECTED_WALLET_HASH)
    );
    assert_eq!(attestation.iat, EXPECTED_IAT);
}

#[test]
fn rejects_wrong_lengths() {
    let env = Env::default();
    let id = env.register(HandlepayVerifier, ());
    let client = HandlepayVerifierClient::new(&env, &id);

    assert!(client
        .try_verify(
            &Bytes::from_slice(&env, &PROOF[..PROOF.len() - 1]),
            &Bytes::from_slice(&env, &PUBLIC_WITNESS),
        )
        .is_err());
    assert!(client
        .try_verify(
            &Bytes::from_slice(&env, &PROOF),
            &Bytes::from_slice(&env, &PUBLIC_WITNESS[..PUBLIC_WITNESS.len() - 1]),
        )
        .is_err());
}

#[test]
fn rejects_zero_iat() {
    let env = Env::default();
    let id = env.register(HandlepayVerifier, ());
    let client = HandlepayVerifierClient::new(&env, &id);
    let mut public_witness = PUBLIC_WITNESS;
    for i in 0..8 {
        public_witness[12 + 6 * 32 + 24 + i] = 0;
    }

    assert!(client
        .try_verify(
            &Bytes::from_slice(&env, &PROOF),
            &Bytes::from_slice(&env, &public_witness),
        )
        .is_err());
}

#[test]
fn rejects_tampered_proof() {
    let env = Env::default();
    let mut budget = env.cost_estimate().budget();
    budget.reset_unlimited();
    let id = env.register(HandlepayVerifier, ());
    let client = HandlepayVerifierClient::new(&env, &id);
    let mut proof = PROOF;
    proof[0] ^= 1;

    assert!(client
        .try_verify(
            &Bytes::from_slice(&env, &proof),
            &Bytes::from_slice(&env, &PUBLIC_WITNESS),
        )
        .is_err());
}
