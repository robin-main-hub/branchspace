use std::path::Path;
use std::sync::OnceLock;

use branchspace_core::error::CoreError;
use tokio::sync::Semaphore;

const OCR_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
const OCR_MAX_CONCURRENT: usize = 2;

fn ocr_semaphore() -> &'static Semaphore {
    static SEMAPHORE: OnceLock<Semaphore> = OnceLock::new();
    SEMAPHORE.get_or_init(|| Semaphore::new(OCR_MAX_CONCURRENT))
}

pub async fn extract_with_os_ocr(asset_path: &Path, is_pdf: bool) -> Result<String, CoreError> {
    // Acquire the concurrency permit BEFORE starting the execution timeout so
    // queue waiting does not consume the 120-second extraction budget.
    let _permit = ocr_semaphore()
        .acquire()
        .await
        .map_err(|_| CoreError::ProcessError)?;
    tokio::time::timeout(OCR_TIMEOUT, extract_with_os_ocr_inner(asset_path, is_pdf))
        .await
        .map_err(|_| CoreError::ProcessError)?
}

async fn extract_with_os_ocr_inner(asset_path: &Path, is_pdf: bool) -> Result<String, CoreError> {
    #[cfg(target_os = "macos")]
    {
        return extract_macos(asset_path, is_pdf).await;
    }
    #[cfg(target_os = "windows")]
    {
        return extract_windows(asset_path, is_pdf).await;
    }
    #[allow(unreachable_code)]
    {
        let _ = asset_path;
        let _ = is_pdf;
        Err(CoreError::ProcessError)
    }
}

#[cfg(target_os = "macos")]
async fn extract_macos(asset_path: &Path, is_pdf: bool) -> Result<String, CoreError> {
    let script = if is_pdf {
        include_str!("ocr_macos_pdf.js")
    } else {
        include_str!("ocr_macos_image.js")
    };
    run_osascript(asset_path, script).await
}

#[cfg(target_os = "macos")]
async fn run_osascript(asset_path: &Path, script: &str) -> Result<String, CoreError> {
    let path_text = asset_path.to_string_lossy().into_owned();
    let output = tokio::process::Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript"])
        .arg("-e")
        .arg(script)
        .env("BRANCHSPACE_OCR_PATH", path_text)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|_| CoreError::ProcessError)?;
    if !output.status.success() {
        return Err(CoreError::ProcessError);
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() {
        return Err(CoreError::ProcessError);
    }
    Ok(text)
}

#[cfg(target_os = "windows")]
struct TempScriptGuard(std::path::PathBuf);

#[cfg(target_os = "windows")]
impl Drop for TempScriptGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Windows `canonicalize()` yields verbatim paths (`\\?\C:\...`), which
/// `Windows.Storage.StorageFile::GetFileFromPathAsync` rejects. Normalize them
/// for both Win32-style and UNC paths before handing the path to PowerShell.
#[cfg(any(target_os = "windows", test))]
fn strip_verbatim_path(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        let mut unc = String::from(r"\\");
        unc.push_str(rest);
        return unc;
    }
    if let Some(rest) = path.strip_prefix(r"\\?\") {
        return rest.to_owned();
    }
    path.to_owned()
}

#[cfg(target_os = "windows")]
async fn extract_windows(asset_path: &Path, is_pdf: bool) -> Result<String, CoreError> {
    let script = if is_pdf {
        include_str!("ocr_windows_pdf.ps1")
    } else {
        include_str!("ocr_windows_image.ps1")
    };
    let script_path =
        std::env::temp_dir().join(format!("branchspace-ocr-{}.ps1", uuid::Uuid::new_v4()));
    if std::fs::write(&script_path, script).is_err() {
        return Err(CoreError::ProcessError);
    }
    // Removes the temporary script on every exit path, including timeout
    // cancellation and early returns.
    let _guard = TempScriptGuard(script_path.clone());
    let path_text = strip_verbatim_path(&asset_path.to_string_lossy());
    let output = tokio::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&script_path)
        .env("BRANCHSPACE_OCR_PATH", path_text)
        .kill_on_drop(true)
        .creation_flags(0x0800_0000)
        .output()
        .await
        .map_err(|_| CoreError::ProcessError)?;
    if !output.status.success() {
        return Err(CoreError::ProcessError);
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() {
        return Err(CoreError::ProcessError);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_windows_verbatim_prefixes() {
        assert_eq!(
            strip_verbatim_path(r"\\?\C:\boards\a.png"),
            r"C:\boards\a.png"
        );
        assert_eq!(
            strip_verbatim_path(r"\\?\UNC\server\share\a.png"),
            r"\\server\share\a.png"
        );
        assert_eq!(strip_verbatim_path(r"C:\boards\a.png"), r"C:\boards\a.png");
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[tokio::test]
    async fn os_ocr_extracts_real_text_from_canonical_path() {
        let dir = std::env::temp_dir();
        let path = dir.join(format!(
            "branchspace-ocr-canonical-{}.png",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&path, include_bytes!("testdata/ocr_hello_7741.png"))
            .expect("write test image");
        let canonical = std::fs::canonicalize(&path).expect("canonicalize");
        let result = extract_with_os_ocr(&canonical, false).await;
        let _ = std::fs::remove_file(&path);
        let text = result.expect("os ocr should read the canonical path");
        assert!(
            text.contains("7741"),
            "expected OCR text to contain 7741, got: {text:?}"
        );
    }

    #[tokio::test]
    async fn os_ocr_smoke_or_graceful() {
        let dir = std::env::temp_dir();
        let path = dir.join(format!(
            "branchspace-ocr-smoke-{}.png",
            uuid::Uuid::new_v4()
        ));
        // 1x1 white PNG.
        let png: &[u8] = &[
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, b'I', b'D', b'A', b'T', 0x08,
            0xD7, 0x63, 0xF8, 0xFF, 0xFF, 0x3F, 0x00, 0x05, 0xFE, 0x02, 0xFE, 0xDC, 0xCC, 0x59,
            0xE7, 0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
        ];
        if std::fs::write(&path, png).is_err() {
            return;
        }
        let result = extract_with_os_ocr(&path, false).await;
        let _ = std::fs::remove_file(&path);
        // On macOS a blank image may yield empty text (mapped to an error);
        // on other OSes an unsupported error is expected. Either way the
        // call must not panic or hang.
        if let Ok(text) = result {
            assert!(text.len() < 1024 * 1024);
        }
    }
}
