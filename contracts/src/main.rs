#![no_std]
#![no_main]

use ckb_std::{default_alloc, entry};
use vouch_escrow_lock::validate;

entry!(main);
default_alloc!();

fn main() -> i8 {
    match validate() {
        Ok(()) => 0,
        Err(code) => code,
    }
}
