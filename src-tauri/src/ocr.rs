use std::path::Path;

use branchspace_core::error::CoreError;

pub async fn extract_with_os_ocr(asset_path: &Path, is_pdf: bool) -> Result<String, CoreError> {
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
async fn extract_windows(asset_path: &Path, is_pdf: bool) -> Result<String, CoreError> {
    let script = if is_pdf {
        include_str!("ocr_windows_pdf.ps1")
    } else {
        include_str!("ocr_windows_image.ps1")
    };
    let script_path = std::env::temp_dir().join(format!(
        "branchspace-ocr-{}.ps1",
        uuid::Uuid::new_v4()
    ));
    if std::fs::write(&script_path, script).is_err() {
        return Err(CoreError::ProcessError);
    }
    let path_text = asset_path.to_string_lossy().into_owned();
    let output = tokio::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            &script_path.to_string_lossy().into_owned(),
        ])
        .env("BRANCHSPACE_OCR_PATH", path_text)
        .output()
        .await
        .map_err(|_| CoreError::ProcessError)?;
    let _ = std::fs::remove_file(&script_path);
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

    #[tokio::test]
    async fn os_ocr_smoke_or_graceful() {
        let dir = std::env::temp_dir();
        let path = dir.join(format!("branchspace-ocr-smoke-{}.png", uuid::Uuid::new_v4()));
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
