/// Max nesting depth allowed in untrusted mesh JSON. Real envelopes are
/// shallow (2 wire levels, ~4 blob levels); 32 leaves generous headroom.
pub const MAX_JSON_DEPTH: usize = 32;

/// Cheap single-pass structural depth guard for untrusted JSON bytes.
/// serde_json's recursive parser blows the stack on ~500k nested `[`
/// (stack-overflow DoS on an unauthenticated endpoint), so reject bodies
/// whose `{`/`[` nesting exceeds `max_depth` before calling it.
/// `{`/`[` inside string literals are not counted (strings and backslash
/// escapes are tracked). Structural only — malformed JSON still fails in
/// serde afterwards.
pub fn json_depth_ok(bytes: &[u8], max_depth: usize) -> bool {
    let mut depth: usize = 0;
    let mut in_string = false;
    let mut escaped = false;
    for &b in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > max_depth {
                    return false;
                }
            }
            b'}' | b']' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::types::MeshEnvelopeWire;

    fn nested_open(n: usize) -> Vec<u8> {
        vec![b'['; n]
    }

    fn nested_pair(n: usize) -> Vec<u8> {
        let mut v = vec![b'['; n];
        v.extend(std::iter::repeat_n(b']', n));
        v
    }

    #[test]
    fn accepts_real_envelope_fixture() {
        let wire = MeshEnvelopeWire {
            blob: "eyJibG9iIjogMSJ9".into(),
            sig: "c2ln".into(),
        };
        let bytes = serde_json::to_vec(&wire).unwrap();
        assert!(json_depth_ok(&bytes, MAX_JSON_DEPTH));
    }

    #[test]
    fn accepts_depth_32() {
        assert!(json_depth_ok(&nested_pair(32), MAX_JSON_DEPTH));
    }

    #[test]
    fn rejects_depth_33() {
        assert!(!json_depth_ok(&nested_pair(33), MAX_JSON_DEPTH));
    }

    #[test]
    fn rejects_100k_open_brackets() {
        assert!(!json_depth_ok(&nested_open(100_000), MAX_JSON_DEPTH));
    }

    #[test]
    fn ignores_braces_inside_strings_and_escapes() {
        // One real level; the rest are `{`, `[`, `}` inside a string that
        // also contains an escaped quote — must not count toward depth.
        let bytes = br#"{"s": "\"{\"[}]\"", "t": 1}"#;
        assert!(json_depth_ok(bytes, MAX_JSON_DEPTH));
    }

    #[test]
    fn deep_nesting_inside_string_does_not_false_reject() {
        // 100k `[` inside a string literal: structural depth is 1.
        let mut bytes = b"\"".to_vec();
        bytes.extend(std::iter::repeat_n(b'[', 100_000));
        bytes.push(b'"');
        assert!(json_depth_ok(&bytes, MAX_JSON_DEPTH));
    }
}
