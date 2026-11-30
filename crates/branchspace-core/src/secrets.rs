use std::collections::HashMap;
use std::sync::RwLock;

use rand::RngCore;
use secrecy::{ExposeSecret, SecretString};

use crate::error::CoreError;

pub const KEYCHAIN_SERVICE: &str = "ai.branchspace.secrets";

pub use secrecy::ExposeSecret as SecretExpose;
pub use secrecy::SecretString as StoredSecret;

pub fn provider_account(id: &str) -> String {
    format!("provider:{id}")
}

pub fn mcp_env_account(id: &str) -> String {
    format!("mcp:{id}:env")
}

pub fn mcp_headers_account(id: &str) -> String {
    format!("mcp:{id}:headers")
}

pub fn sync_relay_token_account() -> &'static str {
    "sync:relay_token"
}

pub fn sync_local_relay_token_account() -> &'static str {
    "sync:local_relay_token"
}

pub fn generate_sync_token() -> SecretString {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    SecretString::from(hex::encode(bytes))
}

pub trait SecretStore: Send + Sync {
    fn get(&self, account: &str) -> Result<Option<SecretString>, CoreError>;
    fn set(&self, account: &str, value: SecretString) -> Result<(), CoreError>;
    fn delete(&self, account: &str) -> Result<(), CoreError>;
    fn has(&self, account: &str) -> Result<bool, CoreError>;
}

pub struct KeychainSecretStore;

impl KeychainSecretStore {
    pub fn new() -> Self {
        Self
    }
}

impl Default for KeychainSecretStore {
    fn default() -> Self {
        Self::new()
    }
}

impl SecretStore for KeychainSecretStore {
    fn get(&self, account: &str) -> Result<Option<SecretString>, CoreError> {
        let entry = keychain_entry(account)?;
        match entry.get_password() {
            Ok(password) => Ok(Some(SecretString::from(password))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(CoreError::SecretStoreError),
        }
    }

    fn set(&self, account: &str, value: SecretString) -> Result<(), CoreError> {
        let entry = keychain_entry(account)?;
        entry
            .set_password(value.expose_secret())
            .map_err(|_| CoreError::SecretStoreError)
    }

    fn delete(&self, account: &str) -> Result<(), CoreError> {
        let entry = keychain_entry(account)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(CoreError::SecretStoreError),
        }
    }

    fn has(&self, account: &str) -> Result<bool, CoreError> {
        Ok(self.get(account)?.is_some())
    }
}

fn keychain_entry(account: &str) -> Result<keyring::Entry, CoreError> {
    if account.is_empty() {
        return Err(CoreError::InvalidId);
    }
    keyring::Entry::new(KEYCHAIN_SERVICE, account).map_err(|_| CoreError::SecretStoreError)
}

#[derive(Default)]
pub struct MemorySecretStore {
    values: RwLock<HashMap<String, SecretString>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretStore for MemorySecretStore {
    fn get(&self, account: &str) -> Result<Option<SecretString>, CoreError> {
        let guard = self
            .values
            .read()
            .map_err(|_| CoreError::SecretStoreError)?;
        Ok(guard.get(account).cloned())
    }

    fn set(&self, account: &str, value: SecretString) -> Result<(), CoreError> {
        if account.is_empty() {
            return Err(CoreError::InvalidId);
        }
        let mut guard = self
            .values
            .write()
            .map_err(|_| CoreError::SecretStoreError)?;
        guard.insert(account.to_owned(), value);
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), CoreError> {
        let mut guard = self
            .values
            .write()
            .map_err(|_| CoreError::SecretStoreError)?;
        guard.remove(account);
        Ok(())
    }

    fn has(&self, account: &str) -> Result<bool, CoreError> {
        let guard = self
            .values
            .read()
            .map_err(|_| CoreError::SecretStoreError)?;
        Ok(guard.contains_key(account))
    }
}

pub fn known_secret_accounts(provider_ids: &[&str], mcp_ids: &[&str]) -> Vec<String> {
    let mut accounts = Vec::new();
    for id in provider_ids {
        accounts.push(provider_account(id));
    }
    for id in mcp_ids {
        accounts.push(mcp_env_account(id));
        accounts.push(mcp_headers_account(id));
    }
    accounts
}

pub fn collect_all_known_secrets(
    store: &dyn SecretStore,
    provider_ids: &[&str],
    mcp_ids: &[&str],
) -> Vec<String> {
    let mut secrets = Vec::new();
    for account in known_secret_accounts(provider_ids, mcp_ids) {
        let Ok(Some(secret)) = store.get(&account) else {
            continue;
        };
        let value = secret.expose_secret();
        if !value.is_empty() {
            secrets.push(value.to_owned());
        }
    }
    secrets
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::security::redact_secret;

    #[test]
    fn memory_store_roundtrip_and_redaction_accounts() {
        let store = MemorySecretStore::new();
        assert!(!store.has(&provider_account("openai")).unwrap());
        store
            .set(
                &provider_account("openai"),
                SecretString::from("sk-supersecretvalue"),
            )
            .unwrap();
        store
            .set(
                &mcp_env_account("local"),
                SecretString::from("env-secret-value"),
            )
            .unwrap();
        store
            .set(
                &mcp_headers_account("local"),
                SecretString::from("hdr-secret"),
            )
            .unwrap();
        assert!(store.has(&provider_account("openai")).unwrap());
        let loaded = store.get(&provider_account("openai")).unwrap().unwrap();
        assert_eq!(loaded.expose_secret(), "sk-supersecretvalue");
        let secrets = collect_all_known_secrets(&store, &["openai"], &["local"]);
        assert_eq!(secrets.len(), 3);
        let redacted = redact_secret(
            "key sk-supersecretvalue env-secret-value hdr-secret tail",
            &secrets.iter().map(String::as_str).collect::<Vec<_>>(),
        );
        assert_eq!(redacted, "key [REDACTED] [REDACTED] [REDACTED] tail");
        store.delete(&provider_account("openai")).unwrap();
        assert!(!store.has(&provider_account("openai")).unwrap());
        assert!(store.get("").is_err() || store.set("", SecretString::from("x")).is_err());
        assert!(store.set("", SecretString::from("x")).is_err());
    }

    #[test]
    fn account_names_match_the_keychain_contract() {
        assert_eq!(provider_account("abc"), "provider:abc");
        assert_eq!(mcp_env_account("srv"), "mcp:srv:env");
        assert_eq!(mcp_headers_account("srv"), "mcp:srv:headers");
        assert_eq!(KEYCHAIN_SERVICE, "ai.branchspace.secrets");
    }

    #[test]
    #[ignore = "requires macOS keychain"]
    fn keychain_roundtrip_ignored_by_default() {
        let store = KeychainSecretStore::new();
        let account = provider_account("branchspace-core-test");
        let _ = store.delete(&account);
        store
            .set(&account, SecretString::from("temporary-test-secret"))
            .unwrap();
        assert!(store.has(&account).unwrap());
        let value = store.get(&account).unwrap().unwrap();
        assert_eq!(value.expose_secret(), "temporary-test-secret");
        store.delete(&account).unwrap();
        assert!(!store.has(&account).unwrap());
    }
}
