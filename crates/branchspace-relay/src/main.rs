#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;

use rand::RngCore;
use secrecy::SecretString;

use branchspace_relay::{start_relay, RelayConfig};

fn main() -> ExitCode {
    let mut bind = "127.0.0.1:47840".to_owned();
    let mut data_dir = default_data_dir();
    let mut public_url = None;
    let mut token_file = None;
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--bind" => {
                let Some(value) = args.next() else {
                    eprintln!("missing value for --bind");
                    return ExitCode::from(2);
                };
                bind = value;
            }
            "--data-dir" => {
                let Some(value) = args.next() else {
                    eprintln!("missing value for --data-dir");
                    return ExitCode::from(2);
                };
                data_dir = PathBuf::from(value);
            }
            "--public-url" => {
                let Some(value) = args.next() else {
                    eprintln!("missing value for --public-url");
                    return ExitCode::from(2);
                };
                public_url = Some(value);
            }
            "--token-file" => {
                let Some(value) = args.next() else {
                    eprintln!("missing value for --token-file");
                    return ExitCode::from(2);
                };
                token_file = Some(PathBuf::from(value));
            }
            "--help" | "-h" => {
                println!(
                    "branchspace-relay [--bind ADDR] [--data-dir PATH] [--public-url URL] [--token-file PATH]"
                );
                return ExitCode::SUCCESS;
            }
            _ => {
                eprintln!("unknown argument");
                return ExitCode::from(2);
            }
        }
    }
    let Ok(bind_addr) = bind.parse::<SocketAddr>() else {
        eprintln!("invalid --bind address");
        return ExitCode::from(2);
    };
    if token_file.is_none() {
        if let Some(value) = env::var_os("BRANCHSPACE_RELAY_TOKEN_FILE") {
            if !value.is_empty() {
                token_file = Some(PathBuf::from(value));
            }
        }
    }
    let token = if let Some(path) = token_file {
        let env_token = env::var("BRANCHSPACE_RELAY_TOKEN").ok();
        match materialize_token(&path, env_token.as_deref()) {
            Ok(material) => {
                if material.origin == TokenOrigin::Generated {
                    eprintln!("{}", generated_token_file_notice(&path));
                }
                material.token
            }
            Err(err) => {
                if err.kind() == std::io::ErrorKind::InvalidInput {
                    eprintln!("branchspace-relay: refusing symlink token file");
                } else {
                    eprintln!("failed to read relay token file");
                }
                return ExitCode::from(1);
            }
        }
    } else {
        match env::var("BRANCHSPACE_RELAY_TOKEN") {
            Ok(value) if !value.is_empty() => value,
            _ => {
                let generated = generate_token();
                println!("BranchSpace relay token (shown once; it will not be printed again):");
                println!("{generated}");
                generated
            }
        }
    };
    let config = RelayConfig {
        data_dir,
        bind_addr,
        auth_token: SecretString::from(token),
        public_base_url: public_url,
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(_) => {
            eprintln!("failed to start runtime");
            return ExitCode::from(1);
        }
    };
    let code = runtime.block_on(async move {
        let handle = match start_relay(config).await {
            Ok(handle) => handle,
            Err(_) => {
                eprintln!("relay failed to start");
                return 1;
            }
        };
        println!("BranchSpace relay listening on http://{}", handle.addr);
        if let Some(ip) = branchspace_relay::detect_tailscale_ipv4() {
            println!("Tailscale URL: http://{ip}:{}", handle.addr.port());
        }
        let _ = tokio::signal::ctrl_c().await;
        drop(handle);
        0
    });
    ExitCode::from(code)
}

fn default_data_dir() -> PathBuf {
    match env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")) {
        Some(home) => PathBuf::from(home).join("BranchSpaceRelayData"),
        None => PathBuf::from("BranchSpaceRelayData"),
    }
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokenOrigin {
    Reused,
    PersistedEnv,
    Generated,
}

struct TokenMaterial {
    token: String,
    origin: TokenOrigin,
}

fn materialize_token(
    path: &std::path::Path,
    env_token: Option<&str>,
) -> Result<TokenMaterial, std::io::Error> {
    ensure_token_file_not_symlink(path)?;
    if let Some(existing) = read_token_file(path)? {
        return Ok(TokenMaterial {
            token: existing,
            origin: TokenOrigin::Reused,
        });
    }
    if let Some(env_token) = env_token.map(str::trim).filter(|token| !token.is_empty()) {
        write_private_token(path, env_token)?;
        return Ok(TokenMaterial {
            token: env_token.to_owned(),
            origin: TokenOrigin::PersistedEnv,
        });
    }
    let generated = generate_token();
    write_private_token(path, &generated)?;
    Ok(TokenMaterial {
        token: generated,
        origin: TokenOrigin::Generated,
    })
}

fn read_token_file(path: &std::path::Path) -> Result<Option<String>, std::io::Error> {
    ensure_token_file_not_symlink(path)?;
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.to_owned()))
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn write_private_token(path: &std::path::Path, token: &str) -> Result<(), std::io::Error> {
    ensure_token_file_not_symlink(path)?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(std::path::Path::new("."));
    std::fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".relay-token-{}.tmp", generate_token()));
    let write_result = (|| -> Result<(), std::io::Error> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        use std::io::Write;
        file.write_all(token.as_bytes())?;
        file.sync_all()?;
        drop(file);
        ensure_token_file_not_symlink(path)?;
        std::fs::rename(&temp, path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    })();
    if write_result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    write_result
}

fn ensure_token_file_not_symlink(path: &std::path::Path) -> Result<(), std::io::Error> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "refusing symlink token file",
        )),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn generated_token_file_notice(path: &std::path::Path) -> String {
    format!(
        "branchspace-relay: generated token file at {} (mode 0600)",
        path.display()
    )
}

#[cfg(test)]
mod tests {
    use super::{materialize_token, TokenOrigin};

    #[test]
    fn token_file_reuses_existing_secret_and_keeps_mode_0600() {
        let root = std::env::temp_dir().join(format!(
            "branchspace-relay-token-{}",
            super::generate_token()
        ));
        std::fs::create_dir_all(&root).expect("dir");
        let path = root.join("relay.token");
        let created = materialize_token(&path, None).expect("create");
        assert_eq!(created.origin, TokenOrigin::Generated);
        assert!(!created.token.is_empty());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).expect("meta").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let reused = materialize_token(&path, Some("should-not-replace")).expect("reuse");
        assert_eq!(reused.origin, TokenOrigin::Reused);
        assert_eq!(reused.token, created.token);
        let env_path = root.join("from-env.token");
        let persisted = materialize_token(&env_path, Some("env-token")).expect("persist");
        assert_eq!(persisted.origin, TokenOrigin::PersistedEnv);
        assert_eq!(persisted.token, "env-token");
        assert_eq!(
            std::fs::read_to_string(&env_path).expect("file"),
            "env-token"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn generated_token_file_notice_does_not_include_a_secret() {
        let notice =
            super::generated_token_file_notice(std::path::Path::new("relay-data/relay.token"));
        assert!(notice.contains("relay-data/relay.token"));
        assert!(notice.contains("mode 0600"));
        assert!(!notice.contains("shown once"));
    }

    #[cfg(unix)]
    #[test]
    fn token_file_rejects_symlink_on_load_and_create() {
        let root = std::env::temp_dir().join(format!(
            "branchspace-relay-symlink-{}",
            super::generate_token()
        ));
        std::fs::create_dir_all(&root).expect("dir");
        let real = root.join("real.token");
        std::fs::write(&real, "existing-secret").expect("real");
        let link = root.join("link.token");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");
        let loaded = materialize_token(&link, Some("should-not-read-or-replace"));
        assert!(loaded.is_err(), "symlink token file must be rejected");
        assert_eq!(
            std::fs::read_to_string(&real).expect("target"),
            "existing-secret"
        );
        let dangling = root.join("dangling.token");
        std::os::unix::fs::symlink(root.join("missing.token"), &dangling).expect("dangling");
        assert!(materialize_token(&dangling, None).is_err());
        assert!(dangling
            .symlink_metadata()
            .expect("meta")
            .file_type()
            .is_symlink());
        let _ = std::fs::remove_dir_all(root);
    }
}
