//! The space key, the sync code that spells it, and the keys derived from it
//! (PROTOCOL.md section 9.1).

use std::fmt;

use hkdf::Hkdf;
use sha2::{Digest, Sha256};

use crate::remote::keys::{b64u, b64u_decode, random_bytes, Keypair, LinkKey};

const PREFIX: &str = "ymux-sync-v1";
const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// 128 bits of key and 12 of checksum, five to a character.
const CODE_CHARS: usize = 28;

/// The 16 bytes everything else comes from. Never printed.
#[derive(Clone, PartialEq, Eq)]
pub struct SpaceKey([u8; 16]);

impl fmt::Debug for SpaceKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SpaceKey(<redacted>)")
    }
}

fn check_bits(sk: &[u8; 16]) -> u16 {
    let d = Sha256::new()
        .chain_update(format!("{PREFIX}|code|"))
        .chain_update(sk)
        .finalize();
    u16::from_be_bytes([d[0], d[1]]) >> 4
}

impl SpaceKey {
    pub fn generate() -> Self {
        let mut sk = [0u8; 16];
        sk.copy_from_slice(&random_bytes(16));
        Self(sk)
    }

    /// From the secrets-store spelling.
    pub fn from_secret(s: &str) -> Option<Self> {
        b64u_decode(s.trim())?.try_into().ok().map(Self)
    }

    /// What goes into the secrets store.
    pub fn secret(&self) -> String {
        b64u(&self.0)
    }

    /// The sync code, as shown: seven groups of four.
    pub fn code(&self) -> String {
        let key = u128::from_be_bytes(self.0);
        let check = check_bits(&self.0);
        // 140 bits: `high` is the first 12, `low` the other 128.
        let high = key >> 116;
        let low = (key << 12) | u128::from(check);
        let mut out = String::new();
        for i in 0..CODE_CHARS {
            let shift = 5 * (CODE_CHARS - 1 - i);
            let v = if shift >= 128 {
                high >> (shift - 128)
            } else if shift == 0 {
                low
            } else {
                (low >> shift) | (high << (128 - shift))
            };
            if i > 0 && i % 4 == 0 {
                out.push('-');
            }
            out.push(char::from(ALPHABET[(v & 31) as usize]));
        }
        out
    }

    /// Reads a typed code; `None` for a wrong length, character or checksum.
    pub fn from_code(code: &str) -> Option<Self> {
        let (mut high, mut low, mut n) = (0u128, 0u128, 0usize);
        for c in code.chars().filter(|c| !c.is_whitespace() && *c != '-') {
            let c = match c.to_ascii_uppercase() {
                'O' => '0',
                'I' | 'L' => '1',
                c => c,
            };
            let v = ALPHABET.iter().position(|&a| char::from(a) == c)? as u128;
            n += 1;
            if n > CODE_CHARS {
                return None;
            }
            high = (high << 5) | (low >> 123);
            low = (low << 5) | v;
        }
        if n != CODE_CHARS {
            return None;
        }
        let sk = ((high << 116) | (low >> 12)).to_be_bytes();
        (check_bits(&sk) == (low & 0xfff) as u16).then_some(Self(sk))
    }

    fn derive(&self, info: &str) -> [u8; 32] {
        let mut out = [0u8; 32];
        Hkdf::<Sha256>::new(Some(PREFIX.as_bytes()), &self.0)
            .expand(info.as_bytes(), &mut out)
            .expect("32 bytes is a valid HKDF length");
        out
    }

    /// The signing key every PC of the space shares.
    pub fn write_key(&self) -> Keypair {
        (0u32..)
            .find_map(|n| Keypair::from_b64u(&b64u(&self.derive(&format!("write|{n}")))))
            .expect("almost every 32 bytes are a P-256 scalar")
    }

    /// The AES-256-GCM key of epoch `e`.
    pub fn read_key(&self, e: u32) -> LinkKey {
        LinkKey::from_b64u(&b64u(&self.derive(&format!("read|{e}")))).expect("32 bytes")
    }
}

/// The space id that belongs to a write key's public key `vk`.
pub fn space_id(vk: &str) -> String {
    Sha256::digest(format!("{PREFIX}|space|{vk}"))
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// What `enter` signs.
pub fn enter_string(space: &str, desktop_id: &str, origin: &str, nonce: &str) -> String {
    format!("{PREFIX}|enter|{space}|{desktop_id}|{origin}|{nonce}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_round_trips_and_forgives_typing_but_not_mistakes() {
        for sk in [[0u8; 16], [0xff; 16], *b"0123456789abcdef"] {
            let key = SpaceKey(sk);
            let code = key.code();
            assert_eq!(code.len(), 28 + 6);
            assert_eq!(SpaceKey::from_code(&code), Some(key.clone()));
            let sloppy = code
                .to_lowercase()
                .replace('-', " ")
                .replace('0', "o")
                .replace('1', "l");
            assert_eq!(SpaceKey::from_code(&sloppy), Some(key.clone()));
            let last = if code.ends_with('2') { "3" } else { "2" };
            let wrong = format!("{}{last}", &code[..code.len() - 1]);
            for bad in [&wrong, &code[1..], &format!("{code}0"), "U"] {
                assert_eq!(SpaceKey::from_code(bad), None, "{bad}");
            }
        }
        let key = SpaceKey::generate();
        assert_eq!(SpaceKey::from_secret(&key.secret()), Some(key.clone()));
        assert_eq!(format!("{key:?}"), "SpaceKey(<redacted>)");
    }
}
