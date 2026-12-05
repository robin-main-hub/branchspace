use std::collections::HashSet;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{mpsc as std_mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use regex::Regex;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{mpsc, watch, Notify};

use crate::approvals::ApprovalRegistry;
use crate::error::CoreError;
use crate::models::{
    ApprovalDecision, ClaudeCodeOptions, ClaudePermissionMode, CliAgentKind, CliAgentStatus,
    CodexApprovalPolicy, CodexOptions, CodexSandboxMode, McpTransport, StreamEvent,
    MAX_CLAUDE_MAX_TURNS, MIN_CLAUDE_MAX_TURNS,
};

const MODEL_PATTERN: &str = r"^[A-Za-z0-9._:/-]+$";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliAttachmentKind {
    Image,
    Pdf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliAttachment {
    pub kind: CliAttachmentKind,
    pub mime: String,
    pub data_base64: String,
    pub local_path: PathBuf,
    pub label: String,
}

impl CliAttachment {
    pub fn image(mime: String, data_base64: String, local_path: PathBuf, label: String) -> Self {
        Self {
            kind: CliAttachmentKind::Image,
            mime,
            data_base64,
            local_path,
            label,
        }
    }
    pub fn pdf(local_path: PathBuf, label: String) -> Self {
        Self {
            kind: CliAttachmentKind::Pdf,
            mime: "application/pdf".to_owned(),
            data_base64: String::new(),
            local_path,
            label,
        }
    }
    pub fn is_image(&self) -> bool {
        matches!(self.kind, CliAttachmentKind::Image)
    }
}

pub struct CliRun {
    pub prompt: String,
    pub model_id: Option<String>,
    pub board_mcp_url: String,
    pub board_mcp_token: String,
    pub turn_id: String,
    pub events: mpsc::Sender<StreamEvent>,
    pub cancel: watch::Receiver<bool>,
    pub cancel_notify: Arc<Notify>,
    pub binary: Option<PathBuf>,
    pub approvals: Arc<ApprovalRegistry>,
    pub mcp_config_dir: Option<PathBuf>,
    pub workspace_dir: Option<PathBuf>,
    pub reaper: Option<PidfileReaper>,
    pub board_id: Option<String>,
    pub node_id: Option<String>,
    pub extra_mcp: Vec<PreparedMcpServer>,
    pub attachments: Vec<CliAttachment>,
    pub extra_dirs: Vec<PathBuf>,
    pub reader_only: bool,
}

#[derive(Debug, Clone)]
pub struct PreparedMcpServer {
    pub id: String,
    pub transport: McpTransport,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    pub env: Vec<(String, String)>,
    pub headers: Vec<(String, String)>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
struct TrackedProcess {
    pid: u32,
    comm: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    started_at: Option<String>,
}

#[derive(Clone)]
pub struct PidfileReaper {
    path: PathBuf,
    lock: Arc<Mutex<()>>,
    session_pgids: Arc<Mutex<HashSet<u32>>>,
}

impl PidfileReaper {
    pub fn open(config_root: &Path) -> Result<Self, CoreError> {
        std::fs::create_dir_all(config_root).map_err(|_| CoreError::IoError)?;
        let reaper = Self {
            path: config_root.join("pids.json"),
            lock: Arc::new(Mutex::new(())),
            session_pgids: Arc::new(Mutex::new(HashSet::new())),
        };
        reaper.reap_stale()?;
        Ok(reaper)
    }

    fn guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn track(&self, pgid: u32) -> Result<(), CoreError> {
        if pgid <= 1 {
            return Err(CoreError::ProcessError);
        }
        self.session_pgids
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(pgid);
        let _guard = self.guard();
        let comm = current_comm(pgid).unwrap_or_default();
        let started_at = process_start_time(pgid);
        let mut entries = self.read_entries()?;
        if let Some(existing) = entries.iter_mut().find(|entry| entry.pid == pgid) {
            existing.comm = comm;
            existing.started_at = started_at;
        } else {
            entries.push(TrackedProcess {
                pid: pgid,
                comm,
                started_at,
            });
        }
        self.write_entries(&entries)
    }

    pub fn untrack(&self, pgid: u32) -> Result<(), CoreError> {
        self.session_pgids
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&pgid);
        let _guard = self.guard();
        let mut entries = self.read_entries()?;
        entries.retain(|entry| entry.pid != pgid);
        self.write_entries(&entries)
    }

    pub fn reap_stale(&self) -> Result<(), CoreError> {
        let _guard = self.guard();
        self.reap_locked()
    }

    pub fn reap_all_tracked(&self) -> Result<(), CoreError> {
        let pgids: Vec<u32> = self
            .session_pgids
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .drain()
            .collect();
        for pgid in pgids {
            if pgid > 1 && pgid != std::process::id() {
                let _ = kill_process_group(pgid);
            }
        }
        let _guard = self.guard();
        self.write_entries(&[])
    }

    fn reap_locked(&self) -> Result<(), CoreError> {
        let entries = self.read_entries()?;
        for entry in entries {
            if entry.pid <= 1 || entry.pid == std::process::id() || entry.comm.is_empty() {
                continue;
            }
            if identity_confirmed(&entry) {
                let _ = kill_process_group(entry.pid);
            }
        }
        self.write_entries(&[])
    }

    pub fn tracked_pids(&self) -> Result<Vec<u32>, CoreError> {
        let _guard = self.guard();
        Ok(self
            .read_entries()?
            .into_iter()
            .map(|entry| entry.pid)
            .collect())
    }

    fn read_entries(&self) -> Result<Vec<TrackedProcess>, CoreError> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let bytes = std::fs::read(&self.path).map_err(|_| CoreError::IoError)?;
        let value: Value = match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(_) => return Ok(Vec::new()),
        };
        if let Some(items) = value.get("processes").and_then(|item| item.as_array()) {
            return Ok(items
                .iter()
                .filter_map(|item| {
                    let pid = item
                        .get("pid")
                        .and_then(|value| value.as_u64())
                        .and_then(|pid| u32::try_from(pid).ok())?;
                    let comm = item
                        .get("comm")
                        .and_then(|value| value.as_str())
                        .unwrap_or("")
                        .to_owned();
                    Some(TrackedProcess {
                        pid,
                        comm,
                        started_at: item
                            .get("started_at")
                            .and_then(|value| value.as_str())
                            .map(str::to_owned),
                    })
                })
                .collect());
        }
        let Some(items) = value.get("pids").and_then(|item| item.as_array()) else {
            return Ok(Vec::new());
        };
        Ok(items
            .iter()
            .filter_map(|item| {
                let pid = item.as_u64().and_then(|pid| u32::try_from(pid).ok())?;
                Some(TrackedProcess {
                    pid,
                    comm: String::new(),
                    started_at: None,
                })
            })
            .collect())
    }

    fn write_entries(&self, entries: &[TrackedProcess]) -> Result<(), CoreError> {
        let payload = serde_json::to_vec(&json!({"processes": entries}))
            .map_err(|_| CoreError::SerializationError)?;
        let temp = self
            .path
            .with_file_name(format!("pids.{}.tmp", uuid::Uuid::new_v4()));
        let write_result = (|| {
            let mut file = open_private_new(&temp)?;
            #[cfg(unix)]
            restrict_private_file(&file)?;
            file.write_all(&payload).map_err(|_| CoreError::IoError)?;
            file.sync_all().map_err(|_| CoreError::IoError)?;
            drop(file);
            std::fs::rename(&temp, &self.path).map_err(|_| CoreError::IoError)?;
            Ok(())
        })();
        if write_result.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        write_result
    }
}

pub fn validate_model_id(id: &str) -> Result<(), CoreError> {
    if id.is_empty() || id.starts_with('-') {
        return Err(CoreError::InvalidId);
    }
    let regex = model_regex()?;
    if regex.is_match(id) {
        Ok(())
    } else {
        Err(CoreError::InvalidId)
    }
}

pub fn is_dangerous_env_key(key: &str) -> bool {
    key == "NODE_OPTIONS"
        || key == "ELECTRON_RUN_AS_NODE"
        || key.starts_with("DYLD_")
        || key.starts_with("CLAUDECODE")
}

pub fn build_sanitized_env(extra: &[(&str, &str)]) -> Vec<(String, String)> {
    let mut env = Vec::new();
    #[cfg(not(windows))]
    let base_keys = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "PATH"];
    #[cfg(windows)]
    let base_keys = [
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TMPDIR",
        "LANG",
        "PATH",
        "SystemRoot",
        "SystemDrive",
        "WINDIR",
        "PATHEXT",
        "COMSPEC",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "HOMEDRIVE",
        "HOMEPATH",
        "TEMP",
        "TMP",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "CommonProgramFiles",
        "OS",
        "NUMBER_OF_PROCESSORS",
    ];
    for key in base_keys {
        if let Ok(value) = std::env::var(key) {
            if !value.is_empty() && !value.contains('\0') {
                env.push((key.to_owned(), value));
            }
        }
    }
    for (key, value) in std::env::vars() {
        if key.starts_with("LC_")
            && !is_dangerous_env_key(&key)
            && !is_secret_env_key(&key)
            && !value.contains('\0')
        {
            env.push((key, value));
        }
    }
    for (key, value) in extra {
        if key.is_empty()
            || key.contains('=')
            || key.contains('\0')
            || value.contains('\0')
            || *key == "TERM"
            || is_dangerous_env_key(key)
            || is_secret_env_key(key)
        {
            continue;
        }
        env.retain(|(existing, _)| existing != key);
        env.push(((*key).to_owned(), (*value).to_owned()));
    }
    // GUI-launched apps often inherit a bare /usr/bin:/bin PATH, which makes
    // `#!/usr/bin/env node` CLIs fail with exit 127. Always resolve with the
    // enriched install search path for child processes.
    env.retain(|(key, _)| key != "PATH");
    env.push(("PATH".to_owned(), enriched_path_env()));
    env.retain(|(key, _)| key != "TERM");
    env.push(("TERM".to_owned(), "dumb".to_owned()));
    env
}

#[cfg(unix)]
pub fn kill_process_group(pid: u32) -> Result<(), CoreError> {
    use nix::sys::signal::{killpg, Signal};
    use nix::unistd::Pid;
    if pid <= 1 {
        return Err(CoreError::ProcessError);
    }
    let target = Pid::from_raw(i32::try_from(pid).map_err(|_| CoreError::ProcessError)?);
    match killpg(target, Signal::SIGTERM) {
        Ok(()) => {}
        Err(nix::errno::Errno::ESRCH) => return Ok(()),
        Err(_) => return Err(CoreError::ProcessError),
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if !process_group_alive(pid) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = killpg(target, Signal::SIGKILL);
    let _ = process_group_alive(pid);
    Ok(())
}

#[cfg(windows)]
pub fn kill_process_group(pid: u32) -> Result<(), CoreError> {
    if pid <= 1 {
        return Err(CoreError::ProcessError);
    }
    let output = hidden_command("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .output()
        .map_err(|_| CoreError::ProcessError)?;
    match output.status.code() {
        Some(0) | Some(128) => Ok(()),
        _ => Err(CoreError::ProcessError),
    }
}

#[cfg(unix)]
fn process_group_alive(pid: u32) -> bool {
    use nix::sys::signal::killpg;
    use nix::sys::wait::{waitpid, WaitPidFlag};
    use nix::unistd::Pid;
    let Ok(raw) = i32::try_from(pid) else {
        return false;
    };
    let target = Pid::from_raw(raw);
    let _ = waitpid(target, Some(WaitPidFlag::WNOHANG));
    !matches!(killpg(target, None), Err(nix::errno::Errno::ESRCH))
}

#[cfg(windows)]
fn process_group_alive(pid: u32) -> bool {
    process_alive(pid)
}

#[cfg(not(any(unix, windows)))]
pub fn kill_process_group(pid: u32) -> Result<(), CoreError> {
    let _ = pid;
    Err(CoreError::ProcessError)
}

#[cfg(not(any(unix, windows)))]
fn process_group_alive(pid: u32) -> bool {
    let _ = pid;
    false
}

pub fn detect_cli_agents() -> Vec<CliAgentStatus> {
    detect_cli_agents_with_overrides(None, None)
}

pub fn detect_cli_agents_with_overrides(
    claude_path: Option<&str>,
    codex_path: Option<&str>,
) -> Vec<CliAgentStatus> {
    vec![
        probe_agent(CliAgentKind::ClaudeCode, "claude", claude_path),
        probe_agent(CliAgentKind::Codex, "codex", codex_path),
    ]
}

fn push_unique_path(dirs: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>, candidate: PathBuf) {
    if candidate.as_os_str().is_empty() {
        return;
    }
    if seen.insert(candidate.clone()) {
        dirs.push(candidate);
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[cfg(unix)]
fn version_sort_key(version: &str) -> Vec<u64> {
    version
        .split(|ch: char| !ch.is_ascii_digit())
        .filter_map(|part| part.parse::<u64>().ok())
        .collect()
}

#[cfg(unix)]
fn append_nvm_bin_dirs(home: &Path, dirs: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>) {
    let root = home.join(".nvm").join("versions").join("node");
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut versions: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let bin = entry.path().join("bin");
            if !bin.is_dir() {
                return None;
            }
            Some((entry.file_name().to_string_lossy().into_owned(), bin))
        })
        .collect();
    versions.sort_by(|left, right| {
        version_sort_key(&right.0)
            .cmp(&version_sort_key(&left.0))
            .then_with(|| right.0.cmp(&left.0))
    });
    for (_, bin) in versions {
        push_unique_path(dirs, seen, bin);
    }
}

/// ChatGPT.app bundles codex-cli 0.171.0+ (GPT-6.2 Sol/Astra, GPT-6.1 Terra,
/// GPT-6 Luna), while the Homebrew codex cask can lag behind (0.154.0).
/// These candidates stay ahead of `/opt/homebrew/bin/codex` so desktop
/// refresh, `run_codex_app_server`, and live `model/list` RPC pick up the
/// newest bundled binary whenever ChatGPT.app is installed. An explicit user
/// `cli_path` override still wins: it is resolved before this search runs.
#[cfg(unix)]
pub fn chatgpt_codex_binary_candidates() -> Vec<PathBuf> {
    let mut out = vec![PathBuf::from(
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    )];
    if let Some(home) = home_dir() {
        out.push(
            home.join(
                "Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
            ),
        );
    }
    out
}

#[cfg(unix)]
pub fn chatgpt_codex_search_dirs() -> Vec<PathBuf> {
    chatgpt_codex_binary_candidates()
        .into_iter()
        .filter_map(|binary| {
            binary
                .parent()
                .map(|parent| parent.to_path_buf())
                .filter(|dir| !dir.as_os_str().is_empty())
        })
        .collect()
}

#[cfg(unix)]
fn append_caskroom_codex_dirs(dirs: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>) {
    let root = Path::new("/opt/homebrew/Caskroom/codex");
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut bins: Vec<PathBuf> = entries
        .flatten()
        .filter_map(|entry| {
            let bin = entry.path().join("bin");
            bin.is_dir().then_some(bin)
        })
        .collect();
    bins.sort();
    for bin in bins {
        push_unique_path(dirs, seen, bin);
    }
}

/// GUI apps on macOS and Windows do not inherit the login shell PATH. This
/// builds a union of the process PATH and the usual user install locations so
/// `#!/usr/bin/env node` CLIs can be found and executed from the desktop app.
pub fn enriched_cli_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            push_unique_path(&mut dirs, &mut seen, dir);
        }
    }
    #[cfg(unix)]
    {
        for dir in chatgpt_codex_search_dirs() {
            push_unique_path(&mut dirs, &mut seen, dir);
        }
        for candidate in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"] {
            push_unique_path(&mut dirs, &mut seen, PathBuf::from(candidate));
        }
        if let Some(home) = home_dir() {
            for candidate in [
                ".local/bin",
                ".claude/local",
                ".npm-global/bin",
                ".volta/bin",
                ".bun/bin",
                ".cargo/bin",
                ".asdf/shims",
                ".mise/shims",
            ] {
                push_unique_path(&mut dirs, &mut seen, home.join(candidate));
            }
            append_nvm_bin_dirs(&home, &mut dirs, &mut seen);
        }
        append_caskroom_codex_dirs(&mut dirs, &mut seen);
    }
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            push_unique_path(&mut dirs, &mut seen, PathBuf::from(appdata).join("npm"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            push_unique_path(&mut dirs, &mut seen, PathBuf::from(local).join("Programs"));
        }
        if let Some(home) = std::env::var_os("USERPROFILE") {
            let home = PathBuf::from(home);
            for candidate in [
                ".local\\bin",
                ".claude\\local",
                "scoop\\shims",
                ".cargo\\bin",
                ".volta\\bin",
            ] {
                push_unique_path(&mut dirs, &mut seen, home.join(candidate));
            }
        }
        push_unique_path(
            &mut dirs,
            &mut seen,
            PathBuf::from("C:\\Program Files\\nodejs"),
        );
    }
    dirs
}

pub fn enriched_path_env() -> String {
    let dirs = enriched_cli_search_dirs();
    match std::env::join_paths(&dirs) {
        Ok(joined) => joined.to_string_lossy().into_owned(),
        Err(_) => dirs
            .iter()
            .map(|dir| dir.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(if cfg!(windows) { ";" } else { ":" }),
    }
}

pub const CODEX_FALLBACK_MODELS: [(&str, &str); 4] = [
    ("gpt-6-astra", "GPT-6 Astra"),
    ("gpt-5.6-sol", "GPT-5.6 Sol"),
    ("gpt-5.6-terra", "GPT-5.6 Terra"),
    ("gpt-5.6-luna", "GPT-5.6 Luna"),
];

pub fn codex_fallback_models() -> Vec<(String, String)> {
    CODEX_FALLBACK_MODELS
        .iter()
        .map(|(id, name)| ((*id).to_owned(), (*name).to_owned()))
        .collect()
}

const CODEX_LIVE_FAMILY_ORDER: &[&str] = &["sol", "astra", "terra", "luna"];

fn live_slug_parts(slug: &str) -> Option<(String, String, Vec<u64>)> {
    let rest = slug.strip_prefix("gpt-")?;
    let (version_part, family_part) = rest.rsplit_once('-')?;
    if family_part.is_empty() || !family_part.chars().all(|ch| ch.is_ascii_lowercase()) {
        return None;
    }
    let version = version_part
        .split('.')
        .map(|part| part.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    if version.is_empty() {
        return None;
    }
    Some((family_part.to_owned(), version_part.to_owned(), version))
}

fn live_display_name(version_part: &str, family: &str) -> String {
    let mut chars = family.chars();
    let capitalized = match chars.next() {
        Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
        None => String::new(),
    };
    format!("GPT-{version_part} {capitalized}")
}

/// Parse a codex `model/list` RPC payload. Reads `result.data[]` (falling
/// back to `data[]` / `models[]`), skips `hidden: true`, and keeps the latest
/// version per family in sol/astra/terra/luna order.
pub fn parse_codex_model_list_response(value: &Value) -> Vec<(String, String)> {
    let result = value.get("result").unwrap_or(value);
    let items = result
        .get("data")
        .or_else(|| value.get("data"))
        .or_else(|| result.get("models"))
        .or_else(|| value.get("models"))
        .and_then(|items| items.as_array());
    let Some(items) = items else {
        return Vec::new();
    };
    let mut best: std::collections::HashMap<String, (Vec<u64>, String, String)> =
        std::collections::HashMap::new();
    for item in items {
        if item
            .get("hidden")
            .or_else(|| item.get("isHidden"))
            .and_then(|hidden| hidden.as_bool())
            == Some(true)
        {
            continue;
        }
        let slug = item
            .get("slug")
            .or_else(|| item.get("id"))
            .or_else(|| item.get("model"))
            .or_else(|| item.get("name"))
            .and_then(|slug| slug.as_str())
            .unwrap_or("")
            .trim();
        if slug.is_empty() || slug == "codex-auto-review" {
            continue;
        }
        let Some((family, version_part, version)) = live_slug_parts(slug) else {
            continue;
        };
        let replace = match best.get(&family) {
            Some((current, _, _)) => version > *current,
            None => true,
        };
        if replace {
            best.insert(family, (version, version_part, slug.to_owned()));
        }
    }
    let mut families: Vec<String> = best.keys().cloned().collect();
    families.sort_by_key(|family| {
        CODEX_LIVE_FAMILY_ORDER
            .iter()
            .position(|known| known == family)
            .unwrap_or(CODEX_LIVE_FAMILY_ORDER.len() + family.len())
    });
    families
        .into_iter()
        .filter_map(|family| {
            let (_, version_part, slug) = best.remove(&family)?;
            Some((slug, live_display_name(&version_part, &family)))
        })
        .collect()
}

/// Query a local `codex app-server` for `initialize` -> `model/list` with a
/// short timeout. Returns account-allowed models (latest per family).
pub async fn fetch_codex_live_models(
    binary: Option<&Path>,
    timeout: Duration,
) -> Result<Vec<(String, String)>, CoreError> {
    let program = match binary {
        Some(path) => path.to_path_buf(),
        None => resolve_cli_binary("codex").ok_or(CoreError::ProcessError)?,
    };
    let mut command = tokio::process::Command::new(&program);
    command.args(["app-server"]);
    configure_child_command(command.as_std_mut());
    command.kill_on_drop(true);
    command.stdin(std::process::Stdio::piped());
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::null());
    command.env_clear();
    for (key, value) in build_sanitized_env(&[]) {
        command.env(key, value);
    }
    let mut child = command.spawn().map_err(|_| CoreError::ProcessError)?;
    let mut stdin = child.stdin.take().ok_or(CoreError::ProcessError)?;
    let stdout = child.stdout.take().ok_or(CoreError::ProcessError)?;
    let outcome = tokio::time::timeout(timeout, async {
        let mut reader = tokio::io::BufReader::new(stdout);
        write_rpc(
            &mut stdin,
            1,
            "initialize",
            json!({"clientInfo": {"name": "branchspace", "version": "0.1.0"}, "capabilities": {}}),
        )
        .await?;
        let _ = read_simple_response(&mut reader, 1).await?;
        write_rpc(&mut stdin, 2, "model/list", json!({})).await?;
        read_simple_response(&mut reader, 2).await
    })
    .await
    .map_err(|_| CoreError::ProcessError)?;
    let _ = child.kill().await;
    let payload = outcome.map_err(|_| CoreError::ProcessError)?;
    let models = parse_codex_model_list_response(&payload);
    if models.is_empty() {
        return Err(CoreError::ProcessError);
    }
    Ok(models)
}

async fn read_simple_response(
    reader: &mut tokio::io::BufReader<ChildStdout>,
    id: u64,
) -> Result<Value, CoreError> {
    use tokio::io::AsyncBufReadExt;
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|_| CoreError::ProcessError)?;
        if n == 0 {
            return Err(CoreError::ProcessError);
        }
        let Ok(value) = serde_json::from_str::<Value>(line.trim_end()) else {
            continue;
        };
        if value.get("method").is_some() && value.get("id").is_some() {
            continue;
        }
        if json_id(&value) == Some(id) {
            if value.get("error").is_some() {
                return Err(CoreError::ProcessError);
            }
            return Ok(value);
        }
    }
}

pub fn resolve_cli_binary(name: &str) -> Option<PathBuf> {
    #[cfg(unix)]
    if name == "codex" {
        for candidate in chatgpt_codex_binary_candidates() {
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    let names = cli_binary_names(name);
    enriched_cli_search_dirs().into_iter().find_map(|dir| {
        names.iter().find_map(|candidate_name| {
            let candidate = dir.join(candidate_name);
            candidate.is_file().then_some(candidate)
        })
    })
}

pub fn resolve_cli_binary_with_override(
    override_path: Option<&str>,
    name: &str,
) -> Option<PathBuf> {
    if let Some(candidate) = override_path
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    resolve_cli_binary(name)
}

fn run_login_command(path: &Path, kind: CliAgentKind) -> Result<(), CoreError> {
    let mut command = std::process::Command::new(path);
    match kind {
        CliAgentKind::ClaudeCode => {
            command.args(["auth", "login"]);
        }
        CliAgentKind::Codex => {
            command.arg("login");
        }
    }
    configure_child_command(&mut command);
    command.env_clear();
    for (key, value) in build_sanitized_env(&[]) {
        command.env(key, value);
    }
    // Do not redirect the browser or set BROWSER=false here: the OS default
    // browser must be free to open the official OAuth page for the user.
    command.stdin(std::process::Stdio::null());
    command.stdout(std::process::Stdio::null());
    command.stderr(std::process::Stdio::null());
    let mut child = command.spawn().map_err(|_| CoreError::ProcessError)?;
    let pid = child.id();
    let (sender, receiver) = std_mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(child.wait());
    });
    match receiver.recv_timeout(Duration::from_secs(180)) {
        // Re-probing below decides whether login actually completed. Some CLIs
        // exit non-zero even after a successful browser flow.
        Ok(Ok(_)) => Ok(()),
        Ok(Err(_)) => Err(CoreError::ProcessError),
        Err(_) => {
            let _ = kill_process_group(pid);
            Err(CoreError::ProcessError)
        }
    }
}

pub async fn run_cli_oauth_login(
    kind: CliAgentKind,
    override_path: Option<&str>,
) -> Result<CliAgentStatus, CoreError> {
    let name = cli_binary_name(kind);
    let Some(path) = resolve_cli_binary_with_override(override_path, name) else {
        return Err(CoreError::InvalidInput);
    };
    tokio::task::spawn_blocking(move || run_login_command(&path, kind))
        .await
        .map_err(|_| CoreError::ProcessError)??;
    Ok(probe_agent(kind, name, override_path))
}

#[cfg(windows)]
fn cli_binary_names(name: &str) -> Vec<String> {
    let mut names = vec![name.to_owned()];
    if name == "claude" || name == "codex" {
        names.push(format!("{name}.cmd"));
        names.push(format!("{name}.exe"));
    }
    names
}

#[cfg(not(windows))]
fn cli_binary_names(name: &str) -> Vec<String> {
    vec![name.to_owned()]
}

pub fn claude_command_args(
    mcp_config: &Path,
    model_id: Option<&str>,
) -> Result<Vec<String>, CoreError> {
    claude_command_args_with_options(mcp_config, model_id, &ClaudeCodeOptions::default())
}

pub fn claude_command_args_with_options(
    mcp_config: &Path,
    model_id: Option<&str>,
    options: &ClaudeCodeOptions,
) -> Result<Vec<String>, CoreError> {
    if let Some(model_id) = model_id {
        validate_model_id(model_id)?;
    }
    validate_claude_max_turns(options.max_turns)?;
    let mut args = vec![
        "-p".to_owned(),
        "--input-format".to_owned(),
        "stream-json".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--include-partial-messages".to_owned(),
        "--verbose".to_owned(),
        "--mcp-config".to_owned(),
        mcp_config.display().to_string(),
        "--strict-mcp-config".to_owned(),
        "--permission-prompt-tool".to_owned(),
        "mcp__branchspace_board__approval_prompt".to_owned(),
        "--permission-mode".to_owned(),
        claude_permission_mode_arg(options.permission_mode).to_owned(),
    ];
    if options.max_turns > 0 {
        args.push("--max-turns".to_owned());
        args.push(options.max_turns.to_string());
    }
    args.push("--setting-sources".to_owned());
    args.push(String::new());
    if let Some(model_id) = model_id {
        args.push("--model".to_owned());
        args.push(model_id.to_owned());
    }
    if args
        .iter()
        .any(|arg| arg.contains("dangerously-skip-permissions"))
    {
        return Err(CoreError::ProcessError);
    }
    Ok(args)
}

/// Reader runs are strictly read-only extraction. They must not load the board
/// MCP config or ask for approvals (which requires a registered board token and
/// crashes Claude when the random reader token is rejected with HTTP 401).
pub fn claude_reader_command_args_with_options(
    model_id: Option<&str>,
    options: &ClaudeCodeOptions,
) -> Result<Vec<String>, CoreError> {
    if let Some(model_id) = model_id {
        validate_model_id(model_id)?;
    }
    validate_claude_max_turns(options.max_turns)?;
    let mut args = vec![
        "-p".to_owned(),
        "--input-format".to_owned(),
        "stream-json".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--include-partial-messages".to_owned(),
        "--verbose".to_owned(),
        "--tools".to_owned(),
        "Read".to_owned(),
        "--permission-mode".to_owned(),
        "plan".to_owned(),
        "--strict-mcp-config".to_owned(),
    ];
    if options.max_turns > 0 {
        args.push("--max-turns".to_owned());
        args.push(options.max_turns.to_string());
    }
    args.push("--setting-sources".to_owned());
    args.push(String::new());
    if let Some(model_id) = model_id {
        args.push("--model".to_owned());
        args.push(model_id.to_owned());
    }
    Ok(args)
}

pub fn claude_extra_dir_args(extra_dirs: &[PathBuf]) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for dir in extra_dirs {
        let text = dir.display().to_string();
        if text.trim().is_empty() || seen.iter().any(|seen_dir| seen_dir == &text) {
            continue;
        }
        seen.push(text.clone());
        out.push("--add-dir".to_owned());
        out.push(text);
    }
    out
}

fn validate_claude_max_turns(max_turns: u32) -> Result<(), CoreError> {
    if (MIN_CLAUDE_MAX_TURNS..=MAX_CLAUDE_MAX_TURNS).contains(&max_turns) {
        Ok(())
    } else {
        Err(CoreError::ProcessError)
    }
}

fn claude_permission_mode_arg(mode: ClaudePermissionMode) -> &'static str {
    match mode {
        ClaudePermissionMode::Default => "default",
        ClaudePermissionMode::AcceptEdits => "acceptEdits",
        ClaudePermissionMode::Plan => "plan",
    }
}

pub fn codex_command_args(mcp_url: &str) -> Vec<String> {
    codex_command_args_with(mcp_url, &[])
}

pub fn codex_command_args_with(mcp_url: &str, servers: &[PreparedMcpServer]) -> Vec<String> {
    codex_command_args_with_options(mcp_url, servers, &CodexOptions::default())
}

pub fn codex_command_args_with_options(
    mcp_url: &str,
    servers: &[PreparedMcpServer],
    options: &CodexOptions,
) -> Vec<String> {
    let mut args = vec![
        "app-server".to_owned(),
        "-c".to_owned(),
        format!(
            "approval_policy=\"{}\"",
            codex_approval_policy_arg(options.approval_policy)
        ),
        "-c".to_owned(),
        format!(
            "sandbox_mode=\"{}\"",
            codex_sandbox_mode_arg(options.sandbox_mode)
        ),
        "-c".to_owned(),
        "mcp_servers.branchspace_board.tool_timeout_sec=900".to_owned(),
        "-c".to_owned(),
        format!("mcp_servers.branchspace_board.url={mcp_url}"),
        "-c".to_owned(),
        "mcp_servers.branchspace_board.bearer_token_env_var=BRANCHSPACE_BOARD_TOKEN".to_owned(),
    ];
    for server in servers {
        append_codex_server_args(&mut args, server);
    }
    args
}

pub fn codex_thread_start_params(workspace_dir: Option<&Path>) -> Value {
    codex_thread_start_params_with_options(workspace_dir, &CodexOptions::default())
}

pub fn codex_thread_start_params_with_options(
    workspace_dir: Option<&Path>,
    options: &CodexOptions,
) -> Value {
    let mut params = json!({
        "approvalPolicy": codex_approval_policy_arg(options.approval_policy),
        "sandbox": codex_sandbox_mode_arg(options.sandbox_mode),
        "approvalsReviewer": "user",
    });
    if let Some(dir) = workspace_dir {
        params["cwd"] = json!(dir.display().to_string());
    }
    params
}

fn codex_approval_policy_arg(policy: CodexApprovalPolicy) -> &'static str {
    match policy {
        CodexApprovalPolicy::OnRequest => "on-request",
        CodexApprovalPolicy::Untrusted => "untrusted",
        CodexApprovalPolicy::Never => "never",
    }
}

fn codex_sandbox_mode_arg(mode: CodexSandboxMode) -> &'static str {
    match mode {
        CodexSandboxMode::WorkspaceWrite => "workspace-write",
        CodexSandboxMode::ReadOnly => "read-only",
        CodexSandboxMode::DangerFullAccess => "danger-full-access",
    }
}

fn mcp_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn bearer_env_name(id: &str) -> String {
    format!(
        "BRANCHSPACE_MCP_{}_BEARER",
        id.to_ascii_uppercase().replace('-', "_")
    )
}

fn header_env_name(server_id: &str, header: &str) -> String {
    format!(
        "BRANCHSPACE_MCP_HEADER_{}_{}",
        server_id.to_ascii_uppercase().replace('-', "_"),
        header.to_ascii_uppercase().replace('-', "_")
    )
}

fn header_name_ok(header: &str) -> bool {
    !header.is_empty()
        && header.len() <= 64
        && header
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

fn append_codex_server_args(args: &mut Vec<String>, server: &PreparedMcpServer) {
    if !mcp_id_ok(&server.id) {
        return;
    }
    match server.transport {
        McpTransport::Http | McpTransport::Sse => {
            let Some(url) = server.url.as_deref() else {
                return;
            };
            if url.contains('\0') || url.contains('\n') || url.contains(' ') {
                return;
            }
            args.push("-c".to_owned());
            args.push(format!("mcp_servers.{}.url={url}", server.id));
            if server
                .headers
                .iter()
                .any(|(key, _)| key.eq_ignore_ascii_case("authorization"))
            {
                args.push("-c".to_owned());
                args.push(format!(
                    "mcp_servers.{}.bearer_token_env_var={}",
                    server.id,
                    bearer_env_name(&server.id)
                ));
            }
            for (key, value) in &server.headers {
                if key.eq_ignore_ascii_case("authorization")
                    || !header_name_ok(key)
                    || value.contains('\0')
                {
                    continue;
                }
                let env_name = header_env_name(&server.id, key);
                args.push("-c".to_owned());
                args.push(format!(
                    "mcp_servers.{}.env_http_headers.{key}={env_name}",
                    server.id
                ));
            }
        }
        McpTransport::Stdio => {
            if let Some(command) = server.command.as_deref() {
                if command.is_empty() || command.contains('\0') || command.contains('\n') {
                    return;
                }
                args.push("-c".to_owned());
                args.push(format!("mcp_servers.{}.command={command}", server.id));
            }
            if !server.args.is_empty() {
                if let Ok(encoded) = serde_json::to_string(&server.args) {
                    args.push("-c".to_owned());
                    args.push(format!("mcp_servers.{}.args={encoded}", server.id));
                }
            }
            if !server.env.is_empty() {
                let keys: Vec<&str> = server.env.iter().map(|(key, _)| key.as_str()).collect();
                if let Ok(encoded) = serde_json::to_string(&keys) {
                    args.push("-c".to_owned());
                    args.push(format!("mcp_servers.{}.env_vars={encoded}", server.id));
                }
            }
        }
    }
}

pub fn mcp_process_env(servers: &[PreparedMcpServer]) -> Vec<(String, String)> {
    let mut env = Vec::new();
    for server in servers {
        if !mcp_id_ok(&server.id) {
            continue;
        }
        for (key, value) in &server.env {
            if key.is_empty()
                || key.contains('=')
                || key.contains('\0')
                || value.contains('\0')
                || is_dangerous_env_key(key)
            {
                continue;
            }
            env.retain(|(existing, _)| existing != key);
            env.push((key.clone(), value.clone()));
        }
        if let Some((_, token)) = server
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("authorization"))
        {
            let token = token.strip_prefix("Bearer ").unwrap_or(token.as_str());
            if !token.is_empty() && !token.contains('\0') {
                let name = bearer_env_name(&server.id);
                env.retain(|(existing, _)| existing != &name);
                env.push((name, token.to_owned()));
            }
        }
        for (key, value) in &server.headers {
            if key.eq_ignore_ascii_case("authorization") || key.is_empty() || value.contains('\0') {
                continue;
            }
            let name = header_env_name(&server.id, key);
            env.retain(|(existing, _)| existing != &name);
            env.push((name, value.clone()));
        }
    }
    env
}

pub async fn run_claude_code(run: CliRun) -> Result<(), CoreError> {
    run_claude_code_with_options(run, ClaudeCodeOptions::default()).await
}

pub async fn run_claude_code_with_options(
    run: CliRun,
    options: ClaudeCodeOptions,
) -> Result<(), CoreError> {
    if let Some(model_id) = run.model_id.as_deref() {
        validate_model_id(model_id)?;
    }
    let binary =
        resolve_agent_binary(run.binary.as_deref(), options.cli_path.as_deref(), "claude")?;
    let reader_only = run.reader_only;
    let config_path = if reader_only {
        None
    } else {
        let config_dir = run
            .mcp_config_dir
            .clone()
            .unwrap_or_else(std::env::temp_dir);
        Some(write_mcp_config(
            &config_dir,
            &run.board_mcp_url,
            &run.board_mcp_token,
            &run.extra_mcp,
        )?)
    };
    let _cleanup = config_path.clone().map(RemoveFile);
    let mut args = if reader_only {
        claude_reader_command_args_with_options(run.model_id.as_deref(), &options)?
    } else {
        let path = config_path.as_deref().ok_or(CoreError::ProcessError)?;
        claude_command_args_with_options(path, run.model_id.as_deref(), &options)?
    };
    args.extend(claude_extra_dir_args(&run.extra_dirs));
    let mut env = build_sanitized_env(&[("MCP_TOOL_TIMEOUT", "900000")]);
    env.retain(|(key, _)| key != "MCP_TOOL_TIMEOUT");
    env.push(("MCP_TOOL_TIMEOUT".to_owned(), "900000".to_owned()));
    let mut child = spawn_grouped(&binary, &args, &env, run.workspace_dir.as_deref())?;
    let pgid = child.id().ok_or(CoreError::ProcessError)?;
    if let Some(reaper) = &run.reaper {
        reaper.track(pgid)?;
    }
    let mut kill = KillGuard {
        pid: pgid,
        armed: true,
    };
    let prompt = claude_prompt_line_with_attachments(&run.prompt, &run.attachments)?;
    let mut stdin = child.stdin.take().ok_or(CoreError::ProcessError)?;
    let write_result = stdin
        .write_all(&prompt)
        .await
        .map(|_| ())
        .map_err(|_| CoreError::ProcessError);
    drop(stdin);
    let events_for_error = run.events.clone();
    let read_result = if let Err(error) = write_result {
        Err(error)
    } else {
        let stdout = child.stdout.take().ok_or(CoreError::ProcessError)?;
        read_claude_stdout(stdout, run.events, run.cancel.clone(), &run.cancel_notify).await
    };
    let cancelled = *run.cancel.borrow();
    let exit_status = finish_child(
        &mut child,
        &mut kill,
        pgid,
        cancelled || read_result.is_err(),
    )
    .await;
    disarm_and_untrack(kill, run.reaper.as_ref(), pgid)?;
    if !cancelled {
        if let Ok(outcome) = &read_result {
            let exit_success = exit_status.is_some_and(|status| status.success());
            if !outcome.saw_result || !exit_success || outcome.saw_error {
                if !outcome.saw_error {
                    let _ = events_for_error
                        .send(StreamEvent::Error {
                            message: "Claude Code did not return a successful result.".to_owned(),
                        })
                        .await;
                }
                return Err(CoreError::ProcessError);
            }
        }
    }
    read_result.map(|_| ())
}

pub async fn run_codex_app_server(run: CliRun) -> Result<(), CoreError> {
    run_codex_app_server_with_options(run, CodexOptions::default()).await
}

pub async fn run_codex_app_server_with_options(
    mut run: CliRun,
    options: CodexOptions,
) -> Result<(), CoreError> {
    if let Some(model_id) = run.model_id.as_deref() {
        validate_model_id(model_id)?;
    }
    let binary = resolve_agent_binary(run.binary.as_deref(), options.cli_path.as_deref(), "codex")?;
    let args = codex_command_args_with_options(&run.board_mcp_url, &run.extra_mcp, &options);
    if args
        .iter()
        .any(|arg| arg.contains("dangerously-skip-permissions"))
    {
        return Err(CoreError::ProcessError);
    }
    let mut env = build_sanitized_env(&[("MCP_TOOL_TIMEOUT", "900000")]);
    env.push((
        "BRANCHSPACE_BOARD_TOKEN".to_owned(),
        run.board_mcp_token.clone(),
    ));
    for (key, value) in mcp_process_env(&run.extra_mcp) {
        env.retain(|(existing, _)| existing != &key);
        env.push((key, value));
    }
    let mut child = spawn_grouped(&binary, &args, &env, run.workspace_dir.as_deref())?;
    let pgid = child.id().ok_or(CoreError::ProcessError)?;
    if let Some(reaper) = &run.reaper {
        reaper.track(pgid)?;
    }
    let mut kill = KillGuard {
        pid: pgid,
        armed: true,
    };
    let stdin = child.stdin.take().ok_or(CoreError::ProcessError)?;
    let stdout = child.stdout.take().ok_or(CoreError::ProcessError)?;
    let reaper = run.reaper.clone();
    let drive_result = drive_codex(stdin, stdout, &mut run, &options).await;
    let failed = *run.cancel.borrow() || drive_result.is_err();
    let _ = finish_child(&mut child, &mut kill, pgid, failed).await;
    disarm_and_untrack(kill, reaper.as_ref(), pgid)?;
    drive_result
}

async fn finish_child(
    child: &mut Child,
    kill: &mut KillGuard,
    pgid: u32,
    terminate: bool,
) -> Option<std::process::ExitStatus> {
    if terminate {
        kill.armed = false;
        let group = pgid;
        let _ = tokio::task::spawn_blocking(move || kill_process_group(group)).await;
    }
    let status = child.wait().await.ok();
    if process_group_alive(pgid) {
        kill.armed = false;
        let group = pgid;
        let _ = tokio::task::spawn_blocking(move || kill_process_group(group)).await;
    }
    status
}

fn disarm_and_untrack(
    mut guard: KillGuard,
    reaper: Option<&PidfileReaper>,
    pgid: u32,
) -> Result<(), CoreError> {
    guard.armed = false;
    if let Some(reaper) = reaper {
        reaper.untrack(pgid)?;
    }
    Ok(())
}

struct KillGuard {
    pid: u32,
    armed: bool,
}

impl Drop for KillGuard {
    fn drop(&mut self) {
        if self.armed {
            self.armed = false;
            let pid = self.pid;
            std::thread::spawn(move || {
                let _ = kill_process_group(pid);
            });
        }
    }
}

struct RemoveFile(PathBuf);

impl Drop for RemoveFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn spawn_grouped(
    program: &Path,
    args: &[String],
    env: &[(String, String)],
    workspace_dir: Option<&Path>,
) -> Result<Child, CoreError> {
    let mut command = tokio::process::Command::new(program);
    command.args(args);
    if let Some(dir) = workspace_dir {
        command.current_dir(dir);
    }
    configure_child_command(command.as_std_mut());
    command.kill_on_drop(true);
    command.stdin(std::process::Stdio::piped());
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::null());
    command.env_clear();
    for (key, value) in env {
        command.env(key, value);
    }
    command.spawn().map_err(|_| CoreError::ProcessError)
}

fn resolve_binary(explicit: Option<&Path>, name: &str) -> Result<PathBuf, CoreError> {
    if let Some(path) = explicit {
        return if path.is_file() {
            Ok(path.to_owned())
        } else {
            Err(CoreError::ProcessError)
        };
    }
    resolve_cli_binary(name).ok_or(CoreError::ProcessError)
}

pub fn resolve_agent_binary(
    run_binary: Option<&Path>,
    option_cli_path: Option<&str>,
    name: &str,
) -> Result<PathBuf, CoreError> {
    let override_path = match option_cli_path {
        Some(path) if path.trim().is_empty() || path.contains('\0') => {
            return Err(CoreError::ProcessError);
        }
        Some(path) => Some(PathBuf::from(path)),
        None => None,
    };
    resolve_binary(override_path.as_deref().or(run_binary), name)
}

fn write_mcp_config(
    dir: &Path,
    url: &str,
    token: &str,
    extras: &[PreparedMcpServer],
) -> Result<PathBuf, CoreError> {
    std::fs::create_dir_all(dir).map_err(|_| CoreError::IoError)?;
    let path = dir.join(format!("branchspace-mcp-{}.json", uuid::Uuid::new_v4()));
    let mut servers = serde_json::Map::new();
    servers.insert(
        "branchspace_board".to_owned(),
        json!({
            "type": "http",
            "url": url,
            "headers": {"Authorization": format!("Bearer {token}")}
        }),
    );
    for server in extras {
        if !mcp_id_ok(&server.id) || server.id == "branchspace_board" {
            continue;
        }
        if let Some(value) = prepared_mcp_json(server) {
            servers.insert(server.id.clone(), value);
        }
    }
    let body = json!({"mcpServers": servers});
    let bytes = serde_json::to_vec_pretty(&body).map_err(|_| CoreError::SerializationError)?;
    let mut file = open_private_new(&path)?;
    file.write_all(&bytes).map_err(|_| CoreError::IoError)?;
    Ok(path)
}

fn prepared_mcp_json(server: &PreparedMcpServer) -> Option<Value> {
    match server.transport {
        McpTransport::Stdio => {
            let command = server.command.clone()?;
            if command.is_empty() || command.contains('\0') {
                return None;
            }
            let mut env = serde_json::Map::new();
            for (key, value) in &server.env {
                if key.is_empty()
                    || key.contains('\0')
                    || value.contains('\0')
                    || is_dangerous_env_key(key)
                {
                    continue;
                }
                env.insert(key.clone(), json!(value));
            }
            Some(json!({
                "type": "stdio",
                "command": command,
                "args": server.args,
                "env": env,
            }))
        }
        McpTransport::Http | McpTransport::Sse => {
            let url = server.url.clone()?;
            let mut headers = serde_json::Map::new();
            for (key, value) in &server.headers {
                if key.is_empty()
                    || key.contains('\0')
                    || value.contains('\0')
                    || value.contains('\n')
                {
                    continue;
                }
                headers.insert(key.clone(), json!(value));
            }
            Some(json!({
                "type": if server.transport == McpTransport::Sse { "sse" } else { "http" },
                "url": url,
                "headers": headers,
            }))
        }
    }
}

pub fn claude_prompt_line(prompt: &str) -> Result<Vec<u8>, CoreError> {
    claude_prompt_line_with_attachments(prompt, &[])
}

pub fn claude_prompt_line_with_attachments(
    prompt: &str,
    attachments: &[CliAttachment],
) -> Result<Vec<u8>, CoreError> {
    let images: Vec<&CliAttachment> = attachments
        .iter()
        .filter(|attachment| attachment.is_image())
        .collect();
    let value = if images.is_empty() {
        json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": [{"type": "text", "text": prompt}]
            }
        })
    } else {
        let mut content = Vec::new();
        for image in images {
            content.push(json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": image.mime,
                    "data": image.data_base64,
                }
            }));
        }
        content.push(json!({"type": "text", "text": prompt}));
        json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": content,
            }
        })
    };
    let mut line = serde_json::to_vec(&value).map_err(|_| CoreError::SerializationError)?;
    line.push(b'\n');
    Ok(line)
}

pub fn codex_turn_input(prompt: &str, attachments: &[CliAttachment]) -> Value {
    let mut input = Vec::new();
    for attachment in attachments {
        if attachment.is_image() {
            input.push(json!({
                "type": "localImage",
                "path": attachment.local_path.to_string_lossy(),
            }));
        }
    }
    input.push(json!({"type": "text", "text": prompt}));
    Value::Array(input)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ClaudeReadOutcome {
    pub saw_result: bool,
    pub saw_error: bool,
}

async fn read_claude_stdout(
    stdout: ChildStdout,
    events: mpsc::Sender<StreamEvent>,
    mut cancel: watch::Receiver<bool>,
    notify: &Notify,
) -> Result<ClaudeReadOutcome, CoreError> {
    let mut reader = BufReader::new(stdout);
    let notified = notify.notified();
    tokio::pin!(notified);
    let mut watch_open = true;
    let mut line = String::new();
    let mut saw_stream_text = false;
    let mut outcome = ClaudeReadOutcome::default();
    loop {
        if *cancel.borrow() {
            return Ok(outcome);
        }
        line.clear();
        tokio::select! {
            biased;
            _ = &mut notified => return Ok(outcome),
            changed = cancel.changed(), if watch_open => {
                match changed {
                    Ok(()) if *cancel.borrow() => return Ok(outcome),
                    Ok(()) => {}
                    Err(_) => {
                        watch_open = false;
                        if *cancel.borrow() {
                            return Ok(outcome);
                        }
                    }
                }
            }
            read = reader.read_line(&mut line) => {
                match read {
                    Ok(0) => return Ok(outcome),
                    Ok(_) => {
                        let line = line.trim_end();
                        let is_result = serde_json::from_str::<Value>(line)
                            .ok()
                            .and_then(|value| {
                                value
                                    .get("type")
                                    .and_then(|item| item.as_str())
                                    .map(|kind| kind == "result")
                            })
                            .unwrap_or(false);
                        if is_result {
                            outcome.saw_result = true;
                        }
                        for event in parse_claude_stream_line(line, &mut saw_stream_text) {
                            if let StreamEvent::Error { .. } = &event {
                                outcome.saw_error = true;
                            }
                            if events.send(event).await.is_err() {
                                return Ok(outcome);
                            }
                        }
                    }
                    Err(_) => return Err(CoreError::ProcessError),
                }
            }
        }
    }
}

pub fn parse_claude_stream_line(line: &str, saw_stream_text: &mut bool) -> Vec<StreamEvent> {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let top_type = value.get("type").and_then(|item| item.as_str());
    if top_type == Some("result") {
        *saw_stream_text = false;
    }
    match top_type {
        Some("stream_event") => {
            if let Some(event) = value.get("event") {
                match event.get("type").and_then(|item| item.as_str()) {
                    Some("message_start") => *saw_stream_text = false,
                    Some("content_block_delta")
                        if event.pointer("/delta/type").and_then(|item| item.as_str())
                            == Some("text_delta") =>
                    {
                        *saw_stream_text = true;
                    }
                    _ => {}
                }
                push_anthropic_like(event, &mut events);
            }
        }
        Some("assistant") => {
            if let Some(blocks) = value
                .pointer("/message/content")
                .and_then(|item| item.as_array())
            {
                for block in blocks {
                    match block.get("type").and_then(|item| item.as_str()) {
                        Some("text") if !*saw_stream_text => {
                            if let Some(text) = block
                                .get("text")
                                .and_then(|item| item.as_str())
                                .filter(|text| !text.is_empty())
                            {
                                events.push(StreamEvent::TextDelta {
                                    text: text.to_owned(),
                                });
                            }
                        }
                        Some("tool_use") => {
                            events.push(StreamEvent::ToolCallStart {
                                tool_call_id: block
                                    .get("id")
                                    .and_then(|item| item.as_str())
                                    .unwrap_or("")
                                    .to_owned(),
                                tool_name: block
                                    .get("name")
                                    .and_then(|item| item.as_str())
                                    .unwrap_or("")
                                    .to_owned(),
                                input: block.get("input").cloned().unwrap_or(Value::Null),
                            });
                        }
                        _ => {}
                    }
                }
            }
        }
        Some("user") => {
            if let Some(blocks) = value
                .pointer("/message/content")
                .and_then(|item| item.as_array())
            {
                for block in blocks {
                    if block.get("type").and_then(|item| item.as_str()) == Some("tool_result") {
                        events.push(StreamEvent::ToolCallResult {
                            tool_call_id: block
                                .get("tool_use_id")
                                .and_then(|item| item.as_str())
                                .unwrap_or("")
                                .to_owned(),
                            output: block.get("content").cloned().unwrap_or(Value::Null),
                        });
                    }
                }
            }
        }
        Some("result") => {
            let finish = value
                .get("subtype")
                .and_then(|item| item.as_str())
                .map(str::to_owned);
            if value.get("is_error").and_then(|item| item.as_bool()) == Some(true) {
                events.push(StreamEvent::Error {
                    message: value
                        .get("result")
                        .and_then(|item| item.as_str())
                        .unwrap_or("claude error")
                        .to_owned(),
                });
            }
            events.push(StreamEvent::Done {
                finish_reason: finish,
            });
        }
        _ => {}
    }
    events
}

fn push_anthropic_like(event: &Value, events: &mut Vec<StreamEvent>) {
    match event.get("type").and_then(|item| item.as_str()) {
        Some("content_block_delta") => {
            let delta = event.get("delta");
            match delta
                .and_then(|item| item.get("type"))
                .and_then(|item| item.as_str())
            {
                Some("text_delta") => {
                    if let Some(text) = delta
                        .and_then(|item| item.get("text"))
                        .and_then(|item| item.as_str())
                    {
                        events.push(StreamEvent::TextDelta {
                            text: text.to_owned(),
                        });
                    }
                }
                Some("thinking_delta") => {
                    if let Some(text) = delta
                        .and_then(|item| item.get("thinking"))
                        .and_then(|item| item.as_str())
                    {
                        events.push(StreamEvent::ReasoningDelta {
                            text: text.to_owned(),
                        });
                    }
                }
                _ => {}
            }
        }
        Some("message_stop") => events.push(StreamEvent::Done {
            finish_reason: None,
        }),
        _ => {}
    }
}

#[derive(Default)]
struct CodexStreamState {
    emitted_item_ids: HashSet<String>,
    emitted_anonymous_delta: bool,
    saw_error: bool,
    saw_turn_completed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CodexStreamOutcome {
    Continue,
    Finished,
    Failed,
}

async fn drive_codex(
    mut stdin: ChildStdin,
    stdout: ChildStdout,
    run: &mut CliRun,
    options: &CodexOptions,
) -> Result<(), CoreError> {
    let mut reader = BufReader::new(stdout);
    write_rpc(
        &mut stdin,
        1,
        "initialize",
        json!({"clientInfo": {"name": "branchspace", "version": "0.1.0"}, "capabilities": {}}),
    )
    .await?;
    let _ = read_until_response(&mut reader, &mut stdin, 1, run).await?;
    write_rpc(
        &mut stdin,
        2,
        "thread/start",
        codex_thread_start_params_with_options(run.workspace_dir.as_deref(), options),
    )
    .await?;
    let started = read_until_response(&mut reader, &mut stdin, 2, run).await?;
    let thread_id = started
        .pointer("/result/thread/id")
        .or_else(|| started.pointer("/result/threadId"))
        .and_then(|item| item.as_str())
        .unwrap_or("thread")
        .to_owned();
    let mut turn = json!({
        "threadId": thread_id,
        "input": codex_turn_input(&run.prompt, &run.attachments),
    });
    if let Some(model_id) = run.model_id.as_deref() {
        turn["model"] = json!(model_id);
    }
    write_rpc(&mut stdin, 3, "turn/start", turn).await?;
    let _ = read_until_response(&mut reader, &mut stdin, 3, run).await?;
    let mut line = String::new();
    let mut state = CodexStreamState::default();
    let notified = run.cancel_notify.notified();
    tokio::pin!(notified);
    let mut watch_open = true;
    loop {
        if *run.cancel.borrow() {
            return Ok(());
        }
        line.clear();
        tokio::select! {
            biased;
            _ = &mut notified => return Ok(()),
            changed = run.cancel.changed(), if watch_open => {
                match changed {
                    Ok(()) if *run.cancel.borrow() => return Ok(()),
                    Ok(()) => {}
                    Err(_) => {
                        watch_open = false;
                        if *run.cancel.borrow() {
                            return Ok(());
                        }
                    }
                }
            }
            read = reader.read_line(&mut line) => {
                match read {
                    Ok(0) => {
                        if !state.saw_turn_completed && !*run.cancel.borrow() {
                            let _ = run
                                .events
                                .send(StreamEvent::Error {
                                    message: "Codex exited before completing the turn".to_owned(),
                                })
                                .await;
                            return Err(CoreError::ProcessError);
                        }
                        return Ok(());
                    }
                    Ok(_) => {
                        if handle_codex_line(
                            line.trim_end(),
                            &mut stdin,
                            run,
                            &mut state,
                        )
                        .await?
                        {
                            return Ok(());
                        }
                    }
                    Err(_) => return Err(CoreError::ProcessError),
                }
            }
        }
    }
}

async fn read_until_response(
    reader: &mut BufReader<ChildStdout>,
    stdin: &mut ChildStdin,
    id: u64,
    run: &CliRun,
) -> Result<Value, CoreError> {
    let mut line = String::new();
    let notified = run.cancel_notify.notified();
    tokio::pin!(notified);
    loop {
        if *run.cancel.borrow() {
            return Err(CoreError::ProcessError);
        }
        line.clear();
        tokio::select! {
            biased;
            _ = &mut notified => return Err(CoreError::ProcessError),
            read = reader.read_line(&mut line) => {
                let n = read.map_err(|_| CoreError::ProcessError)?;
                if n == 0 {
                    return Err(CoreError::ProcessError);
                }
                let value: Value = match serde_json::from_str(line.trim_end()) {
                    Ok(value) => value,
                    Err(_) => continue,
                };
                if value.get("method").is_some() && value.get("id").is_some() {
                    handle_codex_request(&value, stdin, run).await?;
                    continue;
                }
                if json_id(&value) == Some(id) {
                    if value.get("error").is_some() {
                        return Err(CoreError::ProcessError);
                    }
                    return Ok(value);
                }
            }
        }
    }
}

async fn handle_codex_line(
    line: &str,
    stdin: &mut ChildStdin,
    run: &CliRun,
    state: &mut CodexStreamState,
) -> Result<bool, CoreError> {
    let Ok(value) = serde_json::from_str::<Value>(line) else {
        return Ok(false);
    };
    if value.get("method").is_some() && value.get("id").is_some() {
        handle_codex_request(&value, stdin, run).await?;
        return Ok(false);
    }
    let method = value
        .get("method")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    let params = value.get("params").cloned().unwrap_or(Value::Null);
    let (events, outcome) = codex_stream_events(method, &params, state);
    for event in events {
        let _ = run.events.send(event).await;
    }
    match outcome {
        CodexStreamOutcome::Continue => Ok(false),
        CodexStreamOutcome::Finished => Ok(true),
        CodexStreamOutcome::Failed => Err(CoreError::ProcessError),
    }
}

fn codex_stream_events(
    method: &str,
    params: &Value,
    state: &mut CodexStreamState,
) -> (Vec<StreamEvent>, CodexStreamOutcome) {
    let method_lower = method.to_ascii_lowercase();
    let mut events = Vec::new();

    if (method_lower.contains("reasoning") && method_lower.contains("delta"))
        || matches!(
            method_lower.as_str(),
            "item/reasoning/textdelta" | "item/reasoning/summarytextdelta"
        )
    {
        if let Some(text) = text_field(params) {
            events.push(StreamEvent::ReasoningDelta { text });
        }
    } else if is_codex_agent_text_delta(&method_lower) {
        if let Some(text) = text_field(params) {
            record_codex_emitted_item(params, state);
            events.push(StreamEvent::TextDelta { text });
        }
    }

    if method_lower == "error" {
        let retry = params.get("willRetry").and_then(Value::as_bool) == Some(true);
        if !retry {
            let message = params
                .pointer("/error/message")
                .or_else(|| params.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Codex reported an error")
                .to_owned();
            events.push(StreamEvent::Error { message });
            state.saw_error = true;
        }
    }

    if method_lower == "item/completed"
        && codex_item_type(params).is_some_and(|item_type| {
            item_type.eq_ignore_ascii_case("agentMessage")
                || item_type.eq_ignore_ascii_case("agent_message")
        })
    {
        let item_id = params
            .pointer("/item/id")
            .or_else(|| params.get("itemId"))
            .or_else(|| params.get("item_id"))
            .and_then(Value::as_str);
        let already_emitted = match item_id {
            Some(id) => state.emitted_item_ids.contains(id),
            None => state.emitted_anonymous_delta,
        };
        if !already_emitted {
            if let Some(text) = params
                .pointer("/item/text")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
                .or_else(|| text_field(params))
            {
                record_codex_emitted_item(params, state);
                events.push(StreamEvent::TextDelta { text });
            }
        }
    }

    if matches!(
        method_lower.as_str(),
        "turn/completed" | "turn/complete" | "response.completed"
    ) {
        state.saw_turn_completed = true;
        let status = params.pointer("/turn/status").and_then(Value::as_str);
        let turn_error = params
            .pointer("/turn/error/message")
            .and_then(Value::as_str);
        let finish = status.map(str::to_owned).or_else(|| {
            params
                .get("finishReason")
                .or_else(|| params.get("finish_reason"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
        let failed = status.is_some_and(|status| {
            status.eq_ignore_ascii_case("failed") || status.eq_ignore_ascii_case("interrupted")
        }) || params
            .pointer("/turn/error")
            .is_some_and(|error| !error.is_null());
        if failed {
            if !state.saw_error {
                events.push(StreamEvent::Error {
                    message: turn_error.unwrap_or("Codex turn failed").to_owned(),
                });
                state.saw_error = true;
            }
            events.push(StreamEvent::Done {
                finish_reason: finish,
            });
            return (events, CodexStreamOutcome::Failed);
        }
        events.push(StreamEvent::Done {
            finish_reason: finish,
        });
        return (events, CodexStreamOutcome::Finished);
    }
    (events, CodexStreamOutcome::Continue)
}

fn is_codex_agent_text_delta(method_lower: &str) -> bool {
    matches!(
        method_lower,
        "item/agentmessage/delta"
            | "codex/event/agent_message_delta"
            | "response.output_text.delta"
            | "agent/delta"
            | "message/delta"
            | "turn/delta"
    )
}

fn record_codex_emitted_item(params: &Value, state: &mut CodexStreamState) {
    if let Some(id) = params
        .get("itemId")
        .or_else(|| params.get("item_id"))
        .or_else(|| params.pointer("/item/id"))
        .and_then(Value::as_str)
    {
        state.emitted_item_ids.insert(id.to_owned());
    } else {
        state.emitted_anonymous_delta = true;
    }
}

fn codex_item_type(params: &Value) -> Option<&str> {
    params
        .get("item")
        .and_then(|item| item.get("type"))
        .or_else(|| params.get("itemType"))
        .or_else(|| params.get("type"))
        .and_then(|item| item.as_str())
}

async fn handle_codex_request(
    value: &Value,
    stdin: &mut ChildStdin,
    run: &CliRun,
) -> Result<(), CoreError> {
    let method = value
        .get("method")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    let id = value.get("id").cloned().unwrap_or(Value::Null);
    if method.to_ascii_lowercase().contains("approval") {
        let params = value.get("params").cloned().unwrap_or(Value::Null);
        let tool_name = params
            .get("toolName")
            .or_else(|| params.get("tool_name"))
            .and_then(|item| item.as_str())
            .unwrap_or("exec");
        let server_id = params
            .get("serverId")
            .or_else(|| params.get("server_id"))
            .and_then(|item| item.as_str())
            .unwrap_or("codex");
        let input = params.get("input").cloned().unwrap_or(params.clone());
        let (request, receiver) = run.approvals.request_approval(
            &run.turn_id,
            server_id,
            tool_name,
            input,
            run.node_id.clone(),
            run.board_id.clone(),
        );
        let _ = run
            .events
            .send(StreamEvent::ApprovalRequest {
                approval: request.clone(),
            })
            .await;
        let decision = receiver.await.unwrap_or(ApprovalDecision::Cancel);
        let word = decision_word(decision);
        let payload = json!({"jsonrpc": "2.0", "id": id, "result": {"decision": word}});
        return write_value(stdin, &payload).await;
    }
    let payload = json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {"code": -32601, "message": "method not found"}
    });
    write_value(stdin, &payload).await
}

fn decision_word(decision: ApprovalDecision) -> &'static str {
    match decision {
        ApprovalDecision::Accept => "accept",
        ApprovalDecision::AcceptForSession => "acceptForSession",
        ApprovalDecision::Decline => "decline",
        ApprovalDecision::Cancel => "cancel",
    }
}

fn text_field(params: &Value) -> Option<String> {
    params
        .get("delta")
        .or_else(|| params.get("text"))
        .and_then(|item| item.as_str())
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn json_id(value: &Value) -> Option<u64> {
    value.get("id").and_then(|item| item.as_u64())
}

async fn write_rpc(
    stdin: &mut ChildStdin,
    id: u64,
    method: &str,
    params: Value,
) -> Result<(), CoreError> {
    write_value(
        stdin,
        &json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}),
    )
    .await
}

async fn write_value(stdin: &mut ChildStdin, value: &Value) -> Result<(), CoreError> {
    let mut line = serde_json::to_vec(value).map_err(|_| CoreError::SerializationError)?;
    line.push(b'\n');
    stdin
        .write_all(&line)
        .await
        .map_err(|_| CoreError::ProcessError)?;
    stdin.flush().await.map_err(|_| CoreError::ProcessError)?;
    Ok(())
}

#[cfg(unix)]
fn current_comm(pid: u32) -> Option<String> {
    let output = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
        .ok()?;
    let comm = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if comm.is_empty() {
        None
    } else {
        Some(comm)
    }
}

#[cfg(windows)]
fn current_comm(pid: u32) -> Option<String> {
    tasklist_image(pid)
}

fn comm_matches(pid: u32, recorded: &str) -> bool {
    if recorded.is_empty() {
        return false;
    }
    current_comm(pid).is_some_and(|current| current == recorded)
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    use nix::sys::signal::kill;
    use nix::unistd::Pid;
    let Ok(raw) = i32::try_from(pid) else {
        return false;
    };
    !matches!(
        kill(Pid::from_raw(raw), None),
        Err(nix::errno::Errno::ESRCH)
    )
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    tasklist_image(pid).is_some()
}

#[cfg(not(any(unix, windows)))]
fn process_alive(_pid: u32) -> bool {
    false
}

#[cfg(not(any(unix, windows)))]
fn current_comm(_pid: u32) -> Option<String> {
    None
}

#[cfg(windows)]
fn process_start_time(pid: u32) -> Option<String> {
    windows_process_start_time(pid)
}

#[cfg(not(windows))]
fn process_start_time(_pid: u32) -> Option<String> {
    None
}

#[allow(clippy::needless_bool)]
fn identity_confirmed(entry: &TrackedProcess) -> bool {
    if !process_alive(entry.pid) || !comm_matches(entry.pid, &entry.comm) {
        return false;
    }
    #[cfg(windows)]
    {
        match (&entry.started_at, process_start_time(entry.pid)) {
            (Some(recorded), Some(current)) => recorded == &current,
            _ => false,
        }
    }
    #[cfg(not(windows))]
    {
        true
    }
}

struct ProbeOutput {
    stdout: String,
    stderr: String,
}

fn cli_binary_name(kind: CliAgentKind) -> &'static str {
    match kind {
        CliAgentKind::ClaudeCode => "claude",
        CliAgentKind::Codex => "codex",
    }
}

fn probe_agent(kind: CliAgentKind, name: &str, override_path: Option<&str>) -> CliAgentStatus {
    let Some(path) = resolve_cli_binary_with_override(override_path, name) else {
        return CliAgentStatus {
            agent: kind,
            installed: false,
            version: None,
            authenticated: false,
            account_label: None,
            binary_path: None,
        };
    };
    let binary_path = path.to_string_lossy().into_owned();
    let Some(version) = probe_version(&path) else {
        return CliAgentStatus {
            agent: kind,
            installed: false,
            version: None,
            authenticated: false,
            account_label: None,
            binary_path: Some(binary_path),
        };
    };
    let (authenticated, account_label) = probe_agent_auth(kind, &path);
    CliAgentStatus {
        agent: kind,
        installed: true,
        version: Some(version),
        authenticated,
        account_label,
        binary_path: Some(binary_path),
    }
}

fn probe_agent_auth(kind: CliAgentKind, path: &Path) -> (bool, Option<String>) {
    match kind {
        CliAgentKind::ClaudeCode => {
            let Some(output) = run_probe_command(path, &["auth", "status"], Duration::from_secs(4))
            else {
                return (false, None);
            };
            parse_claude_auth_status_json(&output.stdout)
        }
        CliAgentKind::Codex => {
            let Some(output) =
                run_probe_command(path, &["login", "status"], Duration::from_secs(4))
            else {
                return (false, None);
            };
            let auth_json = read_codex_auth_json();
            parse_codex_login_status(&output.stdout, &output.stderr, auth_json.as_deref())
        }
    }
}

fn run_probe_command(path: &Path, args: &[&str], timeout: Duration) -> Option<ProbeOutput> {
    let mut command = std::process::Command::new(path);
    command.args(args);
    configure_child_command(&mut command);
    command.env_clear();
    for (key, value) in build_sanitized_env(&[]) {
        command.env(key, value);
    }
    command.stdin(std::process::Stdio::null());
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::piped());
    let child = command.spawn().ok()?;
    let pid = child.id();
    let (sender, receiver) = std_mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(child.wait_with_output());
    });
    match receiver.recv_timeout(timeout) {
        Ok(Ok(output)) => Some(ProbeOutput {
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        }),
        _ => {
            let _ = kill_process_group(pid);
            None
        }
    }
}

fn parse_claude_auth_status_json(stdout: &str) -> (bool, Option<String>) {
    let trimmed = stdout.trim();
    let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
        if trimmed.to_lowercase().contains("logged in") {
            return (true, Some("Claude 구독 로그인됨".to_owned()));
        }
        return (false, None);
    };
    if !value
        .get("loggedIn")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return (false, None);
    }
    let email = value
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let plan = value
        .get("planTier")
        .and_then(Value::as_str)
        .or_else(|| value.get("subscriptionType").and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let label = match (email, plan) {
        (Some(email), Some(plan)) => Some(format!("{email} · {plan}")),
        (Some(email), None) => Some(email.to_owned()),
        _ => Some("Claude 구독 로그인됨".to_owned()),
    };
    (true, label)
}

fn decode_jwt_payload(token: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    let mut segments = token.split('.');
    let _header = segments.next()?;
    let payload = segments.next()?;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()
        .or_else(|| {
            base64::engine::general_purpose::URL_SAFE
                .decode(payload)
                .ok()
        })
}

fn chatgpt_plan_type(payload: &Value) -> Option<&str> {
    payload
        .get("https://api.openai.com/auth")
        .and_then(|value| value.get("chatgpt_plan_type"))
        .and_then(Value::as_str)
        .or_else(|| {
            payload
                .get("https://api.openai.com/auth.chatgpt_plan_type")
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn codex_account_label_from_auth_json(raw: &str) -> Option<String> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let id_token = value
        .get("tokens")
        .and_then(|tokens| tokens.get("id_token"))
        .or_else(|| value.get("id_token"))
        .or_else(|| value.get("idToken"))
        .and_then(Value::as_str)?;
    let payload = decode_jwt_payload(id_token)?;
    let payload: Value = serde_json::from_slice(&payload).ok()?;
    let email = payload
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let plan = chatgpt_plan_type(&payload);
    match (email, plan) {
        (Some(email), Some(plan)) => Some(format!("{email} · {plan}")),
        (Some(email), None) => Some(email.to_owned()),
        (None, Some(plan)) => Some(plan.to_owned()),
        (None, None) => None,
    }
}

fn read_codex_auth_json() -> Option<String> {
    let home = home_dir()?;
    std::fs::read_to_string(home.join(".codex").join("auth.json")).ok()
}

fn parse_codex_login_status(
    stdout: &str,
    stderr: &str,
    auth_json: Option<&str>,
) -> (bool, Option<String>) {
    let combined = format!("{stdout}\n{stderr}");
    let lower = combined.to_lowercase();
    let negative = lower.contains("not logged in")
        || lower.contains("not signed in")
        || lower.contains("logged out");
    if !lower.contains("logged in") || negative {
        return (false, None);
    }
    if let Some(label) = auth_json.and_then(codex_account_label_from_auth_json) {
        return (true, Some(label));
    }
    if lower.contains("api key") {
        return (true, Some("API 키 로그인됨".to_owned()));
    }
    if lower.contains("chatgpt") {
        return (true, Some("ChatGPT 구독 로그인됨".to_owned()));
    }
    let first_line = combined
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_owned);
    (true, first_line)
}

fn probe_version(path: &Path) -> Option<String> {
    let mut command = std::process::Command::new(path);
    command.arg("--version");
    configure_child_command(&mut command);
    command.env_clear();
    for (key, value) in build_sanitized_env(&[]) {
        command.env(key, value);
    }
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::null());
    let child = command.spawn().ok()?;
    let pid = child.id();
    let (sender, receiver) = std_mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(child.wait_with_output());
    });
    match receiver.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(output)) if output.status.success() => {
            let text = String::from_utf8_lossy(&output.stdout);
            let line = text.lines().next().unwrap_or("").trim();
            if line.is_empty() {
                Some("unknown".to_owned())
            } else {
                Some(line.to_owned())
            }
        }
        _ => {
            let _ = kill_process_group(pid);
            None
        }
    }
}

fn configure_child_command(command: &mut std::process::Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = command;
    }
}

fn open_private_new(path: &Path) -> Result<std::fs::File, CoreError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map_err(|_| CoreError::IoError)
}

#[cfg(unix)]
fn restrict_private_file(file: &std::fs::File) -> Result<(), CoreError> {
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))
        .map_err(|_| CoreError::IoError)
}

#[cfg(windows)]
fn hidden_command(program: &str) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut command = std::process::Command::new(program);
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(windows)]
fn tasklist_image(pid: u32) -> Option<String> {
    if pid <= 1 {
        return None;
    }
    let output = hidden_command("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let fields = csv_fields(line.trim());
        if fields.len() < 2 {
            continue;
        }
        if fields[1] == pid.to_string() && !fields[0].is_empty() {
            return Some(fields[0].clone());
        }
    }
    None
}

#[cfg(windows)]
fn windows_process_start_time(pid: u32) -> Option<String> {
    tasklist_image(pid)?;
    let script = format!(
        "(Get-CimInstance Win32_Process -Filter \"ProcessId={pid}\").CreationDate.ToFileTime()"
    );
    let output = hidden_command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let token = text.trim();
    if token.is_empty() || !token.chars().all(|ch| ch.is_ascii_digit()) {
        None
    } else {
        Some(token.to_owned())
    }
}

#[cfg(windows)]
fn csv_fields(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '"' if in_quotes && chars.peek() == Some(&'"') => {
                current.push('"');
                let _ = chars.next();
            }
            '"' => in_quotes = !in_quotes,
            ',' if !in_quotes => fields.push(std::mem::take(&mut current)),
            _ => current.push(ch),
        }
    }
    fields.push(current);
    fields
}

fn is_secret_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    upper.contains("SECRET")
        || upper.contains("TOKEN")
        || upper.contains("PASSWORD")
        || upper.contains("API_KEY")
        || upper.contains("CREDENTIAL")
        || upper.contains("KEYCHAIN")
        || upper.ends_with("_KEY")
}

fn model_regex() -> Result<&'static Regex, CoreError> {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    if let Some(regex) = REGEX.get() {
        return Ok(regex);
    }
    let regex = Regex::new(MODEL_PATTERN).map_err(|_| CoreError::InvalidId)?;
    let _ = REGEX.set(regex);
    REGEX.get().ok_or(CoreError::InvalidId)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    use serde_json::json;

    #[cfg(unix)]
    use nix::sys::signal::{kill, killpg};
    #[cfg(unix)]
    use nix::unistd::Pid;
    #[cfg(unix)]
    use std::os::unix::process::CommandExt;

    #[cfg(unix)]
    fn control() -> (watch::Sender<bool>, watch::Receiver<bool>, Arc<Notify>) {
        let (sender, receiver) = watch::channel(false);
        (sender, receiver, Arc::new(Notify::new()))
    }

    #[cfg(unix)]
    fn script(contents: &str) -> PathBuf {
        use std::os::unix::fs::OpenOptionsExt;
        let path = std::env::temp_dir().join(format!("branchspace-fake-{}", uuid::Uuid::new_v4()));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&path)
            .expect("script");
        file.write_all(contents.as_bytes()).expect("write script");
        path
    }

    #[test]
    fn claude_prompt_line_keeps_legacy_format_without_images() {
        let bytes = claude_prompt_line("hello").expect("line");
        let value: Value = serde_json::from_slice(&bytes).expect("json");
        assert_eq!(
            value,
            json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [{"type": "text", "text": "hello"}]
                }
            })
        );
    }

    #[test]
    fn claude_prompt_line_with_images_builds_image_plus_text_array() {
        let attachments = vec![CliAttachment::image(
            "image/png".to_owned(),
            "QUJD".to_owned(),
            PathBuf::from("/tmp/red.png"),
            "Red".to_owned(),
        )];
        let bytes = claude_prompt_line_with_attachments("describe", &attachments).expect("line");
        let value: Value = serde_json::from_slice(&bytes).expect("json");
        let content = value
            .pointer("/message/content")
            .and_then(|content| content.as_array())
            .expect("content array");
        assert_eq!(content.len(), 2);
        assert_eq!(content[0]["type"], json!("image"));
        assert_eq!(content[0]["source"]["type"], json!("base64"));
        assert_eq!(content[0]["source"]["media_type"], json!("image/png"));
        assert_eq!(content[0]["source"]["data"], json!("QUJD"));
        assert_eq!(content[1], json!({"type": "text", "text": "describe"}));
    }

    #[test]
    fn codex_turn_input_builds_local_image_plus_text_array() {
        let attachments = vec![CliAttachment::image(
            "image/png".to_owned(),
            "QUJD".to_owned(),
            PathBuf::from("/tmp/red.png"),
            "Red".to_owned(),
        )];
        let input = codex_turn_input("describe", &attachments);
        let items = input.as_array().expect("array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["type"], json!("localImage"));
        assert_eq!(items[0]["path"], json!("/tmp/red.png"));
        assert_eq!(items[1], json!({"type": "text", "text": "describe"}));
        let empty = codex_turn_input("describe", &[]);
        assert_eq!(empty, json!([{"type": "text", "text": "describe"}]));
    }

    #[test]
    fn claude_extra_dirs_are_deduplicated() {
        let args = claude_extra_dir_args(&[
            PathBuf::from("/tmp/assets"),
            PathBuf::from("/tmp/assets"),
            PathBuf::from("/tmp/files"),
        ]);
        assert_eq!(
            args,
            vec![
                "--add-dir".to_owned(),
                "/tmp/assets".to_owned(),
                "--add-dir".to_owned(),
                "/tmp/files".to_owned(),
            ]
        );
    }

    #[test]
    fn codex_model_list_parser_keeps_latest_per_family_and_skips_hidden() {
        let payload = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "result": {
                "data": [
                    {"id": "gpt-5.6-sol", "hidden": false},
                    {"id": "gpt-6-astra", "hidden": false},
                    {"id": "gpt-6.2-sol", "hidden": false},
                    {"id": "gpt-5.6-terra", "hidden": false},
                    {"id": "gpt-5.6-luna", "hidden": true},
                    {"id": "gpt-5.6-luna", "hidden": false},
                    {"id": "codex-auto-review", "hidden": false},
                    {"id": "gpt-reserve", "hidden": false},
                ]
            }
        });
        let parsed = parse_codex_model_list_response(&payload);
        let ids: Vec<&str> = parsed.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "gpt-6.2-sol",
                "gpt-6-astra",
                "gpt-5.6-terra",
                "gpt-5.6-luna"
            ]
        );
        assert!(parsed.iter().all(|(_, name)| name.starts_with("GPT-")));
    }

    #[test]
    fn model_ids_and_sanitized_env() {
        assert!(validate_model_id("gpt-4o").is_ok());
        assert!(validate_model_id("claude-sonnet-4-5").is_ok());
        assert!(validate_model_id("vendor/model:latest").is_ok());
        assert!(validate_model_id("-gpt").is_err());
        assert!(validate_model_id("").is_err());
        assert!(validate_model_id("has space").is_err());
        assert!(validate_model_id("semi;colon").is_err());
        let env = build_sanitized_env(&[
            ("NODE_OPTIONS", "--inspect"),
            ("DYLD_INSERT_LIBRARIES", "evil"),
            ("ELECTRON_RUN_AS_NODE", "1"),
            ("CLAUDECODE", "1"),
            ("MCP_TOOL_TIMEOUT", "900000"),
            ("API_KEY", "secret"),
            ("TERM", "xterm-256color"),
        ]);
        assert!(env.iter().all(|(key, _)| key != "NODE_OPTIONS"));
        assert!(env.iter().all(|(key, _)| !key.starts_with("DYLD_")));
        assert!(env.iter().all(|(key, _)| key != "ELECTRON_RUN_AS_NODE"));
        assert!(env.iter().all(|(key, _)| !key.starts_with("CLAUDECODE")));
        assert!(env.iter().all(|(key, _)| key != "API_KEY"));
        assert!(env
            .iter()
            .any(|(key, value)| key == "TERM" && value == "dumb"));
        assert!(env
            .iter()
            .any(|(key, value)| key == "MCP_TOOL_TIMEOUT" && value == "900000"));
        let map: HashMap<_, _> = env.iter().cloned().collect();
        assert_eq!(map.get("TERM").map(String::as_str), Some("dumb"));
    }

    #[test]
    fn command_lines_never_skip_permissions() {
        let path = Path::new("/tmp/mcp.json");
        let args = claude_command_args(path, Some("gpt-4o")).expect("args");
        let joined = args.join(" ");
        assert!(args.iter().any(|arg| arg == "--include-partial-messages"));
        assert!(joined.contains("--permission-prompt-tool mcp__branchspace_board__approval_prompt"));
        assert!(joined.contains("--permission-mode default"));
        assert!(joined.contains("--strict-mcp-config"));
        assert!(joined.contains("stream-json"));
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--setting-sources" && pair[1].is_empty()));
        assert!(!joined.contains("dangerously-skip-permissions"));
        assert!(claude_command_args(path, Some("-bad")).is_err());
        let codex = codex_command_args("http://127.0.0.1:9/mcp/board");
        let joined = codex.join(" ");
        assert!(joined.contains("app-server"));
        assert!(joined.contains("approval_policy=\"on-request\""));
        assert!(joined.contains("sandbox_mode=\"workspace-write\""));
        assert!(joined.contains("mcp_servers.branchspace_board.tool_timeout_sec=900"));
        assert!(joined.contains("mcp_servers.branchspace_board.url=http://127.0.0.1:9/mcp/board"));
        assert!(joined.contains("bearer_token_env_var=BRANCHSPACE_BOARD_TOKEN"));
        assert!(!joined.contains("bearer_token="));
        assert!(!joined.contains("dangerously-skip-permissions"));
        let workspace = Path::new("/tmp/branchspace-work");
        let params = codex_thread_start_params(Some(workspace));
        assert_eq!(params["approvalPolicy"], json!("on-request"));
        assert_eq!(params["sandbox"], json!("workspace-write"));
        assert_eq!(params["approvalsReviewer"], json!("user"));
        assert_eq!(params["cwd"], json!("/tmp/branchspace-work"));
    }

    #[test]
    fn codex_item_completed_user_message_does_not_finish_turn() {
        let mut state = CodexStreamState::default();
        let (events, outcome) = codex_stream_events(
            "item/completed",
            &json!({"item": {"type": "userMessage", "text": "hello"}}),
            &mut state,
        );
        assert!(events.is_empty());
        assert_eq!(outcome, CodexStreamOutcome::Continue);

        let (events, outcome) = codex_stream_events(
            "item/agentMessage/delta",
            &json!({"itemId": "msg_1", "delta": "Hi"}),
            &mut state,
        );
        assert!(state.emitted_item_ids.contains("msg_1"));
        assert_eq!(
            events,
            vec![StreamEvent::TextDelta {
                text: "Hi".to_owned()
            }]
        );
        assert_eq!(outcome, CodexStreamOutcome::Continue);

        let (events, outcome) = codex_stream_events(
            "turn/completed",
            &json!({"threadId": "thread", "turn": {"id": "turn_1", "status": "completed", "error": null}}),
            &mut state,
        );
        assert!(matches!(
            events.as_slice(),
            [StreamEvent::Done { finish_reason: Some(reason) }] if reason == "completed"
        ));
        assert_eq!(outcome, CodexStreamOutcome::Finished);
        assert!(state.saw_turn_completed);
    }

    #[test]
    fn codex_completed_agent_message_is_a_text_fallback() {
        let mut state = CodexStreamState::default();
        let (events, outcome) = codex_stream_events(
            "item/completed",
            &json!({"item": {"id": "msg_9", "type": "agentMessage", "text": "final answer"}}),
            &mut state,
        );
        assert!(state.emitted_item_ids.contains("msg_9"));
        assert_eq!(
            events,
            vec![StreamEvent::TextDelta {
                text: "final answer".to_owned()
            }]
        );
        assert_eq!(outcome, CodexStreamOutcome::Continue);
    }

    #[test]
    fn codex_ignores_command_and_file_output_deltas_and_preserves_agent_text() {
        let mut state = CodexStreamState::default();
        let mut text = Vec::new();
        let fixtures = [
            (
                "item/completed",
                json!({"item": {"type": "userMessage", "text": "run the command"}}),
            ),
            (
                "item/agentMessage/delta",
                json!({"itemId": "msg_1", "delta": "Hello"}),
            ),
            (
                "item/commandExecution/outputDelta",
                json!({"itemId": "cmd_1", "delta": "MUST NOT BE TEXT"}),
            ),
            (
                "item/fileChange/outputDelta",
                json!({"itemId": "file_1", "delta": "MUST NOT BE TEXT"}),
            ),
            ("item/plan/delta", json!({"delta": "MUST NOT BE TEXT"})),
            (
                "item/completed",
                json!({"item": {"id": "msg_1", "type": "agentMessage", "text": "Hello"}}),
            ),
            (
                "item/agentMessage/delta",
                json!({"itemId": "msg_2", "delta": " World"}),
            ),
            (
                "item/completed",
                json!({"item": {"id": "msg_2", "type": "agentMessage", "text": " World"}}),
            ),
            (
                "item/completed",
                json!({"item": {"id": "msg_3", "type": "agentMessage", "text": "fallback"}}),
            ),
        ];
        for (method, params) in fixtures {
            let (events, outcome) = codex_stream_events(method, &params, &mut state);
            assert_eq!(outcome, CodexStreamOutcome::Continue);
            for event in events {
                if let StreamEvent::TextDelta { text: delta } = event {
                    text.push(delta);
                }
            }
        }
        assert_eq!(
            text,
            vec![
                "Hello".to_owned(),
                " World".to_owned(),
                "fallback".to_owned()
            ]
        );
        let (events, outcome) = codex_stream_events(
            "turn/completed",
            &json!({"threadId": "thread", "turn": {"id": "turn_1", "status": "completed", "error": null}}),
            &mut state,
        );
        assert_eq!(outcome, CodexStreamOutcome::Finished);
        assert!(matches!(events.as_slice(), [StreamEvent::Done { .. }]));
    }

    #[test]
    fn codex_failed_turn_and_error_emit_error_and_fail() {
        let mut state = CodexStreamState::default();
        let (events, outcome) = codex_stream_events(
            "error",
            &json!({
                "error": {"message": "model not found", "codexErrorInfo": "modelNotFound"},
                "willRetry": false,
                "threadId": "thread",
                "turnId": "turn_1"
            }),
            &mut state,
        );
        assert_eq!(outcome, CodexStreamOutcome::Continue);
        assert!(state.saw_error);
        assert!(matches!(
            events.as_slice(),
            [StreamEvent::Error { message }] if message == "model not found"
        ));

        let (events, outcome) = codex_stream_events(
            "turn/completed",
            &json!({
                "threadId": "thread",
                "turn": {"id": "turn_1", "status": "failed", "error": {"message": "model not found"}}
            }),
            &mut state,
        );
        assert_eq!(outcome, CodexStreamOutcome::Failed);
        assert!(state.saw_turn_completed);
        assert!(matches!(
            events.as_slice(),
            [StreamEvent::Done { finish_reason: Some(reason) }] if reason == "failed"
        ));
    }

    #[test]
    fn claude_partial_stream_emits_text_without_duplication() {
        let mut saw_stream_text = false;
        let lines = [
            json!({"type":"stream_event","event":{"type":"message_start"}}).to_string(),
            json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}).to_string(),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}]}}).to_string(),
            json!({"type":"result","subtype":"success","result":"Hello"}).to_string(),
        ];
        let text: Vec<String> = lines
            .iter()
            .flat_map(|line| parse_claude_stream_line(line, &mut saw_stream_text))
            .filter_map(|event| match event {
                StreamEvent::TextDelta { text } => Some(text),
                _ => None,
            })
            .collect();
        assert_eq!(text, vec!["Hel".to_owned()]);
        assert!(!saw_stream_text);
    }

    #[test]
    fn claude_assistant_only_stream_emits_text_blocks() {
        let mut saw_stream_text = false;
        let events = parse_claude_stream_line(
            &json!({"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}]}})
                .to_string(),
            &mut saw_stream_text,
        );
        assert_eq!(
            events,
            vec![StreamEvent::TextDelta {
                text: "Hello".to_owned()
            }]
        );
        assert!(!saw_stream_text);
    }

    #[test]
    fn claude_reader_args_are_strict_and_read_only() {
        let options = ClaudeCodeOptions::default();
        let args = claude_reader_command_args_with_options(None, &options).expect("reader args");
        let joined = args.join(" ");
        assert!(args
            .windows(2)
            .any(|pair| pair[0] == "--tools" && pair[1] == "Read"));
        assert!(joined.contains("--permission-mode plan"));
        assert!(joined.contains("--strict-mcp-config"));
        assert!(!joined.contains("--permission-prompt-tool"));
        assert!(!joined.contains("--mcp-config"));
    }

    #[test]
    fn option_aware_command_args_respect_permission_and_policy_values() {
        let path = Path::new("/tmp/mcp.json");
        let claude = ClaudeCodeOptions {
            permission_mode: ClaudePermissionMode::AcceptEdits,
            max_turns: 100,
            cli_path: None,
        };
        let args = claude_command_args_with_options(path, None, &claude).expect("claude args");
        let joined = args.join(" ");
        assert!(joined.contains("--permission-mode acceptEdits"));
        assert!(joined.contains("--max-turns 100"));
        let plan = ClaudeCodeOptions {
            permission_mode: ClaudePermissionMode::Plan,
            max_turns: 1,
            cli_path: None,
        };
        let args = claude_command_args_with_options(path, None, &plan).expect("plan args");
        assert!(args.join(" ").contains("--permission-mode plan"));
        assert!(args.join(" ").contains("--max-turns 1"));
        let unlimited = ClaudeCodeOptions {
            max_turns: 0,
            ..ClaudeCodeOptions::default()
        };
        let args =
            claude_command_args_with_options(path, None, &unlimited).expect("unlimited args");
        assert!(!args.join(" ").contains("--max-turns"));
        for max_turns in [100, 500, 10_000] {
            let options = ClaudeCodeOptions {
                max_turns,
                ..ClaudeCodeOptions::default()
            };
            let args =
                claude_command_args_with_options(path, None, &options).expect("bounded args");
            assert!(args.join(" ").contains(&format!("--max-turns {max_turns}")));
        }
        let too_many = ClaudeCodeOptions {
            max_turns: 10_001,
            ..ClaudeCodeOptions::default()
        };
        assert_eq!(
            claude_command_args_with_options(path, None, &too_many),
            Err(CoreError::ProcessError)
        );

        let codex = CodexOptions {
            approval_policy: CodexApprovalPolicy::Untrusted,
            sandbox_mode: CodexSandboxMode::ReadOnly,
            cli_path: None,
        };
        let args = codex_command_args_with_options("http://127.0.0.1:9/mcp/board", &[], &codex);
        let joined = args.join(" ");
        assert!(joined.contains("approval_policy=\"untrusted\""));
        assert!(joined.contains("sandbox_mode=\"read-only\""));
        let params = codex_thread_start_params_with_options(None, &codex);
        assert_eq!(params["approvalPolicy"], json!("untrusted"));
        assert_eq!(params["sandbox"], json!("read-only"));
        let full = CodexOptions {
            approval_policy: CodexApprovalPolicy::Never,
            sandbox_mode: CodexSandboxMode::DangerFullAccess,
            cli_path: None,
        };
        let joined =
            codex_command_args_with_options("http://127.0.0.1:9/mcp/board", &[], &full).join(" ");
        assert!(joined.contains("approval_policy=\"never\""));
        assert!(joined.contains("sandbox_mode=\"danger-full-access\""));
        let params = codex_thread_start_params_with_options(None, &full);
        assert_eq!(params["approvalPolicy"], json!("never"));
        assert_eq!(params["sandbox"], json!("danger-full-access"));
    }

    #[test]
    fn option_cli_path_is_validated_and_takes_precedence() {
        let binary =
            std::env::temp_dir().join(format!("branchspace-cli-path-{}", uuid::Uuid::new_v4()));
        std::fs::write(&binary, b"#!/bin/sh\n").expect("fake binary");
        let fallback = std::env::temp_dir().join("branchspace-missing-fallback");
        let resolved = resolve_agent_binary(
            Some(fallback.as_path()),
            Some(binary.to_string_lossy().as_ref()),
            "claude",
        )
        .expect("option binary");
        assert_eq!(resolved, binary);
        assert!(resolve_agent_binary(Some(fallback.as_path()), Some("   "), "claude").is_err());
        assert!(resolve_agent_binary(Some(fallback.as_path()), Some("\0bad"), "claude").is_err());
        let missing =
            std::env::temp_dir().join(format!("branchspace-missing-cli-{}", uuid::Uuid::new_v4()));
        assert!(
            resolve_agent_binary(None, Some(missing.to_string_lossy().as_ref()), "claude").is_err()
        );
        let _ = std::fs::remove_file(binary);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn option_aware_run_uses_configured_cli_path_and_args() {
        let captured =
            std::env::temp_dir().join(format!("branchspace-claude-args-{}", uuid::Uuid::new_v4()));
        let binary = script(&format!(
            "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' \"$*\" > '{}'\nprintf '%s\\n' '{{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"ok\"}}'\n",
            captured.display()
        ));
        let dir =
            std::env::temp_dir().join(format!("branchspace-claude-opts-{}", uuid::Uuid::new_v4()));
        let (keep, cancel, notify) = control();
        let (tx, _rx) = mpsc::channel(4);
        run_claude_code_with_options(
            CliRun {
                prompt: "Hi".into(),
                model_id: None,
                board_mcp_url: "http://127.0.0.1:9/mcp/board".into(),
                board_mcp_token: "token".into(),
                turn_id: "turn-options".into(),
                events: tx,
                cancel,
                cancel_notify: notify,
                binary: None,
                approvals: Arc::new(ApprovalRegistry::new()),
                mcp_config_dir: Some(dir.clone()),
                workspace_dir: None,
                reaper: None,
                board_id: None,
                node_id: None,
                extra_mcp: Vec::new(),
                attachments: Vec::new(),
                extra_dirs: Vec::new(),
                reader_only: false,
            },
            ClaudeCodeOptions {
                permission_mode: ClaudePermissionMode::Plan,
                max_turns: 3,
                cli_path: Some(binary.to_string_lossy().into_owned()),
            },
        )
        .await
        .expect("claude options run");
        drop(keep);
        let args = std::fs::read_to_string(&captured).expect("captured args");
        assert!(args.contains("--permission-mode plan"));
        assert!(args.contains("--max-turns 3"));
        let _ = std::fs::remove_file(captured);
        let _ = std::fs::remove_file(binary);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn option_aware_codex_run_sends_thread_start_options() {
        let captured =
            std::env::temp_dir().join(format!("branchspace-codex-thread-{}", uuid::Uuid::new_v4()));
        let binary = script(&format!(
            r#"#!/bin/bash
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  method=$(printf '%s\n' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
  case "$method" in
    initialize)
      printf '%s\n' "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{}}}}"
      ;;
    thread/start)
      printf '%s\n' "$line" > '{}'
      printf '%s\n' "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"threadId\":\"thr_opts\"}}}}"
      ;;
    turn/start)
      printf '%s\n' "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"status\":\"started\"}}}}"
      printf '%s\n' '{{"jsonrpc":"2.0","method":"turn/completed","params":{{"finishReason":"stop"}}}}'
      ;;
  esac
done
"#,
            captured.display()
        ));
        let (keep, cancel, notify) = control();
        let (tx, _rx) = mpsc::channel(4);
        run_codex_app_server_with_options(
            CliRun {
                prompt: "Hi".into(),
                model_id: None,
                board_mcp_url: "http://127.0.0.1:9/mcp/board".into(),
                board_mcp_token: "token".into(),
                turn_id: "turn-codex-options".into(),
                events: tx,
                cancel,
                cancel_notify: notify,
                binary: None,
                approvals: Arc::new(ApprovalRegistry::new()),
                mcp_config_dir: None,
                workspace_dir: Some(std::env::temp_dir()),
                reaper: None,
                board_id: Some("board-1".into()),
                node_id: Some("node-1".into()),
                extra_mcp: Vec::new(),
                attachments: Vec::new(),
                extra_dirs: Vec::new(),
                reader_only: false,
            },
            CodexOptions {
                approval_policy: CodexApprovalPolicy::Never,
                sandbox_mode: CodexSandboxMode::DangerFullAccess,
                cli_path: Some(binary.to_string_lossy().into_owned()),
            },
        )
        .await
        .expect("codex options run");
        drop(keep);
        let thread_start = std::fs::read_to_string(&captured).expect("thread start");
        assert!(thread_start.contains("\"approvalPolicy\":\"never\""));
        assert!(thread_start.contains("\"sandbox\":\"danger-full-access\""));
        let _ = std::fs::remove_file(captured);
        let _ = std::fs::remove_file(binary);
    }

    #[cfg(unix)]
    #[test]
    fn mcp_config_is_created_mode_0600_and_removed() {
        use std::os::unix::fs::PermissionsExt;
        let dir =
            std::env::temp_dir().join(format!("branchspace-mcp-dir-{}", uuid::Uuid::new_v4()));
        let path =
            write_mcp_config(&dir, "http://127.0.0.1:9/mcp/board", "token", &[]).expect("config");
        let mode = std::fs::metadata(&path).expect("meta").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let _cleanup = RemoveFile(path.clone());
        drop(_cleanup);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn kill_process_group_and_pidfile_reaper() {
        let mut command = std::process::Command::new("sleep");
        command.arg("30");
        command.process_group(0);
        let mut child = command.spawn().expect("sleep");
        let pid = child.id();
        kill_process_group(pid).expect("kill");
        let _ = child.wait();
        assert!(!process_alive(pid));

        let mut command = std::process::Command::new("sleep");
        command.arg("30");
        command.process_group(0);
        let mut child = command.spawn().expect("sleep");
        let pid = child.id();
        let root = std::env::temp_dir().join(format!("branchspace-pids-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("dir");
        let comm = current_comm(pid).expect("comm");
        let planted = root.join("pids.json");
        std::fs::write(
            &planted,
            serde_json::to_vec(&json!({"processes":[{"pid": pid, "comm": comm}]})).expect("json"),
        )
        .expect("plant");
        let reaper = PidfileReaper::open(&root).expect("reaper");
        let _ = child.wait();
        assert!(!process_alive(pid));
        assert!(reaper.tracked_pids().expect("pids").is_empty());

        let mut command = std::process::Command::new("sleep");
        command.arg("30");
        command.process_group(0);
        let mut reused = command.spawn().expect("sleep");
        let reused_pid = reused.id();
        reaper.track(reused_pid).expect("track");
        std::fs::write(
            reaper.path.clone(),
            serde_json::to_vec(
                &json!({"processes":[{"pid": reused_pid, "comm": "not-the-process"}]}),
            )
            .expect("json"),
        )
        .expect("rewrite");
        reaper.reap_stale().expect("reap");
        assert!(process_alive(reused_pid));
        kill_process_group(reused_pid).expect("cleanup");
        let _ = reused.wait();
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn detects_cli_agents_without_panicking() {
        let statuses = detect_cli_agents();
        assert_eq!(statuses.len(), 2);
        assert_eq!(statuses[0].agent, CliAgentKind::ClaudeCode);
        assert_eq!(statuses[1].agent, CliAgentKind::Codex);
    }

    #[test]
    fn enriched_cli_search_dirs_combines_path_without_duplicates() {
        let dirs = enriched_cli_search_dirs();
        let unique: HashSet<PathBuf> = dirs.iter().cloned().collect();
        assert_eq!(unique.len(), dirs.len(), "search dirs must be deduplicated");

        let mut expected = Vec::new();
        let mut seen = HashSet::new();
        if let Some(path) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path) {
                if dir.as_os_str().is_empty() {
                    continue;
                }
                if seen.insert(dir.clone()) {
                    expected.push(dir);
                }
            }
        }
        assert_eq!(&dirs[..expected.len()], expected.as_slice());

        #[cfg(unix)]
        {
            assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
            assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
        }
        assert!(!enriched_path_env().is_empty());
    }

    #[test]
    fn parse_claude_auth_status_json_extracts_public_metadata() {
        let (authenticated, label) = parse_claude_auth_status_json(
            r#"{"loggedIn":true,"email":"user@example.com","subscriptionType":"max_20x","accessToken":"SECRET"}"#,
        );
        assert!(authenticated);
        assert_eq!(label.as_deref(), Some("user@example.com · max_20x"));
        assert!(!label.as_deref().unwrap_or_default().contains("SECRET"));

        let (authenticated, label) =
            parse_claude_auth_status_json(r#"{"loggedIn":true,"planTier":"pro"}"#);
        assert!(authenticated);
        assert_eq!(label.as_deref(), Some("Claude 구독 로그인됨"));

        let (authenticated, label) = parse_claude_auth_status_json(r#"{"loggedIn":false}"#);
        assert!(!authenticated);
        assert!(label.is_none());

        let (authenticated, label) = parse_claude_auth_status_json("not json");
        assert!(!authenticated);
        assert!(label.is_none());
    }

    fn fake_jwt(payload: &Value) -> String {
        use base64::Engine as _;
        let encode = |value: &[u8]| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value);
        format!(
            "{}.{}.{}",
            encode(br#"{"alg":"none"}"#),
            encode(payload.to_string().as_bytes()),
            "signature-should-not-leak"
        )
    }

    #[test]
    fn parse_codex_login_status_reads_jwt_without_leaking_tokens() {
        let payload = json!({
            "email": "user@example.com",
            "https://api.openai.com/auth": {"chatgpt_plan_type": "plus"}
        });
        let id_token = fake_jwt(&payload);
        let auth_json = json!({
            "tokens": {
                "id_token": id_token,
                "access_token": "ACCESS_SECRET",
                "refresh_token": "REFRESH_SECRET"
            }
        })
        .to_string();
        let (authenticated, label) =
            parse_codex_login_status("Logged in to ChatGPT\n", "", Some(&auth_json));
        assert!(authenticated);
        assert_eq!(label.as_deref(), Some("user@example.com · plus"));
        let label = label.unwrap_or_default();
        assert!(!label.contains("SECRET"));
        assert!(!label.contains("signature"));

        let flat_payload = json!({
            "email": "flat@example.com",
            "https://api.openai.com/auth.chatgpt_plan_type": "pro"
        });
        let flat_auth = json!({"id_token": fake_jwt(&flat_payload)}).to_string();
        let (authenticated, label) = parse_codex_login_status("Logged in", "", Some(&flat_auth));
        assert!(authenticated);
        assert_eq!(label.as_deref(), Some("flat@example.com · pro"));
    }

    #[test]
    fn parse_codex_login_status_maps_fallback_labels() {
        let (authenticated, label) =
            parse_codex_login_status("Logged in using an API key", "", None);
        assert!(authenticated);
        assert_eq!(label.as_deref(), Some("API 키 로그인됨"));

        let (authenticated, label) = parse_codex_login_status("", "Logged in to ChatGPT", None);
        assert!(authenticated);
        assert_eq!(label.as_deref(), Some("ChatGPT 구독 로그인됨"));

        let (authenticated, label) = parse_codex_login_status("Not logged in", "", None);
        assert!(!authenticated);
        assert!(label.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn chatgpt_codex_binary_prefers_bundled_app_over_homebrew() {
        let candidates = chatgpt_codex_binary_candidates();
        assert!(
            candidates.len() >= 2,
            "expected system + user ChatGPT.app candidates"
        );
        assert_eq!(
            candidates[0],
            PathBuf::from(
                "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
            )
        );
        assert!(
            candidates[1].ends_with(
                "Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
            ),
            "second candidate must be the user Applications copy"
        );
        let dirs = enriched_cli_search_dirs();
        // PATH entries are pushed first (deduped), so the entries we add
        // ourselves start right after them. The ChatGPT.app dir must head
        // that suffix, ahead of the Homebrew fallbacks.
        let mut seen = HashSet::new();
        let mut path_unique_len = 0;
        if let Some(path) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path) {
                if dir.as_os_str().is_empty() {
                    continue;
                }
                if seen.insert(dir) {
                    path_unique_len += 1;
                }
            }
        }
        let chatgpt_dir = chatgpt_codex_search_dirs()
            .into_iter()
            .next()
            .expect("expected a ChatGPT.app codex dir");
        assert_eq!(
            dirs.get(path_unique_len),
            Some(&chatgpt_dir),
            "ChatGPT.app codex dir must head the non-PATH suffix, before Homebrew"
        );
        assert!(
            dirs.contains(&PathBuf::from("/opt/homebrew/bin")),
            "enriched dirs must still contain /opt/homebrew/bin as fallback"
        );
    }

    #[test]
    fn resolve_cli_binary_with_override_prefers_existing_file() {
        let path =
            std::env::temp_dir().join(format!("branchspace-override-cli-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"#!/bin/sh\n").expect("fake cli");
        let path_string = path.to_string_lossy().into_owned();
        assert_eq!(
            resolve_cli_binary_with_override(Some(&path_string), "definitely-missing-cli")
                .as_deref(),
            Some(path.as_path())
        );
        assert!(resolve_cli_binary_with_override(Some("   "), "definitely-missing-cli").is_none());
        assert!(resolve_cli_binary_with_override(
            Some("/definitely/missing/cli"),
            "definitely-missing-cli"
        )
        .is_none());
        let _ = std::fs::remove_file(path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_claude_streams_events_and_cleans_config() {
        let binary = script(
            "#!/bin/bash\ncat >/dev/null\nprintf '%s\\n' '{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}}'\nprintf '%s\\n' '{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Why\"}}}'\nprintf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"Hello\"}'\n",
        );
        let dir = std::env::temp_dir().join(format!("branchspace-claude-{}", uuid::Uuid::new_v4()));
        let (keep, cancel, notify) = control();
        let (tx, mut rx) = mpsc::channel(8);
        run_claude_code(CliRun {
            prompt: "Hi".into(),
            model_id: Some("claude-sonnet-4-5".into()),
            board_mcp_url: "http://127.0.0.1:9/mcp/board".into(),
            board_mcp_token: "token".into(),
            turn_id: "turn".into(),
            events: tx,
            cancel,
            cancel_notify: notify,
            binary: Some(binary.clone()),
            approvals: Arc::new(ApprovalRegistry::new()),
            mcp_config_dir: Some(dir.clone()),
            workspace_dir: None,
            reaper: None,
            board_id: None,
            node_id: None,
            extra_mcp: Vec::new(),
            attachments: Vec::new(),
            extra_dirs: Vec::new(),
            reader_only: false,
        })
        .await
        .expect("claude");
        drop(keep);
        let mut events = Vec::new();
        while let Ok(event) = rx.try_recv() {
            events.push(event);
        }
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::TextDelta { text } if text == "Hello")));
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::ReasoningDelta { text } if text == "Why")));
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::Done { .. })));
        let leftover = std::fs::read_dir(&dir).expect("dir").count();
        assert_eq!(leftover, 0);
        let _ = std::fs::remove_file(binary);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_nonzero_exit_without_result_returns_error() {
        let binary = script(
            "#!/bin/bash\ncat >/dev/null\nprintf '%s\\n' '{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Intro only\"}]}}'\nexit 1\n",
        );
        let dir = std::env::temp_dir().join(format!("branchspace-claude-{}", uuid::Uuid::new_v4()));
        let (keep, cancel, notify) = control();
        let (tx, mut rx) = mpsc::channel(8);
        let result = run_claude_code(CliRun {
            prompt: "Hi".into(),
            model_id: None,
            board_mcp_url: "http://127.0.0.1:9/mcp/board".into(),
            board_mcp_token: "token".into(),
            turn_id: "turn-nonzero".into(),
            events: tx,
            cancel,
            cancel_notify: notify,
            binary: Some(binary.clone()),
            approvals: Arc::new(ApprovalRegistry::new()),
            mcp_config_dir: Some(dir.clone()),
            workspace_dir: None,
            reaper: None,
            board_id: None,
            node_id: None,
            extra_mcp: Vec::new(),
            attachments: Vec::new(),
            extra_dirs: Vec::new(),
            reader_only: false,
        })
        .await;
        drop(keep);
        assert!(matches!(result, Err(CoreError::ProcessError)));
        let mut saw_error = false;
        while let Ok(event) = rx.try_recv() {
            if matches!(event, StreamEvent::Error { .. }) {
                saw_error = true;
            }
        }
        assert!(saw_error, "expected StreamEvent::Error for failed run");
        let _ = std::fs::remove_file(binary);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn claude_message_stop_without_result_returns_error() {
        let binary = script(
            "#!/bin/bash\ncat >/dev/null\nprintf '%s\\n' '{\"type\":\"stream_event\",\"event\":{\"type\":\"message_stop\"}}'\nexit 0\n",
        );
        let dir = std::env::temp_dir().join(format!("branchspace-claude-{}", uuid::Uuid::new_v4()));
        let (keep, cancel, notify) = control();
        let (tx, _rx) = mpsc::channel(8);
        let result = run_claude_code(CliRun {
            prompt: "Hi".into(),
            model_id: None,
            board_mcp_url: "http://127.0.0.1:9/mcp/board".into(),
            board_mcp_token: "token".into(),
            turn_id: "turn-message-stop".into(),
            events: tx,
            cancel,
            cancel_notify: notify,
            binary: Some(binary.clone()),
            approvals: Arc::new(ApprovalRegistry::new()),
            mcp_config_dir: Some(dir.clone()),
            workspace_dir: None,
            reaper: None,
            board_id: None,
            node_id: None,
            extra_mcp: Vec::new(),
            attachments: Vec::new(),
            extra_dirs: Vec::new(),
            reader_only: false,
        })
        .await;
        drop(keep);
        assert!(matches!(result, Err(CoreError::ProcessError)));
        let _ = std::fs::remove_file(binary);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn fake_codex_routes_approvals_and_deltas() {
        let binary = script(
            r#"#!/bin/bash
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  method=$(printf '%s\n' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
  case "$method" in
    initialize)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}"
      ;;
    thread/start)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"threadId\":\"thr_1\"}}"
      ;;
    turn/start)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"status\":\"started\"}}"
      printf '%s\n' '{"jsonrpc":"2.0","id":99,"method":"item/commandExecution/requestApproval","params":{"toolName":"board_list_notes","serverId":"codex","input":{"q":1}}}'
      IFS= read -r _decision
      printf '%s\n' '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"Hi"}}'
      printf '%s\n' '{"jsonrpc":"2.0","method":"turn/completed","params":{"finishReason":"stop"}}'
      ;;
  esac
done
"#,
        );
        let approvals = Arc::new(ApprovalRegistry::new());
        approvals
            .resolve(
                "missing",
                ApprovalDecision::Accept,
                "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            )
            .ok();
        let (request, mut receiver) = approvals.request_approval(
            "turn-codex",
            "codex",
            "board_list_notes",
            json!({"seed": true}),
            None,
            None,
        );
        approvals
            .resolve(
                &request.approval_id,
                ApprovalDecision::AcceptForSession,
                &request.input_sha256,
            )
            .expect("grant");
        assert_eq!(
            receiver.try_recv().expect("grant"),
            ApprovalDecision::AcceptForSession
        );
        let (keep, cancel, notify) = control();
        let (tx, mut rx) = mpsc::channel(8);
        run_codex_app_server(CliRun {
            prompt: "Hi".into(),
            model_id: None,
            board_mcp_url: "http://127.0.0.1:9/mcp/board".into(),
            board_mcp_token: "token".into(),
            turn_id: "turn-codex".into(),
            events: tx,
            cancel,
            cancel_notify: notify,
            binary: Some(binary.clone()),
            approvals,
            mcp_config_dir: None,
            workspace_dir: None,
            reaper: None,
            board_id: Some("board-1".into()),
            node_id: Some("node-1".into()),
            extra_mcp: Vec::new(),
            attachments: Vec::new(),
            extra_dirs: Vec::new(),
            reader_only: false,
        })
        .await
        .expect("codex");
        drop(keep);
        let mut saw_text = false;
        let mut saw_done = false;
        let mut saw_approval = false;
        while let Ok(event) = rx.try_recv() {
            match event {
                StreamEvent::TextDelta { text } if text == "Hi" => saw_text = true,
                StreamEvent::Done {
                    finish_reason: Some(reason),
                } if reason == "stop" => saw_done = true,
                StreamEvent::ApprovalRequest { .. } => saw_approval = true,
                _ => {}
            }
        }
        assert!(saw_text);
        assert!(saw_done);
        assert!(saw_approval);
        let _ = std::fs::remove_file(binary);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_premature_eof_without_turn_completed_fails() {
        let binary = script(
            r#"#!/bin/bash
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  method=$(printf '%s\n' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
  case "$method" in
    initialize)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{}}"
      ;;
    thread/start)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"threadId\":\"thr_eof\"}}"
      ;;
    turn/start)
      printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"status\":\"started\"}}"
      exit 0
      ;;
  esac
done
"#,
        );
        let (keep, cancel, notify) = control();
        let (tx, mut rx) = mpsc::channel(8);
        let result = run_codex_app_server(CliRun {
            prompt: "Hi".into(),
            model_id: None,
            board_mcp_url: "http://127.0.0.1:9/mcp/board".into(),
            board_mcp_token: "token".into(),
            turn_id: "turn-codex-eof".into(),
            events: tx,
            cancel,
            cancel_notify: notify,
            binary: Some(binary.clone()),
            approvals: Arc::new(ApprovalRegistry::new()),
            mcp_config_dir: None,
            workspace_dir: None,
            reaper: None,
            board_id: Some("board-1".into()),
            node_id: Some("node-1".into()),
            extra_mcp: Vec::new(),
            attachments: Vec::new(),
            extra_dirs: Vec::new(),
            reader_only: false,
        })
        .await;
        drop(keep);
        assert!(result.is_err());
        let mut saw_error = false;
        while let Ok(event) = rx.try_recv() {
            if let StreamEvent::Error { message } = event {
                if message.contains("exited before completing") {
                    saw_error = true;
                }
            }
        }
        assert!(saw_error);
        let _ = std::fs::remove_file(binary);
    }

    #[cfg(unix)]
    fn cli_run(
        binary: PathBuf,
        cancel: watch::Receiver<bool>,
        notify: Arc<Notify>,
        events: mpsc::Sender<StreamEvent>,
        reaper: Option<PidfileReaper>,
    ) -> CliRun {
        CliRun {
            prompt: "Hi".into(),
            model_id: None,
            board_mcp_url: "http://127.0.0.1:9/mcp/board".into(),
            board_mcp_token: "token".into(),
            turn_id: "turn-cancel".into(),
            events,
            cancel,
            cancel_notify: notify,
            binary: Some(binary),
            approvals: Arc::new(ApprovalRegistry::new()),
            mcp_config_dir: Some(std::env::temp_dir()),
            workspace_dir: None,
            reaper,
            board_id: Some("board-1".into()),
            node_id: Some("node-1".into()),
            extra_mcp: Vec::new(),
            attachments: Vec::new(),
            extra_dirs: Vec::new(),
            reader_only: false,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancel_kills_shell_grandchild_within_grace() {
        let marker =
            std::env::temp_dir().join(format!("branchspace-grand-{}", uuid::Uuid::new_v4()));
        let binary = script(&format!(
            "#!/bin/sh\nsleep 30 &\necho $! > '{}'\nexec sleep 30\n",
            marker.display()
        ));
        let root =
            std::env::temp_dir().join(format!("branchspace-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("dir");
        let reaper = PidfileReaper::open(&root).expect("reaper");
        let (cancel_tx, cancel_rx, notify) = control();
        let notify_task = Arc::clone(&notify);
        let (tx, _rx) = mpsc::channel(4);
        let reaper_for_run = reaper.clone();
        let binary_cleanup = binary.clone();
        let started = Instant::now();
        let task = tokio::spawn(async move {
            run_claude_code(cli_run(
                binary,
                cancel_rx,
                notify_task,
                tx,
                Some(reaper_for_run),
            ))
            .await
        });
        let pgid = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Ok(pids) = reaper.tracked_pids() {
                    if let Some(pid) = pids.first().copied() {
                        return pid;
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("tracked pgid");
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if marker.is_file() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("grandchild marker");
        let _ = cancel_tx.send(true);
        notify.notify_waiters();
        let joined = tokio::time::timeout(Duration::from_millis(4500), task)
            .await
            .expect("cancel finished under 4.5s");
        assert!(started.elapsed() < Duration::from_millis(4500));
        let _ = joined.expect("join");
        let target = Pid::from_raw(i32::try_from(pgid).expect("pid"));
        assert!(matches!(
            killpg(target, None),
            Err(nix::errno::Errno::ESRCH)
        ));
        let grandchild = std::fs::read_to_string(&marker).expect("grandchild pid");
        let child_pid = grandchild.trim().parse::<i32>().expect("parse grandchild");
        assert!(matches!(
            kill(Pid::from_raw(child_pid), None),
            Err(nix::errno::Errno::ESRCH)
        ));
        let _ = std::fs::remove_file(&marker);
        let _ = std::fs::remove_file(binary_cleanup);
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn normal_exit_kills_surviving_grandchild() {
        let marker =
            std::env::temp_dir().join(format!("branchspace-exit-grand-{}", uuid::Uuid::new_v4()));
        let binary = script(&format!(
            "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"ok\"}}'\npid=$(perl -e 'my $p = fork(); if ($p == 0) {{ open STDIN, \"<\", \"/dev/null\"; open STDOUT, \">\", \"/dev/null\"; open STDERR, \">\", \"/dev/null\"; exec \"sleep\", \"60\"; }} print $p;')\necho \"$pid\" > '{}'\nexit 0\n",
            marker.display()
        ));
        let root = std::env::temp_dir().join(format!("branchspace-exit-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("dir");
        let reaper = PidfileReaper::open(&root).expect("reaper");
        let (_keep, cancel, notify) = control();
        let (tx, _rx) = mpsc::channel(4);
        run_claude_code(cli_run(binary.clone(), cancel, notify, tx, Some(reaper)))
            .await
            .expect("claude exit");
        let grandchild = std::fs::read_to_string(&marker).expect("grandchild pid");
        let child_pid = grandchild.trim().parse::<i32>().expect("parse grandchild");
        assert!(
            matches!(
                kill(Pid::from_raw(child_pid), None),
                Err(nix::errno::Errno::ESRCH)
            ),
            "grandchild survived a normal CLI exit"
        );
        let _ = std::fs::remove_file(&marker);
        let _ = std::fs::remove_file(binary);
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn quit_reaper_kills_session_group_after_leader_exits() {
        let marker =
            std::env::temp_dir().join(format!("branchspace-reap-{}", uuid::Uuid::new_v4()));
        let root =
            std::env::temp_dir().join(format!("branchspace-reap-root-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("dir");
        let reaper = PidfileReaper::open(&root).expect("reaper");
        let mut command = std::process::Command::new("sh");
        command.arg("-c");
        command.arg(format!(
            "trap '' HUP; sleep 60 & echo $! > '{}'; exit 0",
            marker.display()
        ));
        command.process_group(0);
        let mut child = command.spawn().expect("shell");
        let pgid = child.id();
        reaper.track(pgid).expect("track");
        let _ = child.wait();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && !marker.is_file() {
            std::thread::sleep(Duration::from_millis(20));
        }
        let grandchild = std::fs::read_to_string(&marker).expect("marker");
        let child_pid = grandchild.trim().parse::<i32>().expect("parse");
        assert!(matches!(kill(Pid::from_raw(child_pid), None), Ok(())));
        std::fs::write(
            root.join("pids.json"),
            serde_json::to_vec(&json!({"processes":[{"pid": pgid, "comm": "not-the-process"}]}))
                .expect("json"),
        )
        .expect("rewrite");
        reaper.reap_stale().expect("stale leaves reused comm");
        assert!(matches!(kill(Pid::from_raw(child_pid), None), Ok(())));
        reaper.track(pgid).expect("track again");
        reaper.reap_all_tracked().expect("quit reap");
        assert!(matches!(
            kill(Pid::from_raw(child_pid), None),
            Err(nix::errno::Errno::ESRCH)
        ));
        let _ = std::fs::remove_file(&marker);
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn untrack_drops_session_pgid_so_quit_reap_spares_the_child() {
        let root =
            std::env::temp_dir().join(format!("branchspace-untrack-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).expect("dir");
        let reaper = PidfileReaper::open(&root).expect("reaper");
        let mut command = std::process::Command::new("sleep");
        command.arg("30");
        command.process_group(0);
        let mut child = command.spawn().expect("sleep");
        let pgid = child.id();
        reaper.track(pgid).expect("track");
        reaper.untrack(pgid).expect("untrack");
        reaper.reap_all_tracked().expect("quit reap");
        assert!(
            process_alive(pgid),
            "untracked live child was signaled on quit"
        );
        kill_process_group(pgid).expect("cleanup");
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn codex_http_headers_stay_in_env_not_argv() {
        let secret = "super-secret-header-value";
        let server = PreparedMcpServer {
            id: "docs".into(),
            transport: McpTransport::Http,
            command: None,
            args: Vec::new(),
            url: Some("https://mcp.example/rpc".into()),
            env: Vec::new(),
            headers: vec![
                ("Authorization".into(), format!("Bearer {secret}")),
                ("X-Api-Key".into(), secret.to_owned()),
            ],
        };
        let args = codex_command_args_with(
            "http://127.0.0.1:9/mcp/board",
            std::slice::from_ref(&server),
        );
        let joined = args.join(" ");
        assert!(joined.contains(
            "mcp_servers.docs.env_http_headers.X-Api-Key=BRANCHSPACE_MCP_HEADER_DOCS_X_API_KEY"
        ));
        assert!(
            joined.contains("mcp_servers.docs.bearer_token_env_var=BRANCHSPACE_MCP_DOCS_BEARER")
        );
        assert!(!joined.contains(secret));
        let env = mcp_process_env(std::slice::from_ref(&server));
        assert!(env
            .iter()
            .any(|(key, value)| key == "BRANCHSPACE_MCP_HEADER_DOCS_X_API_KEY" && value == secret));
        assert!(env
            .iter()
            .any(|(key, value)| key == "BRANCHSPACE_MCP_DOCS_BEARER" && value == secret));
    }
}
