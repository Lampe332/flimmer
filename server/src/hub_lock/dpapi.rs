use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    },
};
use zeroize::{Zeroize, Zeroizing};

fn blob(data: &mut [u8]) -> CRYPT_INTEGER_BLOB {
    // Input sizes were validated before crossing the FFI boundary.
    CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_mut_ptr(),
    }
}

pub(super) fn unwrap_key(
    wrapped: &mut [u8],
    entropy: &mut [u8; 32],
) -> Option<Zeroizing<[u8; 32]>> {
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: the two input slices live for the entire synchronous invocation.
    // Only a successful call returns a LocalAlloc buffer owned by the caller.
    let ok = unsafe {
        CryptUnprotectData(
            &blob(wrapped),
            null_mut(),
            &blob(entropy),
            null(),
            null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return None;
    }
    let mut key = Zeroizing::new([0u8; 32]);
    // SAFETY: consume exactly the bytes DPAPI allocated, wipe even a wrong-sized
    // value and free its buffer once. Neither the pointer nor a slice escapes.
    unsafe {
        let bytes = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        if bytes.len() == key.len() {
            key.copy_from_slice(bytes);
        }
        bytes.zeroize();
        LocalFree(output.pbData.cast());
    }
    (output.cbData == 32).then_some(key)
}

pub(super) fn wrap_key(key: &mut [u8; 32], entropy: &mut [u8; 32]) -> Option<Vec<u8>> {
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    // SAFETY: DPAPI reads the borrowed inputs during this call only. Transfer
    // the encrypted blob to Rust storage and release the system allocation.
    unsafe {
        let ok = CryptProtectData(
            &blob(key),
            null(),
            &blob(entropy),
            null(),
            null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        );
        if ok == 0 || output.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Some(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hub_lock_dpapi_requires_correct_entropy() {
        let mut key = Zeroizing::new(rand::random::<[u8; 32]>());
        let mut entropy = Zeroizing::new(rand::random::<[u8; 32]>());
        let mut wrapped = wrap_key(&mut key, &mut entropy).unwrap();
        let result = unwrap_key(&mut wrapped, &mut entropy);
        assert!(result.as_deref() == Some(&*key));
        entropy[0] ^= 1;
        assert!(unwrap_key(&mut wrapped, &mut entropy).is_none());
    }
}
