// Prevent an additional console window on Windows in release builds. The
// daemon child also receives CREATE_NO_WINDOW in lib.rs.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    canopy_lib::run();
}
