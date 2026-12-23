// Types not yet used by the handler — will be wired up in a next step
#![allow(dead_code)]

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

fn default_room() -> String {
    "main".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OuterEnvelope {
    pub peer: String,
    /// Optional sub-channel (plan 17). Absent in legacy frames → "main".
    #[serde(default = "default_room")]
    pub room: String,
    pub ct: String, // base64 — never decoded here
}

/// Name of the env var that overrides the outer envelope cap (integer in MiB).
pub const MAX_CT_ENV: &str = "RELAY_MAX_CT_MIB";

/// Default cap: 4 MiB of base64-decoded payload. Historically it was a fixed
/// 1 MiB, but images go through double base64 (inner `data` + outer `ct` ≈
/// 1.333× the raw JPEG), so 1 MiB silently dropped any image above ~768 KB
/// and left the app stuck on "sending…". 4 MiB covers the app's compression
/// ceiling (~1.5 MB, ~2 MB estimated) with room to spare.
pub const DEFAULT_MAX_CT_MIB: usize = 4;

/// Effective outer envelope cap, in bytes. Read **once** from
/// [`MAX_CT_ENV`] (value in MiB) on first call and memoized. Missing or
/// invalid value (non-integer, zero, empty) falls back to the 4 MiB default —
/// **never** panics (relay convention: zero `unwrap`/`expect` in prod).
pub fn max_ct_bytes() -> usize {
    static MAX_CT_BYTES: OnceLock<usize> = OnceLock::new();
    *MAX_CT_BYTES.get_or_init(|| {
        let mib = std::env::var(MAX_CT_ENV)
            .ok()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .filter(|&n| n > 0)
            .unwrap_or(DEFAULT_MAX_CT_MIB);
        mib * 1024 * 1024
    })
}

#[derive(Debug, thiserror::Error)]
pub enum ParseError {
    #[error("invalid json: {0}")]
    InvalidJson(#[from] serde_json::Error),
    #[error("payload too large: {0} bytes (max {1})")]
    TooLarge(usize, usize),
}

/// Parseia uma linha JSONL no outer envelope e valida o tamanho de `ct`
/// contra o teto configurado ([`max_ct_bytes`]). Nunca decodifica o conteúdo
/// de `ct` — apenas mede o comprimento da string base64 para estimar o tamanho
/// do payload (3/4 do len base64).
pub fn parse_line(line: &str) -> Result<OuterEnvelope, ParseError> {
    parse_line_with_max(line, max_ct_bytes())
}

/// Núcleo testável de [`parse_line`] com o teto injetado, para que os testes
/// exerçam o limite sem mexer na env var global (evita corrida entre testes
/// paralelos e o `OnceLock` memoizado).
fn parse_line_with_max(line: &str, max_ct_bytes: usize) -> Result<OuterEnvelope, ParseError> {
    let env: OuterEnvelope = serde_json::from_str(line)?;
    let estimated = env.ct.len() * 3 / 4;
    if estimated > max_ct_bytes {
        return Err(ParseError::TooLarge(estimated, max_ct_bytes));
    }
    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_minimal_envelope() {
        let line = r#"{"peer":"abc","ct":"AAA="}"#;
        let env = parse_line(line).unwrap();
        assert_eq!(env.peer, "abc");
        assert_eq!(env.room, "main"); // defaults to "main" when absent
        assert_eq!(env.ct, "AAA=");
    }

    #[test]
    fn parses_envelope_with_room() {
        let line = r#"{"peer":"abc","room":"aB12CD34eF56","ct":"AAA="}"#;
        let env = parse_line(line).unwrap();
        assert_eq!(env.room, "aB12CD34eF56");
    }

    #[test]
    fn rejects_too_large() {
        // 12 MiB de "A" → estimativa 9 MiB, acima do default de 4 MiB.
        // (Antes era 2 MiB → 1,5 MiB estimado, que agora PASSARIA no default.)
        let big = "A".repeat(12 * 1024 * 1024);
        let line = format!(r#"{{"peer":"abc","ct":"{}"}}"#, big);
        assert!(matches!(parse_line(&line), Err(ParseError::TooLarge(..))));
    }

    #[test]
    fn accepts_two_mb_payload_under_default() {
        // Regression for the image bug: 3 MiB of base64 → ~2.25 MiB estimated.
        // Under the old 1 MiB cap this was silently dropped (app stuck on
        // "sending…"); under the current 4 MiB default it must pass.
        let img = "A".repeat(3 * 1024 * 1024);
        let line = format!(r#"{{"peer":"abc","ct":"{}"}}"#, img);
        let env = parse_line(&line).expect("≈2 MB payload must pass under 4 MiB default");
        assert_eq!(env.peer, "abc");
    }

    #[test]
    fn default_max_ct_bytes_is_four_mib() {
        // Without RELAY_MAX_CT_MIB in the test environment, the effective cap is 4 MiB.
        assert_eq!(max_ct_bytes(), DEFAULT_MAX_CT_MIB * 1024 * 1024);
        assert_eq!(max_ct_bytes(), 4 * 1024 * 1024);
    }

    #[test]
    fn injected_max_overrides_limit() {
        // Override testable via core with an injected cap — without touching
        // the global env (avoids racing the memoized OnceLock / parallel tests).
        // ~2.25 MiB estimated: rejected by a 1 MiB cap, accepted by 4 MiB.
        let payload = "A".repeat(3 * 1024 * 1024);
        let line = format!(r#"{{"peer":"abc","ct":"{}"}}"#, payload);

        assert!(matches!(
            parse_line_with_max(&line, 1024 * 1024),
            Err(ParseError::TooLarge(..))
        ));
        assert!(parse_line_with_max(&line, 4 * 1024 * 1024).is_ok());
    }

    #[test]
    fn rejects_invalid_json() {
        assert!(matches!(
            parse_line("not json at all"),
            Err(ParseError::InvalidJson(_))
        ));
    }
}
