#![no_std]

use soroban_sdk::crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, Bytes, BytesN, Env, Vec,
};

mod verifying_key;

pub const MAX_PROOF_LEN: u32 = 64 * 1024;
pub const MAX_PUBLIC_WITNESS_LEN: u32 = 64 * 1024;
pub const PROOF_LEN: u32 = 388;
pub const PUBLIC_INPUT_COUNT: u32 = 11;
pub const PUBLIC_WITNESS_HEADER: u32 = 12;
pub const PUBLIC_WITNESS_LEN: u32 = PUBLIC_WITNESS_HEADER + PUBLIC_INPUT_COUNT * 32;
pub const COMMITMENT_COUNT: u32 = 1;

const FR_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

const SIGNER_X_HI: usize = 2;
const SIGNER_X_LO: usize = 3;
const SIGNER_Y_HI: usize = 4;
const SIGNER_Y_LO: usize = 5;
const IAT: usize = 6;
const IDENTITY_HASH_HI: usize = 7;
const IDENTITY_HASH_LO: usize = 8;
const WALLET_HASH_HI: usize = 9;
const WALLET_HASH_LO: usize = 10;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum VerifierError {
    InvalidPayload = 2,
    InvalidProof = 3,
    InvalidPublicInput = 4,
}

#[contracttype]
#[derive(Clone)]
pub struct Attestation {
    pub signer_key: BytesN<64>,
    pub identity_hash: BytesN<32>,
    pub wallet_hash: BytesN<32>,
    pub iat: u64,
}

#[contract]
pub struct HandlepayVerifier;

#[contractimpl]
impl HandlepayVerifier {
    pub fn verify(env: Env, proof: Bytes, public_witness: Bytes) -> Attestation {
        if proof.len() != PROOF_LEN || public_witness.len() != PUBLIC_WITNESS_LEN {
            panic_with_error!(&env, VerifierError::InvalidPayload);
        }
        if read_u32(&proof, 256) != COMMITMENT_COUNT {
            panic_with_error!(&env, VerifierError::InvalidProof);
        }
        if read_u32(&public_witness, 0) != PUBLIC_INPUT_COUNT
            || read_u64(&public_witness, 4) != PUBLIC_INPUT_COUNT as u64
        {
            panic_with_error!(&env, VerifierError::InvalidPayload);
        }

        let mut fields = [[0u8; 32]; PUBLIC_INPUT_COUNT as usize];
        let mut scalars = Vec::new(&env);
        for (i, field) in fields.iter_mut().enumerate() {
            *field = field_at(&public_witness, i);
            if *field >= FR_MODULUS {
                panic_with_error!(&env, VerifierError::InvalidPublicInput);
            }
            scalars.push_back(Bn254Fr::from_bytes(BytesN::from_array(&env, field)));
        }
        require_half(&env, &fields[SIGNER_X_HI]);
        require_half(&env, &fields[SIGNER_X_LO]);
        require_half(&env, &fields[SIGNER_Y_HI]);
        require_half(&env, &fields[SIGNER_Y_LO]);
        require_half(&env, &fields[IDENTITY_HASH_HI]);
        require_half(&env, &fields[IDENTITY_HASH_LO]);
        require_half(&env, &fields[WALLET_HASH_HI]);
        require_half(&env, &fields[WALLET_HASH_LO]);
        require_iat(&env, &fields[IAT]);

        let bn254 = env.crypto().bn254();
        let a = g1_at(&env, &proof, 0);
        let b = g2_at(&env, &proof, 64);
        let c = g1_at(&env, &proof, 192);
        let commitment_bytes: [u8; 64] = bytes_at(&proof, 260);
        let commitment = g1_at(&env, &proof, 260);
        let commitment_pok = g1_at(&env, &proof, 324);
        scalars.push_back(hash_to_fr(&env, &commitment_bytes, b"bsb22-commitment"));

        let mut pedersen_g1 = Vec::new(&env);
        pedersen_g1.push_back(commitment.clone());
        pedersen_g1.push_back(commitment_pok);
        let mut pedersen_g2 = Vec::new(&env);
        pedersen_g2.push_back(g2_constant(&env, &verifying_key::PEDERSEN_G_SIGMA));
        pedersen_g2.push_back(g2_constant(&env, &verifying_key::PEDERSEN_G));
        if !bn254.pairing_check(pedersen_g1, pedersen_g2) {
            panic_with_error!(&env, VerifierError::InvalidProof);
        }

        let mut ic_tail = Vec::new(&env);
        for point in verifying_key::IC.iter().skip(1) {
            ic_tail.push_back(g1_constant(&env, point));
        }
        let acc =
            g1_constant(&env, &verifying_key::IC[0]) + bn254.g1_msm(ic_tail, scalars) + commitment;

        let mut pairing_g1 = Vec::new(&env);
        pairing_g1.push_back(a);
        pairing_g1.push_back(-g1_constant(&env, &verifying_key::ALPHA));
        pairing_g1.push_back(-acc);
        pairing_g1.push_back(-c);
        let mut pairing_g2 = Vec::new(&env);
        pairing_g2.push_back(b);
        pairing_g2.push_back(g2_constant(&env, &verifying_key::BETA));
        pairing_g2.push_back(g2_constant(&env, &verifying_key::GAMMA));
        pairing_g2.push_back(g2_constant(&env, &verifying_key::DELTA));
        if !bn254.pairing_check(pairing_g1, pairing_g2) {
            panic_with_error!(&env, VerifierError::InvalidProof);
        }

        Attestation {
            signer_key: join_halves(
                &env,
                &fields[SIGNER_X_HI],
                &fields[SIGNER_X_LO],
                &fields[SIGNER_Y_HI],
                &fields[SIGNER_Y_LO],
            ),
            identity_hash: join_32(&env, &fields[IDENTITY_HASH_HI], &fields[IDENTITY_HASH_LO]),
            wallet_hash: join_32(&env, &fields[WALLET_HASH_HI], &fields[WALLET_HASH_LO]),
            iat: iat(&fields[IAT]),
        }
    }
}

fn bytes_at<const N: usize>(bytes: &Bytes, offset: u32) -> [u8; N] {
    let mut out = [0u8; N];
    for (i, b) in out.iter_mut().enumerate() {
        *b = bytes.get(offset + i as u32).unwrap();
    }
    out
}

fn hash_to_fr(env: &Env, msg: &[u8], domain: &[u8]) -> Bn254Fr {
    let mut dst = [0u8; 64];
    dst[..domain.len()].copy_from_slice(domain);
    dst[domain.len()] = domain.len() as u8;
    let dst_len = domain.len() + 1;

    let mut b0_data = Bytes::new(env);
    b0_data.extend_from_array(&[0u8; 64]);
    b0_data.extend_from_slice(msg);
    b0_data.extend_from_array(&[0, 48, 0]);
    b0_data.extend_from_slice(&dst[..dst_len]);
    let b0 = env.crypto().sha256(&b0_data).to_array();

    let mut b1_data = Bytes::new(env);
    b1_data.extend_from_array(&b0);
    b1_data.push_back(1);
    b1_data.extend_from_slice(&dst[..dst_len]);
    let b1 = env.crypto().sha256(&b1_data).to_array();

    let mut xor = [0u8; 32];
    for (i, x) in xor.iter_mut().enumerate() {
        *x = b0[i] ^ b1[i];
    }
    let mut b2_data = Bytes::new(env);
    b2_data.extend_from_array(&xor);
    b2_data.push_back(2);
    b2_data.extend_from_slice(&dst[..dst_len]);
    let b2 = env.crypto().sha256(&b2_data).to_array();

    let mut out = [0u8; 48];
    out[..32].copy_from_slice(&b1);
    out[32..].copy_from_slice(&b2[..16]);
    Bn254Fr::from_bytes(BytesN::from_array(env, &reduce_48(&out)))
}

fn reduce_48(bytes: &[u8; 48]) -> [u8; 32] {
    let mut rem = [0u8; 32];
    for byte in bytes.iter() {
        for _ in 0..8 {
            double_mod(&mut rem);
        }
        add_byte_mod(&mut rem, *byte);
    }
    rem
}

fn double_mod(rem: &mut [u8; 32]) {
    let mut carry = 0u16;
    for i in (0..32).rev() {
        let v = rem[i] as u16 * 2 + carry;
        rem[i] = (v & 0xff) as u8;
        carry = v >> 8;
    }
    if carry != 0 || gte(rem, &FR_MODULUS) {
        sub_assign(rem, &FR_MODULUS);
    }
}

fn add_byte_mod(rem: &mut [u8; 32], byte: u8) {
    let mut carry = byte as u16;
    for i in (0..32).rev() {
        let v = rem[i] as u16 + carry;
        rem[i] = (v & 0xff) as u8;
        carry = v >> 8;
    }
    if carry != 0 || gte(rem, &FR_MODULUS) {
        sub_assign(rem, &FR_MODULUS);
    }
}

fn gte(a: &[u8; 32], b: &[u8; 32]) -> bool {
    for i in 0..32 {
        if a[i] > b[i] {
            return true;
        }
        if a[i] < b[i] {
            return false;
        }
    }
    true
}

fn sub_assign(rem: &mut [u8; 32], modulus: &[u8; 32]) {
    let mut borrow = 0u16;
    for i in (0..32).rev() {
        let sub = modulus[i] as u16 + borrow;
        if rem[i] as u16 >= sub {
            rem[i] = (rem[i] as u16 - sub) as u8;
            borrow = 0;
        } else {
            rem[i] = (rem[i] as u16 + 256 - sub) as u8;
            borrow = 1;
        }
    }
}

fn read_u32(bytes: &Bytes, offset: u32) -> u32 {
    let mut buf = [0u8; 4];
    for (i, b) in buf.iter_mut().enumerate() {
        *b = bytes.get(offset + i as u32).unwrap();
    }
    u32::from_be_bytes(buf)
}

fn read_u64(bytes: &Bytes, offset: u32) -> u64 {
    let mut buf = [0u8; 8];
    for (i, b) in buf.iter_mut().enumerate() {
        *b = bytes.get(offset + i as u32).unwrap();
    }
    u64::from_be_bytes(buf)
}

fn field_at(bytes: &Bytes, index: usize) -> [u8; 32] {
    let mut field = [0u8; 32];
    let offset = PUBLIC_WITNESS_HEADER + index as u32 * 32;
    for (i, b) in field.iter_mut().enumerate() {
        *b = bytes.get(offset + i as u32).unwrap();
    }
    field
}

fn require_half(env: &Env, field: &[u8; 32]) {
    if field[..16].iter().any(|b| *b != 0) {
        panic_with_error!(env, VerifierError::InvalidPublicInput);
    }
}

fn require_iat(env: &Env, field: &[u8; 32]) {
    if field[..24].iter().any(|b| *b != 0) || iat(field) == 0 || iat(field) > i64::MAX as u64 {
        panic_with_error!(env, VerifierError::InvalidPublicInput);
    }
}

fn iat(field: &[u8; 32]) -> u64 {
    let mut buf = [0u8; 8];
    buf.copy_from_slice(&field[24..]);
    u64::from_be_bytes(buf)
}

fn join_32(env: &Env, hi: &[u8; 32], lo: &[u8; 32]) -> BytesN<32> {
    let mut out = [0u8; 32];
    for i in 0..16 {
        out[i] = hi[16 + i];
        out[16 + i] = lo[16 + i];
    }
    BytesN::from_array(env, &out)
}

fn join_halves(
    env: &Env,
    x_hi: &[u8; 32],
    x_lo: &[u8; 32],
    y_hi: &[u8; 32],
    y_lo: &[u8; 32],
) -> BytesN<64> {
    let mut out = [0u8; 64];
    for i in 0..16 {
        out[i] = x_hi[16 + i];
        out[16 + i] = x_lo[16 + i];
        out[32 + i] = y_hi[16 + i];
        out[48 + i] = y_lo[16 + i];
    }
    BytesN::from_array(env, &out)
}

fn g1_at(env: &Env, bytes: &Bytes, offset: u32) -> Bn254G1Affine {
    let mut point = [0u8; 64];
    for (i, b) in point.iter_mut().enumerate() {
        *b = bytes.get(offset + i as u32).unwrap();
    }
    g1_constant(env, &point)
}

fn g2_at(env: &Env, bytes: &Bytes, offset: u32) -> Bn254G2Affine {
    let mut point = [0u8; 128];
    for (i, b) in point.iter_mut().enumerate() {
        *b = bytes.get(offset + i as u32).unwrap();
    }
    g2_constant(env, &point)
}

fn g1_constant(env: &Env, point: &[u8; 64]) -> Bn254G1Affine {
    Bn254G1Affine::from_bytes(BytesN::from_array(env, point))
}

fn g2_constant(env: &Env, point: &[u8; 128]) -> Bn254G2Affine {
    Bn254G2Affine::from_bytes(BytesN::from_array(env, point))
}

mod test;
