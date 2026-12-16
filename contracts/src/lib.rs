#![no_std]

use ckb_hash::blake2b_256;
use ckb_std::{
    ckb_constants::Source,
    ckb_types::{core::ScriptHashType, packed::Script},
    high_level::{
        load_cell_capacity, load_cell_data, load_cell_lock, load_cell_type_hash, load_input_since,
        load_script, load_witness_args, QueryIter,
    },
};
use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};

pub const ERROR_ARGS: i8 = 5;
pub const ERROR_INPUT: i8 = 6;
pub const ERROR_OUTPUT: i8 = 7;
pub const ERROR_WITNESS: i8 = 8;
pub const ERROR_SIGNATURE: i8 = 9;
pub const ERROR_TIMEOUT: i8 = 10;
pub const ERROR_AMOUNT: i8 = 11;
pub const ERROR_LOCK: i8 = 12;
pub const ERROR_CAPACITY: i8 = 13;
pub const ERROR_VERSION: i8 = 14;
pub const ERROR_DATA: i8 = 15;
pub const ERROR_TYPE: i8 = 16;

/// Lock argument layout (84 bytes):
/// ```text
/// 0..1    version (must be 1)
/// 1..2    flags (must be 0)
/// 2..22   buyer standard secp256k1 lock args
/// 22..42  seller standard secp256k1 lock args
/// 42..62  platform arbiter standard secp256k1 lock args
/// 62..70  absolute timeout block, little-endian u64
/// 70..82  deal id (12 bytes)
/// 82..84  reserved (must be 0)
/// ```
pub const VERSION: u8 = 1;
pub const ARGS_LEN: usize = 84;
const RESERVED_A: usize = 1;
const RESERVED_B: usize = 82;
const RESERVED_C: usize = 83;

/// The token amount must be conserved exactly, but the cell's CKB capacity may
/// only shrink by the transaction fee. Without this bound a spender could pay
/// the whole escrow capacity to miners while keeping the token amount intact.
pub const MAX_FEE_SHANNONS: u64 = 1_000_000;

/// CKB `since` values are 56-bit; a larger timeout can never be satisfied.
const TIMEOUT_LIMIT: u64 = 1u64 << 56;
const SINCE_RELATIVE_FLAG: u64 = 1u64 << 63;
const SINCE_METRIC_MASK: u64 = 3u64 << 61;
const SINCE_VALUE_MASK: u64 = (1u64 << 56) - 1;

const SECP256K1_BLAKE160_CODE_HASH: [u8; 32] = [
    0x9b, 0xd7, 0xe0, 0x6f, 0x3e, 0xcf, 0x4b, 0xe0, 0xf2, 0xfc, 0xd2, 0x18, 0x8b, 0x23, 0xf1, 0xb9,
    0xfc, 0xc8, 0x8e, 0x5d, 0x4b, 0x65, 0xa8, 0x63, 0x7b, 0x17, 0x72, 0x3b, 0xbd, 0xa3, 0xcc, 0xe8,
];

pub const RELEASE_SELLER: &[u8] = b"release_seller";
pub const RELEASE_PLATFORM: &[u8] = b"release_platform";
pub const REFUND: &[u8] = b"refund";

/// Signatures are CKB personal messages: blake2b-256 over
/// `"Nervos Message:" || message`. The network suffix stops a testnet
/// signature from authorizing the same deal on another network.
const MESSAGE_DOMAIN: &[u8] = b"Nervos Message:";
const MESSAGE_PREFIX: &[u8] = b"VouchEscrow:v2:";
const NETWORK: &[u8] = b"ckb-testnet";
const MESSAGE_CAP: usize = 320;

pub fn validate() -> Result<(), i8> {
    let script = load_script().map_err(|_| ERROR_ARGS)?;
    let raw_args = script.args().raw_data();
    let args = EscrowArgs::parse(&raw_args[..])?;

    let input_count = QueryIter::new(load_cell_type_hash, Source::GroupInput)
        .take(2)
        .count();
    if input_count != 1 {
        return Err(ERROR_INPUT);
    }

    let input_data = load_cell_data(0, Source::GroupInput).map_err(|_| ERROR_INPUT)?;
    let input_capacity = load_cell_capacity(0, Source::GroupInput).map_err(|_| ERROR_INPUT)?;
    let input_type_hash = load_cell_type_hash(0, Source::GroupInput).map_err(|_| ERROR_INPUT)?;

    let witness = load_witness_args(0, Source::GroupInput).map_err(|_| ERROR_WITNESS)?;
    let signatures = witness
        .lock()
        .to_opt()
        .map(|value| value.raw_data())
        .unwrap_or_default();

    // An empty witness is the permissionless timeout refund. A single signature
    // is the arbiter refund. Two signatures are a release, where the second
    // signer decides the destination: the seller is paid directly, the platform
    // settles through the off-chain payout pipeline.
    match signatures.len() {
        0 => {
            verify_timeout(args.timeout_block)?;
            refund(&args, input_type_hash, &input_data[..], input_capacity)
        }
        65 => {
            let digest = refund_digest(&raw_args[..])?;
            verify_signature(&digest, &signatures[0..65], args.platform)?;
            refund(&args, input_type_hash, &input_data[..], input_capacity)
        }
        130 => {
            let input_type_hash =
                load_cell_type_hash(0, Source::GroupInput).map_err(|_| ERROR_INPUT)?;
            let amount_data = input_data;
            if let Some(type_hash_bytes) = input_type_hash {
                let type_hash = type_hash_bytes;
                let amount = read_amount(&amount_data[..])?;
                let seller_digest =
                    release_digest(RELEASE_SELLER, &raw_args[..], &amount_data[..], &type_hash)?;
                let platform_digest =
                    release_digest(RELEASE_PLATFORM, &raw_args[..], &amount_data[..], &type_hash)?;
                let co_signer = &signatures[65..130];
                if verify_signature(&seller_digest, co_signer, args.seller).is_ok() {
                    verify_signature(&seller_digest, &signatures[0..65], args.buyer)?;
                    transfer(type_hash, args.seller, amount, input_capacity)
                } else if verify_signature(&platform_digest, co_signer, args.platform).is_ok() {
                    verify_signature(&platform_digest, &signatures[0..65], args.buyer)?;
                    transfer(type_hash, args.platform, amount, input_capacity)
                } else {
                    Err(ERROR_SIGNATURE)
                }
            } else {
                // Plain CKB escrow: no typed asset. Signatures commit to an
                // empty amount and a zero type hash.
                let empty: [u8; 0] = [];
                let zero_type = [0u8; 32];
                let seller_digest =
                    release_digest(RELEASE_SELLER, &raw_args[..], &empty, &zero_type)?;
                let platform_digest =
                    release_digest(RELEASE_PLATFORM, &raw_args[..], &empty, &zero_type)?;
                let co_signer = &signatures[65..130];
                if verify_signature(&seller_digest, co_signer, args.seller).is_ok() {
                    verify_signature(&seller_digest, &signatures[0..65], args.buyer)?;
                    transfer_plain(args.seller, input_capacity)
                } else if verify_signature(&platform_digest, co_signer, args.platform).is_ok() {
                    verify_signature(&platform_digest, &signatures[0..65], args.buyer)?;
                    transfer_plain(args.platform, input_capacity)
                } else {
                    Err(ERROR_SIGNATURE)
                }
            }
        }
        _ => Err(ERROR_WITNESS),
    }
}

struct EscrowArgs<'a> {
    buyer: &'a [u8],
    seller: &'a [u8],
    platform: &'a [u8],
    timeout_block: u64,
    deal_id: &'a [u8],
}

impl<'a> EscrowArgs<'a> {
    fn parse(raw: &'a [u8]) -> Result<Self, i8> {
        if raw.len() != ARGS_LEN {
            return Err(ERROR_ARGS);
        }
        if raw[0] != VERSION
            || raw[RESERVED_A] != 0
            || raw[RESERVED_B] != 0
            || raw[RESERVED_C] != 0
        {
            return Err(ERROR_VERSION);
        }
        let buyer = &raw[2..22];
        let seller = &raw[22..42];
        let platform = &raw[42..62];
        let timeout_block =
            u64::from_le_bytes(raw[62..70].try_into().map_err(|_| ERROR_ARGS)?);
        let deal_id = &raw[70..82];
        if buyer == seller || buyer == platform || seller == platform {
            return Err(ERROR_ARGS);
        }
        if timeout_block == 0 || timeout_block >= TIMEOUT_LIMIT {
            return Err(ERROR_TIMEOUT);
        }
        Ok(Self {
            buyer,
            seller,
            platform,
            timeout_block,
            deal_id,
        })
    }
}

/// A refund can only return the cell to the buyer with its data and type
/// unchanged, so the arbiter or the timeout can always recover an escrow,
/// including one that was funded with the wrong asset.
fn refund(
    args: &EscrowArgs,
    type_hash: Option<[u8; 32]>,
    data: &[u8],
    input_capacity: u64,
) -> Result<(), i8> {
    validate_output(type_hash, args.buyer, input_capacity, Expect::Data(data))
}

fn transfer(
    type_hash: [u8; 32],
    destination: &[u8],
    amount: u128,
    input_capacity: u64,
) -> Result<(), i8> {
    validate_output(
        Some(type_hash),
        destination,
        input_capacity,
        Expect::Amount(amount),
    )
}

fn transfer_plain(destination: &[u8], input_capacity: u64) -> Result<(), i8> {
    validate_output_plain(destination, input_capacity)
}

fn validate_output_plain(destination_args: &[u8], input_capacity: u64) -> Result<(), i8> {
    let mut matched = 0usize;
    let mut total_capacity = 0u64;
    for (index, output_type_hash) in
        QueryIter::new(load_cell_type_hash, Source::Output).enumerate()
    {
        if output_type_hash.is_some() {
            continue;
        }
        let lock = load_cell_lock(index, Source::Output).map_err(|_| ERROR_OUTPUT)?;
        if !is_standard_lock(&lock) || &lock.args().raw_data()[..] != destination_args {
            return Err(ERROR_LOCK);
        }
        let data = load_cell_data(index, Source::Output).map_err(|_| ERROR_OUTPUT)?;
        if !data.is_empty() {
            return Err(ERROR_DATA);
        }
        total_capacity = total_capacity
            .checked_add(load_cell_capacity(index, Source::Output).map_err(|_| ERROR_OUTPUT)?)
            .ok_or(ERROR_CAPACITY)?;
        matched += 1;
        if matched > 1 {
            return Err(ERROR_OUTPUT);
        }
    }
    if matched != 1 {
        return Err(ERROR_OUTPUT);
    }
    if total_capacity.saturating_add(MAX_FEE_SHANNONS) < input_capacity {
        return Err(ERROR_CAPACITY);
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum Expect<'a> {
    Amount(u128),
    Data(&'a [u8]),
}

fn validate_output(
    type_hash: Option<[u8; 32]>,
    destination_args: &[u8],
    input_capacity: u64,
    expect: Expect,
) -> Result<(), i8> {
    let mut matched = 0usize;
    let mut total_amount = 0u128;
    let mut total_capacity = 0u64;

    for (index, output_type_hash) in
        QueryIter::new(load_cell_type_hash, Source::Output).enumerate()
    {
        if output_type_hash != type_hash {
            continue;
        }
        let lock = load_cell_lock(index, Source::Output).map_err(|_| ERROR_OUTPUT)?;
        if !is_standard_lock(&lock) || &lock.args().raw_data()[..] != destination_args {
            return Err(ERROR_LOCK);
        }
        let data = load_cell_data(index, Source::Output).map_err(|_| ERROR_OUTPUT)?;
        match expect {
            Expect::Amount(_) => {
                total_amount = total_amount
                    .checked_add(read_amount(&data[..])?)
                    .ok_or(ERROR_AMOUNT)?;
            }
            Expect::Data(expected) => {
                if &data[..] != expected {
                    return Err(ERROR_DATA);
                }
            }
        }
        total_capacity = total_capacity
            .checked_add(load_cell_capacity(index, Source::Output).map_err(|_| ERROR_OUTPUT)?)
            .ok_or(ERROR_CAPACITY)?;
        matched += 1;
        if matched > 1 {
            return Err(ERROR_OUTPUT);
        }
    }

    if matched != 1 {
        return Err(ERROR_OUTPUT);
    }
    if let Expect::Amount(amount) = expect {
        if total_amount != amount {
            return Err(ERROR_AMOUNT);
        }
    }
    if total_capacity.saturating_add(MAX_FEE_SHANNONS) < input_capacity {
        return Err(ERROR_CAPACITY);
    }
    Ok(())
}

fn is_standard_lock(lock: &Script) -> bool {
    &lock.code_hash().raw_data()[..] == &SECP256K1_BLAKE160_CODE_HASH[..]
        && lock.hash_type().as_slice().first().copied() == Some(ScriptHashType::Type as u8)
        && lock.args().raw_data().len() == 20
}

fn verify_timeout(timeout_block: u64) -> Result<(), i8> {
    let mut checked = 0usize;
    for since in QueryIter::new(load_input_since, Source::GroupInput) {
        if since & SINCE_RELATIVE_FLAG != 0
            || since & SINCE_METRIC_MASK != 0
            || since & SINCE_VALUE_MASK < timeout_block
        {
            return Err(ERROR_TIMEOUT);
        }
        checked += 1;
    }
    if checked != 1 {
        return Err(ERROR_TIMEOUT);
    }
    Ok(())
}

pub fn release_digest(
    mode: &[u8],
    raw_args: &[u8],
    data: &[u8],
    type_hash: &[u8; 32],
) -> Result<[u8; 32], i8> {
    let args = EscrowArgs::parse(raw_args)?;
    let args_hash = blake2b_256(raw_args);
    let data_hash = blake2b_256(data);
    let mut message = MessageBuilder::new();
    message.push(MESSAGE_PREFIX)?;
    message.push(mode)?;
    message.push(b":")?;
    message.push_hex(args.deal_id)?;
    message.push(b":")?;
    message.push_hex(&args_hash)?;
    message.push(b":")?;
    message.push_hex(&data_hash)?;
    message.push(b":")?;
    message.push_hex(type_hash)?;
    message.push(b":")?;
    message.push(NETWORK)?;
    Ok(message.digest())
}

pub fn refund_digest(raw_args: &[u8]) -> Result<[u8; 32], i8> {
    let args = EscrowArgs::parse(raw_args)?;
    let args_hash = blake2b_256(raw_args);
    let mut message = MessageBuilder::new();
    message.push(MESSAGE_PREFIX)?;
    message.push(REFUND)?;
    message.push(b":")?;
    message.push_hex(args.deal_id)?;
    message.push(b":")?;
    message.push_hex(&args_hash)?;
    message.push(b":")?;
    message.push(NETWORK)?;
    Ok(message.digest())
}

struct MessageBuilder {
    buffer: [u8; MESSAGE_CAP],
    len: usize,
}

impl MessageBuilder {
    fn new() -> Self {
        let mut builder = Self {
            buffer: [0u8; MESSAGE_CAP],
            len: 0,
        };
        builder.buffer[..MESSAGE_DOMAIN.len()].copy_from_slice(MESSAGE_DOMAIN);
        builder.len = MESSAGE_DOMAIN.len();
        builder
    }

    fn push(&mut self, bytes: &[u8]) -> Result<(), i8> {
        let end = self.len.checked_add(bytes.len()).ok_or(ERROR_ARGS)?;
        if end > MESSAGE_CAP {
            return Err(ERROR_ARGS);
        }
        self.buffer[self.len..end].copy_from_slice(bytes);
        self.len = end;
        Ok(())
    }

    fn push_hex(&mut self, bytes: &[u8]) -> Result<(), i8> {
        let end = self.len.checked_add(bytes.len() * 2).ok_or(ERROR_ARGS)?;
        if end > MESSAGE_CAP {
            return Err(ERROR_ARGS);
        }
        for (index, byte) in bytes.iter().enumerate() {
            self.buffer[self.len + index * 2] = hex_digit(byte >> 4);
            self.buffer[self.len + index * 2 + 1] = hex_digit(byte & 0x0f);
        }
        self.len = end;
        Ok(())
    }

    fn digest(&self) -> [u8; 32] {
        blake2b_256(&self.buffer[..self.len])
    }
}

fn hex_digit(value: u8) -> u8 {
    if value < 10 {
        b'0' + value
    } else {
        b'a' + (value - 10)
    }
}

fn verify_signature(
    digest: &[u8; 32],
    encoded_signature: &[u8],
    expected_hash: &[u8],
) -> Result<(), i8> {
    if encoded_signature.len() != 65 || expected_hash.len() != 20 {
        return Err(ERROR_SIGNATURE);
    }
    let signature =
        Signature::from_slice(&encoded_signature[0..64]).map_err(|_| ERROR_SIGNATURE)?;
    let recovery_id = RecoveryId::try_from(encoded_signature[64]).map_err(|_| ERROR_SIGNATURE)?;
    let key = VerifyingKey::recover_from_prehash(digest, &signature, recovery_id)
        .map_err(|_| ERROR_SIGNATURE)?;
    let point = key.to_sec1_point(true);
    let hash = blake2b_256(point.as_bytes());
    if hash[0..20] != expected_hash[0..20] {
        return Err(ERROR_SIGNATURE);
    }
    Ok(())
}

fn read_amount(data: &[u8]) -> Result<u128, i8> {
    let bytes: [u8; 16] = data.try_into().map_err(|_| ERROR_AMOUNT)?;
    Ok(u128::from_le_bytes(bytes))
}
