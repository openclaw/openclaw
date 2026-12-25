use libcrux_ml_dsa::ml_dsa_87::{
    portable, MLDSA87Signature, MLDSA87SigningKey, MLDSA87VerificationKey,
};

#[link(wasm_import_module = "io")]
extern "C" {
    fn read(slot: u32, destination: *mut u8, length: usize);
    fn write(slot: u32, source: *const u8, length: usize);
}

fn input<const N: usize>(slot: u32) -> [u8; N] {
    let mut bytes = [0; N];
    unsafe { read(slot, bytes.as_mut_ptr(), N) };
    bytes
}

fn message(length: usize) -> Vec<u8> {
    let mut bytes = vec![0; length];
    unsafe { read(0, bytes.as_mut_ptr(), length) };
    bytes
}

fn output(slot: u32, bytes: &[u8]) {
    unsafe { write(slot, bytes.as_ptr(), bytes.len()) };
}

#[no_mangle]
pub extern "C" fn keygen() {
    let mut sk = [0; 4896];
    let mut pk = [0; 2592];
    portable::generate_key_pair_mut(input(0), &mut sk, &mut pk);
    output(0, &pk);
    output(1, &sk);
}

#[no_mangle]
pub extern "C" fn sign(length: usize) {
    let key = MLDSA87SigningKey::new(input(1));
    let signature =
        portable::sign(&key, &message(length), &[], input(2)).expect("ML-DSA signing failed");
    output(0, signature.as_slice());
}

#[no_mangle]
pub extern "C" fn verify(length: usize) -> bool {
    let key = MLDSA87VerificationKey::new(input(1));
    let signature = MLDSA87Signature::new(input(2));
    portable::verify(&key, &message(length), &[], &signature).is_ok()
}
