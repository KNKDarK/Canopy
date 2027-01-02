fn main() {
    // `tauri dev` uses a sidecar suffixed with the actual Rust target triple;
    // Tauri's bundler strips that suffix when packaging the installer.
    println!("cargo:rustc-env=CANOPY_TARGET_TRIPLE={}", std::env::var("TARGET").expect("Cargo TARGET"));
    tauri_build::build();
}
