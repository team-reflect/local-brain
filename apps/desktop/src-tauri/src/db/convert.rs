//! JSON <-> SQLite value conversion for the IPC bridge.
//!
//! Kysely compiles queries to `{ sql, params }` where params are JSON values;
//! Rust binds them to the statement and serializes result columns back to JSON.
//! Arrays and objects round-trip as JSON text so `json()`-valued columns work.

use rusqlite::types::{Value as SqlValue, ValueRef};
use serde_json::{Number, Value as JsonValue};

use crate::error::{AppError, AppResult};

/// Bind a JSON parameter to a SQLite value.
pub fn json_to_sql(value: &JsonValue) -> AppResult<SqlValue> {
    Ok(match value {
        JsonValue::Null => SqlValue::Null,
        JsonValue::Bool(flag) => SqlValue::Integer(i64::from(*flag)),
        JsonValue::Number(number) => {
            if let Some(int) = number.as_i64() {
                SqlValue::Integer(int)
            } else if number.is_u64() {
                return Err(AppError::parse(format!(
                    "integer parameter exceeds SQLite signed 64-bit range: {number}"
                )));
            } else if let Some(float) = number.as_f64() {
                if !float.is_finite() {
                    return Err(AppError::parse(format!(
                        "non-finite numeric parameter: {number}"
                    )));
                }
                SqlValue::Real(float)
            } else {
                return Err(AppError::parse(format!(
                    "unsupported numeric parameter: {number}"
                )));
            }
        }
        JsonValue::String(text) => SqlValue::Text(text.clone()),
        JsonValue::Array(_) | JsonValue::Object(_) => SqlValue::Text(serde_json::to_string(value)?),
    })
}

/// Serialize a SQLite result column to JSON for the IPC response.
pub fn sql_to_json(value: ValueRef<'_>) -> AppResult<JsonValue> {
    Ok(match value {
        ValueRef::Null => JsonValue::Null,
        ValueRef::Integer(int) => JsonValue::Number(Number::from(int)),
        ValueRef::Real(float) => {
            if !float.is_finite() {
                return Err(AppError::parse(format!(
                    "non-finite SQLite REAL value cannot be serialized to JSON: {float}"
                )));
            }
            let number = Number::from_f64(float).ok_or_else(|| {
                AppError::parse(format!(
                    "SQLite REAL value cannot be represented in JSON: {float}"
                ))
            })?;
            JsonValue::Number(number)
        }
        ValueRef::Text(bytes) => JsonValue::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => JsonValue::Array(
            bytes
                .iter()
                .map(|b| JsonValue::Number((*b).into()))
                .collect(),
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn json_to_sql_rejects_u64_above_i64_max() {
        let too_large = JsonValue::Number(Number::from(u64::MAX));
        let err = json_to_sql(&too_large).unwrap_err();
        assert!(matches!(err, AppError::Parse { .. }));

        let max_signed = JsonValue::Number(Number::from(i64::MAX));
        assert_eq!(
            json_to_sql(&max_signed).unwrap(),
            SqlValue::Integer(i64::MAX)
        );
    }

    #[test]
    fn sql_to_json_rejects_non_finite_floats() {
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let err = sql_to_json(ValueRef::Real(bad)).unwrap_err();
            assert!(
                matches!(err, AppError::Parse { .. }),
                "expected Parse for {bad}, got {err:?}"
            );
        }
        assert_eq!(sql_to_json(ValueRef::Real(1.5)).unwrap(), json!(1.5));
    }
}
