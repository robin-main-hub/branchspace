#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

pub mod approvals;
pub mod board_mcp;
pub mod cli_agents;
pub mod context;
pub mod error;
pub mod extractors;
pub mod history;
pub mod json_canvas;
pub mod mcp_client;
pub mod models;
pub mod providers;
pub mod secrets;
pub mod security;
pub mod share;
pub mod storage;
pub mod sync;

pub fn init_crypto() {
    use std::sync::Once;
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn init_crypto_is_idempotent() {
        super::init_crypto();
        super::init_crypto();
    }
}
