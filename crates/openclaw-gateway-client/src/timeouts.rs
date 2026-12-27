use serde_json::Value;
use std::{collections::HashMap, sync::LazyLock, time::Duration};

fn parse(raw: &str) -> HashMap<String, u64> {
    let Ok(Value::Object(entries)) = serde_json::from_str(raw) else {
        return HashMap::new();
    };
    entries
        .into_iter()
        .filter_map(|(key, value)| {
            let ms = value.as_f64()?;
            (ms.fract() == 0.0 && (1.0..=2_147_000_000.0).contains(&ms)).then_some((key, ms as u64))
        })
        .collect()
}

static SETTINGS: LazyLock<HashMap<String, u64>> = LazyLock::new(|| {
    std::env::var("OPENCLAW_TIMEOUTS")
        .ok()
        .map_or_else(HashMap::new, |raw| parse(&raw))
});

#[must_use]
pub fn configured_timeout_ms(key: &str) -> Option<u64> {
    SETTINGS.get(key).copied()
}

#[must_use]
pub fn configured_timeout(key: &str) -> Option<Duration> {
    configured_timeout_ms(key).map(Duration::from_millis)
}

#[must_use]
pub fn operation_timeout(key: &str, default_ms: u64) -> Duration {
    configured_timeout(key).unwrap_or(Duration::from_millis(default_ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_bounded_integer_milliseconds_from_flat_objects() {
        let valid = parse(
            r#"{"a":1,"b":2147000000,"c":1e3,"d":3.0,"n":null,"zero":0,"negative":-1,"high":2147000001,"str":"10","bool":true,"frac":1.5,"nested":{"a":1}}"#,
        );
        assert_eq!(valid.len(), 4);
        assert_eq!(
            (valid["a"], valid["b"], valid["c"], valid["d"]),
            (1, 2_147_000_000, 1000, 3)
        );
        for invalid in ["not-json", "null", "[1]", "123"] {
            assert!(parse(invalid).is_empty());
        }
    }
}
