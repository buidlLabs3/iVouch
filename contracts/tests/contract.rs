use ckb_testtool::ckb_types::{
    bytes::Bytes,
    core::{ScriptHashType, TransactionBuilder, TransactionView},
    packed::*,
    prelude::*,
};
use ckb_testtool::context::Context;
use k256::ecdsa::SigningKey;
use std::fs;
use std::path::PathBuf;
use vouch_escrow_lock::{
    refund_digest, release_digest, ARGS_LEN, ERROR_AMOUNT, ERROR_ARGS, ERROR_CAPACITY,
    ERROR_DATA, ERROR_LOCK, ERROR_OUTPUT, ERROR_SIGNATURE, ERROR_TIMEOUT, ERROR_TYPE,
    ERROR_VERSION, MAX_FEE_SHANNONS, RELEASE_PLATFORM, RELEASE_SELLER, VERSION,
};

const MAX_CYCLES: u64 = 40_000_000;
const INPUT_CAPACITY: u64 = 200 * 100_000_000;
const FEE: u64 = 1_000;
const TIMEOUT: u64 = 1_000;
const DEAL_ID: [u8; 12] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AMOUNT: u128 = 10_000_000_000;

const GOLDEN_ARGS: &str = "0100111111111111111111111111111111111111111122222222222222222222222222222222222222223333333333333333333333333333333333333333e803000000000000000102030405060708090a0b0000";
const GOLDEN_SELLER_DIGEST: &str =
    "ae3d18e75816850444f3e9d9824e0202d1df9c064c56c6c7afce625aeaf92939";
const GOLDEN_PLATFORM_DIGEST: &str =
    "b83748b0874443077566c77976d9ad47c3628733c0d3f8b85802dae428928097";
const GOLDEN_REFUND_DIGEST: &str =
    "6d68b0ff1b75b7d285133da6901a0f4854d11bc5c6a9f7d578514711b0391a2b";

fn contract_binary() -> Bytes {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target/riscv64imac-unknown-none-elf/release/vouch-escrow-lock");
    let bytes = fs::read(&path).unwrap_or_else(|error| {
        panic!(
            "read {}: {error}. Build the contract first: cargo build --target riscv64imac-unknown-none-elf --release --features onchain",
            path.display()
        )
    });
    Bytes::from(bytes)
}

fn key(byte: u8) -> SigningKey {
    SigningKey::from_slice(&[byte; 32]).expect("test key")
}

fn lock_args(signing_key: &SigningKey) -> [u8; 20] {
    let point = signing_key.verifying_key().to_sec1_point(true);
    let hash = ckb_testtool::ckb_hash::blake2b_256(point.as_bytes());
    let mut args = [0u8; 20];
    args.copy_from_slice(&hash[..20]);
    args
}

fn standard_lock(args: &[u8; 20]) -> Script {
    Script::new_builder()
        .code_hash(
            Byte32::from_slice(&hex(
                "9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
            ))
            .unwrap(),
        )
        .hash_type(ScriptHashType::Type.into())
        .args(Bytes::from(args.to_vec()).pack())
        .build()
}

fn hex(value: &str) -> Vec<u8> {
    (0..value.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&value[index..index + 2], 16).expect("hex"))
        .collect()
}

fn amount_data(amount: u128) -> Vec<u8> {
    amount.to_le_bytes().to_vec()
}

fn escrow_args(
    buyer: &[u8; 20],
    seller: &[u8; 20],
    platform: &[u8; 20],
    timeout: u64,
    deal_id: [u8; 12],
) -> Vec<u8> {
    let mut args = Vec::with_capacity(ARGS_LEN);
    args.push(VERSION);
    args.push(0);
    args.extend_from_slice(buyer);
    args.extend_from_slice(seller);
    args.extend_from_slice(platform);
    args.extend_from_slice(&timeout.to_le_bytes());
    args.extend_from_slice(&deal_id);
    args.push(0);
    args.push(0);
    args
}

struct Fixture {
    context: Context,
    escrow_dep: OutPoint,
    type_dep: OutPoint,
}

struct Accounts {
    buyer: SigningKey,
    seller: SigningKey,
    platform: SigningKey,
    args: Vec<u8>,
}

impl Fixture {
    fn new() -> Self {
        let mut context = Context::default();
        let escrow_dep = context.deploy_cell(contract_binary());
        let type_dep = context.deploy_cell(Bytes::from(
            &ckb_testtool::builtin::ALWAYS_SUCCESS[..],
        ));
        Self {
            context,
            escrow_dep,
            type_dep,
        }
    }

    fn escrow_script(&mut self, args: &[u8]) -> Script {
        self.context
            .build_script(&self.escrow_dep, Bytes::from(args.to_vec()))
            .expect("escrow script")
    }

    fn rusd_type(&mut self) -> Script {
        self.context
            .build_script(&self.type_dep, Bytes::from(vec![0xaa; 32]))
            .expect("type script")
    }

    fn fund(&mut self, args: &[u8], data: Vec<u8>, with_type: bool) -> (OutPoint, Script) {
        let lock = self.escrow_script(args);
        let type_script = self.rusd_type();
        let mut output = CellOutput::new_builder()
            .capacity(INPUT_CAPACITY.pack())
            .lock(lock);
        if with_type {
            output = output.type_(ScriptOpt::new_builder().set(Some(type_script.clone())).build());
        }
        let out_point = self
            .context
            .create_cell(output.build(), Bytes::from(data));
        (out_point, type_script)
    }

    fn tx(
        &self,
        input: OutPoint,
        since: u64,
        witness: Vec<u8>,
        outputs: Vec<(u64, Script, Option<Script>, Vec<u8>)>,
    ) -> TransactionView {
        let outputs_packed: Vec<CellOutput> = outputs
            .iter()
            .map(|(capacity, lock, type_script, _)| {
                CellOutput::new_builder()
                    .capacity(capacity.pack())
                    .lock(lock.clone())
                    .type_(ScriptOpt::new_builder().set(type_script.clone()).build())
                    .build()
            })
            .collect();
        let data_packed: Vec<Bytes> = outputs
            .iter()
            .map(|(_, _, _, data)| Bytes::from(data.clone()))
            .collect();
        let witness_args = WitnessArgs::new_builder()
            .lock(BytesOpt::new_builder().set(Some(witness.pack())).build())
            .build();
        TransactionBuilder::default()
            .cell_deps(
                vec![
                    CellDep::new_builder().out_point(self.escrow_dep.clone()).build(),
                    CellDep::new_builder().out_point(self.type_dep.clone()).build(),
                ]
                .pack(),
            )
            .inputs(
                vec![
                    CellInput::new_builder()
                        .previous_output(input)
                        .since(since.pack())
                        .build(),
                ]
                .pack(),
            )
            .outputs(outputs_packed.pack())
            .outputs_data(data_packed.pack())
            .witnesses(vec![witness_args.as_bytes()].pack())
            .build()
            .into()
    }
}

fn accounts(args: Vec<u8>) -> Accounts {
    Accounts {
        buyer: key(0x11),
        seller: key(0x22),
        platform: key(0x33),
        args,
    }
}

fn sign(signing_key: &SigningKey, digest: &[u8; 32]) -> Vec<u8> {
    let (signature, recovery_id) = signing_key.sign_prehash_recoverable(&digest[..]);
    let mut encoded = signature.to_bytes().to_vec();
    encoded.push(recovery_id.to_byte());
    encoded
}

fn script_hash(script: &Script) -> [u8; 32] {
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&ckb_testtool::ckb_hash::blake2b_256(script.as_slice()));
    hash
}

fn standard_accounts() -> Accounts {
    let buyer = lock_args(&key(0x11));
    let seller = lock_args(&key(0x22));
    let platform = lock_args(&key(0x33));
    let args = escrow_args(&buyer, &seller, &platform, TIMEOUT, DEAL_ID);
    accounts(args)
}

fn cycles(result: Result<u64, ckb_testtool::ckb_error::Error>) -> u64 {
    result.expect("transaction should verify")
}

fn assert_exit(result: Result<u64, ckb_testtool::ckb_error::Error>, expected: i8) {
    match result {
        Ok(cycles) => panic!("expected script exit code {expected}, transaction verified in {cycles} cycles"),
        Err(error) => {
            let text = error.to_string();
            let marker = format!("error code {expected} on page");
            assert!(
                text.contains(&marker),
                "expected script exit code {expected}, got: {text}"
            );
        }
    }
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[test]
fn golden_digests_match_backend_vectors() {
    let args = hex(GOLDEN_ARGS);
    assert_eq!(args.len(), ARGS_LEN);
    let data = amount_data(AMOUNT);
    let type_hash = [0xaa_u8; 32];

    assert_eq!(
        to_hex(&release_digest(RELEASE_SELLER, &args, &data, &type_hash).unwrap()),
        GOLDEN_SELLER_DIGEST
    );
    assert_eq!(
        to_hex(&release_digest(RELEASE_PLATFORM, &args, &data, &type_hash).unwrap()),
        GOLDEN_PLATFORM_DIGEST
    );
    assert_eq!(to_hex(&refund_digest(&args).unwrap()), GOLDEN_REFUND_DIGEST);
}

#[test]
fn timeout_refund_returns_the_exact_cell_to_the_buyer() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let buyer_lock = standard_lock(&lock_args(&accounts.buyer));
    let tx = fixture.tx(
        input,
        TIMEOUT,
        Vec::new(),
        vec![(
            INPUT_CAPACITY - FEE,
            buyer_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    println!("timeout refund cycles: {}", cycles(fixture.context.verify_tx(&tx, MAX_CYCLES)));
}

#[test]
fn timeout_refund_before_the_timeout_is_rejected() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let buyer_lock = standard_lock(&lock_args(&accounts.buyer));
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        Vec::new(),
        vec![(
            INPUT_CAPACITY - FEE,
            buyer_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_TIMEOUT);
}

#[test]
fn timeout_refund_rejects_a_relative_since() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let buyer_lock = standard_lock(&lock_args(&accounts.buyer));
    let tx = fixture.tx(
        input,
        (1u64 << 63) | TIMEOUT,
        Vec::new(),
        vec![(
            INPUT_CAPACITY - FEE,
            buyer_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_TIMEOUT);
}

#[test]
fn timeout_refund_cannot_be_redirected() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let seller_lock = standard_lock(&lock_args(&accounts.seller));
    let tx = fixture.tx(
        input,
        TIMEOUT,
        Vec::new(),
        vec![(
            INPUT_CAPACITY - FEE,
            seller_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_LOCK);
}

#[test]
fn timeout_refund_rescues_an_untagged_deposit() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, _) = fixture.fund(&accounts.args, Vec::new(), false);
    let buyer_lock = standard_lock(&lock_args(&accounts.buyer));
    let tx = fixture.tx(
        input,
        TIMEOUT,
        Vec::new(),
        vec![(INPUT_CAPACITY - FEE, buyer_lock, None, Vec::new())],
    );
    cycles(fixture.context.verify_tx(&tx, MAX_CYCLES));
}

#[test]
fn arbiter_refund_is_immediate_and_goes_to_the_buyer() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let digest = refund_digest(&accounts.args).unwrap();
    let witness = sign(&accounts.platform, &digest);
    let buyer_lock = standard_lock(&lock_args(&accounts.buyer));
    let tx = fixture.tx(
        input,
        0,
        witness,
        vec![(
            INPUT_CAPACITY - FEE,
            buyer_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    cycles(fixture.context.verify_tx(&tx, MAX_CYCLES));
}

#[test]
fn arbiter_refund_rejects_a_seller_signature() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let digest = refund_digest(&accounts.args).unwrap();
    let witness = sign(&accounts.seller, &digest);
    let buyer_lock = standard_lock(&lock_args(&accounts.buyer));
    let tx = fixture.tx(
        input,
        0,
        witness,
        vec![(
            INPUT_CAPACITY - FEE,
            buyer_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_SIGNATURE);
}

#[test]
fn arbiter_refund_requires_the_exact_data() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let digest = refund_digest(&accounts.args).unwrap();
    let witness = sign(&accounts.platform, &digest);
    let buyer_lock = standard_lock(&lock_args(&accounts.buyer));
    let tx = fixture.tx(
        input,
        0,
        witness,
        vec![(
            INPUT_CAPACITY - FEE,
            buyer_lock,
            Some(type_script),
            amount_data(AMOUNT - 1),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_DATA);
}

#[test]
fn release_with_the_seller_pays_the_seller_directly() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let type_hash = script_hash(&type_script);
    let digest = release_digest(RELEASE_SELLER, &accounts.args, &amount_data(AMOUNT), &type_hash)
        .unwrap();
    let mut witness = sign(&accounts.buyer, &digest);
    witness.extend_from_slice(&sign(&accounts.seller, &digest));
    let seller_lock = standard_lock(&lock_args(&accounts.seller));
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        witness,
        vec![(
            INPUT_CAPACITY - FEE,
            seller_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    println!("release cycles: {}", cycles(fixture.context.verify_tx(&tx, MAX_CYCLES)));
}

#[test]
fn release_with_the_platform_pays_the_platform() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let type_hash = script_hash(&type_script);
    let digest =
        release_digest(RELEASE_PLATFORM, &accounts.args, &amount_data(AMOUNT), &type_hash).unwrap();
    let mut witness = sign(&accounts.buyer, &digest);
    witness.extend_from_slice(&sign(&accounts.platform, &digest));
    let platform_lock = standard_lock(&lock_args(&accounts.platform));
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        witness,
        vec![(
            INPUT_CAPACITY - FEE,
            platform_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    cycles(fixture.context.verify_tx(&tx, MAX_CYCLES));
}

#[test]
fn release_rejects_a_mixed_mode_signature_pair() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let type_hash = script_hash(&type_script);
    let seller_digest =
        release_digest(RELEASE_SELLER, &accounts.args, &amount_data(AMOUNT), &type_hash).unwrap();
    let platform_digest =
        release_digest(RELEASE_PLATFORM, &accounts.args, &amount_data(AMOUNT), &type_hash).unwrap();
    let mut witness = sign(&accounts.buyer, &seller_digest);
    witness.extend_from_slice(&sign(&accounts.platform, &platform_digest));
    let seller_lock = standard_lock(&lock_args(&accounts.seller));
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        witness,
        vec![(
            INPUT_CAPACITY - FEE,
            seller_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_SIGNATURE);
}

#[test]
fn release_rejects_a_changed_amount() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let type_hash = script_hash(&type_script);
    let digest = release_digest(RELEASE_SELLER, &accounts.args, &amount_data(AMOUNT), &type_hash)
        .unwrap();
    let mut witness = sign(&accounts.buyer, &digest);
    witness.extend_from_slice(&sign(&accounts.seller, &digest));
    let seller_lock = standard_lock(&lock_args(&accounts.seller));
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        witness,
        vec![(
            INPUT_CAPACITY - FEE,
            seller_lock,
            Some(type_script),
            amount_data(AMOUNT + 1),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_AMOUNT);
}

#[test]
fn release_rejects_a_capacity_skim() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let type_hash = script_hash(&type_script);
    let digest = release_digest(RELEASE_SELLER, &accounts.args, &amount_data(AMOUNT), &type_hash)
        .unwrap();
    let mut witness = sign(&accounts.buyer, &digest);
    witness.extend_from_slice(&sign(&accounts.seller, &digest));
    let seller_lock = standard_lock(&lock_args(&accounts.seller));
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        witness,
        vec![(
            INPUT_CAPACITY - MAX_FEE_SHANNONS - 1,
            seller_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_CAPACITY);
}

#[test]
fn release_rejects_a_split_output() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let type_hash = script_hash(&type_script);
    let digest = release_digest(RELEASE_SELLER, &accounts.args, &amount_data(AMOUNT), &type_hash)
        .unwrap();
    let mut witness = sign(&accounts.buyer, &digest);
    witness.extend_from_slice(&sign(&accounts.seller, &digest));
    let seller_lock = standard_lock(&lock_args(&accounts.seller));
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        witness,
        vec![
            (
                (INPUT_CAPACITY - FEE) / 2,
                seller_lock.clone(),
                Some(type_script.clone()),
                amount_data(AMOUNT / 2),
            ),
            (
                (INPUT_CAPACITY - FEE) / 2,
                seller_lock,
                Some(type_script),
                amount_data(AMOUNT / 2),
            ),
        ],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_OUTPUT);
}

#[test]
fn release_requires_a_typed_input() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), false);
    let type_hash = script_hash(&type_script);
    let digest = release_digest(RELEASE_SELLER, &accounts.args, &amount_data(AMOUNT), &type_hash)
        .unwrap();
    let mut witness = sign(&accounts.buyer, &digest);
    witness.extend_from_slice(&sign(&accounts.seller, &digest));
    let seller_lock = standard_lock(&lock_args(&accounts.seller));
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        witness,
        vec![(INPUT_CAPACITY - FEE, seller_lock, None, amount_data(AMOUNT))],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_TYPE);
}

#[test]
fn release_rejects_a_non_standard_destination_lock() {
    let mut fixture = Fixture::new();
    let accounts = standard_accounts();
    let (input, type_script) = fixture.fund(&accounts.args, amount_data(AMOUNT), true);
    let type_hash = script_hash(&type_script);
    let digest = release_digest(RELEASE_SELLER, &accounts.args, &amount_data(AMOUNT), &type_hash)
        .unwrap();
    let mut witness = sign(&accounts.buyer, &digest);
    witness.extend_from_slice(&sign(&accounts.seller, &digest));
    let escrow_lock = fixture.escrow_script(&accounts.args);
    let tx = fixture.tx(
        input,
        TIMEOUT - 1,
        witness,
        vec![(
            INPUT_CAPACITY - FEE,
            escrow_lock,
            Some(type_script),
            amount_data(AMOUNT),
        )],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_LOCK);
}

#[test]
fn bad_version_is_rejected() {
    let mut fixture = Fixture::new();
    let mut args = standard_accounts().args;
    args[0] = 2;
    let (input, type_script) = fixture.fund(&args, amount_data(AMOUNT), true);
    let buyer_lock = standard_lock(&lock_args(&key(0x11)));
    let tx = fixture.tx(
        input,
        TIMEOUT,
        Vec::new(),
        vec![(INPUT_CAPACITY - FEE, buyer_lock, Some(type_script), amount_data(AMOUNT))],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_VERSION);
}

#[test]
fn duplicate_participants_are_rejected() {
    let mut fixture = Fixture::new();
    let buyer = lock_args(&key(0x11));
    let mut args = escrow_args(&buyer, &buyer, &lock_args(&key(0x33)), TIMEOUT, DEAL_ID);
    args[22..42].copy_from_slice(&buyer);
    let (input, type_script) = fixture.fund(&args, amount_data(AMOUNT), true);
    let buyer_lock = standard_lock(&buyer);
    let tx = fixture.tx(
        input,
        TIMEOUT,
        Vec::new(),
        vec![(INPUT_CAPACITY - FEE, buyer_lock, Some(type_script), amount_data(AMOUNT))],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_ARGS);
}

#[test]
fn an_unrepresentable_timeout_is_rejected() {
    let mut fixture = Fixture::new();
    let args = escrow_args(
        &lock_args(&key(0x11)),
        &lock_args(&key(0x22)),
        &lock_args(&key(0x33)),
        1u64 << 56,
        DEAL_ID,
    );
    let (input, type_script) = fixture.fund(&args, amount_data(AMOUNT), true);
    let buyer_lock = standard_lock(&lock_args(&key(0x11)));
    let tx = fixture.tx(
        input,
        TIMEOUT,
        Vec::new(),
        vec![(INPUT_CAPACITY - FEE, buyer_lock, Some(type_script), amount_data(AMOUNT))],
    );
    assert_exit(fixture.context.verify_tx(&tx, MAX_CYCLES), ERROR_TIMEOUT);
}
