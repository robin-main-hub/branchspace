use serde::{Deserialize, Serialize};
use thiserror::Error;
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error, TS)]
#[serde(
    tag = "code",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum CoreError {
    #[error("invalid id")]
    InvalidId,
    #[error("invalid input")]
    InvalidInput,
    #[error("path violation")]
    PathViolation,
    #[error("revision conflict: expected {expected}, found {actual}")]
    RevisionConflict { expected: u32, actual: u32 },
    #[error("bridge unavailable")]
    BridgeUnavailable,
    #[error("approval mismatch")]
    ApprovalMismatch,
    #[error("ssrf blocked")]
    SsrfBlocked,
    #[error("secret store error")]
    SecretStoreError,
    #[error("provider error")]
    ProviderError,
    #[error("process error")]
    ProcessError,
    #[error("io error")]
    IoError,
    #[error("serialization error")]
    SerializationError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct CoreErrorPayload {
    pub code: String,
    pub message: String,
}

impl CoreError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidId => "invalidId",
            Self::InvalidInput => "invalidInput",
            Self::PathViolation => "pathViolation",
            Self::RevisionConflict { .. } => "revisionConflict",
            Self::BridgeUnavailable => "bridgeUnavailable",
            Self::ApprovalMismatch => "approvalMismatch",
            Self::SsrfBlocked => "ssrfBlocked",
            Self::SecretStoreError => "secretStoreError",
            Self::ProviderError => "providerError",
            Self::ProcessError => "processError",
            Self::IoError => "ioError",
            Self::SerializationError => "serializationError",
        }
    }

    pub fn payload(&self) -> CoreErrorPayload {
        CoreErrorPayload {
            code: self.code().to_owned(),
            message: self.to_string(),
        }
    }
}
