use serde::Serialize;

/// Every `#[tauri::command]` returns `Result<T, AppError>`. `AppError`
/// serializes as `{ "kind": "...", "message": "..." }` with a camelCase `kind`
/// discriminant, mirrored by the TypeScript `AppError` union in
/// `@local-brain/core`. The frontend branches on `kind`, never on message text.
///
/// Variants such as `Traversal`, `Auth`, and `Network` are kept here even when
/// not constructed by every native module so the Rust enum stays in exact
/// parity with the TypeScript `AppErrorKind` contract.
#[allow(dead_code)]
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AppError {
    /// Filesystem / IO failure.
    Io { message: String },
    /// A requested record or file does not exist.
    NotFound { message: String },
    /// A path escaped an allowed root (security guard).
    Traversal { message: String },
    /// An operation needs an open database but none is set.
    NoDatabase { message: String },
    /// Parse / validation failure.
    Parse { message: String },
    /// A provider rejected our credentials.
    Auth { message: String },
    /// A remote is unreachable (offline, DNS, timeout) — retryable.
    Network { message: String },
    /// Work was prepared against state that changed before it could be applied.
    Stale { message: String },
    /// Anything not covered above.
    Unknown { message: String },
}

pub type AppResult<T> = Result<T, AppError>;

#[allow(dead_code)]
impl AppError {
    pub fn io(message: impl Into<String>) -> Self {
        Self::Io {
            message: message.into(),
        }
    }
    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound {
            message: message.into(),
        }
    }
    pub fn traversal(message: impl Into<String>) -> Self {
        Self::Traversal {
            message: message.into(),
        }
    }
    pub fn no_database(message: impl Into<String>) -> Self {
        Self::NoDatabase {
            message: message.into(),
        }
    }
    pub fn parse(message: impl Into<String>) -> Self {
        Self::Parse {
            message: message.into(),
        }
    }
    /// Work was prepared against an active brain or source row that changed.
    pub fn stale(message: impl Into<String>) -> Self {
        Self::Stale {
            message: message.into(),
        }
    }
    pub fn unknown(message: impl Into<String>) -> Self {
        Self::Unknown {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let message = match self {
            AppError::Io { message }
            | AppError::NotFound { message }
            | AppError::Traversal { message }
            | AppError::NoDatabase { message }
            | AppError::Parse { message }
            | AppError::Auth { message }
            | AppError::Network { message }
            | AppError::Stale { message }
            | AppError::Unknown { message } => message,
        };
        write!(f, "{message}")
    }
}

impl std::error::Error for AppError {}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        AppError::io(err.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(err: serde_json::Error) -> Self {
        AppError::parse(err.to_string())
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(err: rusqlite::Error) -> Self {
        AppError::io(err.to_string())
    }
}

impl From<brain_schema::SchemaError> for AppError {
    fn from(err: brain_schema::SchemaError) -> Self {
        match err {
            brain_schema::SchemaError::Open(_) => AppError::no_database(err.to_string()),
            brain_schema::SchemaError::Pragma(_)
            | brain_schema::SchemaError::Migration(_)
            | brain_schema::SchemaError::VecRegistration(_) => AppError::io(err.to_string()),
        }
    }
}

impl From<brain_embed::EmbedError> for AppError {
    fn from(err: brain_embed::EmbedError) -> Self {
        match err {
            brain_embed::EmbedError::InvalidDimension { .. } => AppError::parse(err.to_string()),
            brain_embed::EmbedError::Stale(message) => AppError::stale(message),
            brain_embed::EmbedError::Sqlite(sql_err) => AppError::io(sql_err.to_string()),
            brain_embed::EmbedError::Model(message) | brain_embed::EmbedError::Io(message) => {
                AppError::io(message)
            }
            brain_embed::EmbedError::Unsupported(message) => AppError::unknown(message),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use brain_embed::EmbedError;
    use brain_schema::SchemaError;

    #[test]
    fn schema_error_maps_open_to_no_database_and_runtime_errors_to_io() {
        assert!(matches!(
            AppError::from(SchemaError::Open("missing".into())),
            AppError::NoDatabase { .. }
        ));
        assert!(matches!(
            AppError::from(SchemaError::Pragma("busy".into())),
            AppError::Io { .. }
        ));
        assert!(matches!(
            AppError::from(SchemaError::Migration("failed".into())),
            AppError::Io { .. }
        ));
        assert!(matches!(
            AppError::from(SchemaError::VecRegistration("vec0".into())),
            AppError::Io { .. }
        ));
    }

    #[test]
    fn embed_error_maps_to_expected_app_error_kinds() {
        assert!(matches!(
            AppError::from(EmbedError::InvalidDimension {
                chunk_id: "c1".into(),
                actual: 3,
                expected: brain_embed::VECTOR_DIM,
            }),
            AppError::Parse { .. }
        ));
        assert!(matches!(
            AppError::from(EmbedError::Stale("changed".into())),
            AppError::Stale { .. }
        ));
        assert!(matches!(
            AppError::from(EmbedError::Model("llama".into())),
            AppError::Io { .. }
        ));
        assert!(matches!(
            AppError::from(EmbedError::Io("cache".into())),
            AppError::Io { .. }
        ));
        assert!(matches!(
            AppError::from(EmbedError::Unsupported("intel mac".into())),
            AppError::Unknown { .. }
        ));
    }
}
