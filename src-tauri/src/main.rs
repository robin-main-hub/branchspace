#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

#[cfg(all(not(debug_assertions), not(test), not(feature = "custom-protocol")))]
compile_error!(
    "Release builds of branchspace-desktop require `--features custom-protocol` (or `npm run tauri build`) so frontend `dist/` assets are embedded."
);

fn main() {
    branchspace_desktop_lib::run();
}
