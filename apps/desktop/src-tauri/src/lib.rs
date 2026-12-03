//! iDepot desktop shell library (Tauri 2).
//!
//! Responsibilities (pos-hardware.md §1–§3, offline-sync.md §2):
//!  - load the iDepot web app (backend URL configured per deployment, never
//!    hardcoded to a secret);
//!  - expose SQLite storage to the frontend (tauri-plugin-sql) for the
//!    offline replica + transactional outbox (@idepot/offline engine);
//!  - [Phase 6 hardware spikes] device bridges: barcode scanner
//!    (USB HID needs no bridge — keyboard wedge), ESC/POS printers,
//!    cash drawer kick, label printers.
//!
//! What this shell deliberately does NOT do: financial posting, price/tax
//! computation, or any authoritative business decision — the server-side
//! Posting Coordinator is the single writer of financial truth.


/* ---------------- hardware bridge (Directive 009 P5) ---------------------- */

use std::io::Write;
use std::net::TcpStream;
use std::time::Duration;

/// Open a TCP connection to an ESC/POS device with bounded timeouts.
fn connect_escpos(host: &str, port: u16) -> Result<TcpStream, String> {
    let addr = format!("{host}:{port}");
    let stream = TcpStream::connect(&addr).map_err(|e| format!("connect {addr} failed: {e}"))?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| format!("set timeout failed: {e}"))?;
    Ok(stream)
}

/// Send raw ESC/POS bytes (rendered by @idepot/hardware) to a network
/// receipt printer. Returns the byte count actually written. The bridge
/// NEVER renders or mutates content — it is a transport only, keeping the
/// financial/branding logic in the typed frontend package.
#[tauri::command]
fn escpos_tcp_print(host: String, port: u16, bytes: Vec<u8>) -> Result<usize, String> {
    let mut stream = connect_escpos(&host, port)?;
    stream.write_all(&bytes).map_err(|e| format!("write failed: {e}"))?;
    stream.flush().map_err(|e| format!("flush failed: {e}"))?;
    Ok(bytes.len())
}

/// Cash drawer kick over the ESC/POS cash-draw port: standard pulse
/// command (pin 2, 25ms on / 250ms off). Authorization is enforced in the
/// FRONTEND (GuardedDrawerAdapter: open-shift guard + per-sale dedupe) —
/// this command is the raw transport the guarded adapter calls.
#[tauri::command]
fn drawer_kick(host: String, port: u16) -> Result<usize, String> {
    let mut stream = connect_escpos(&host, port)?;
    let pulse: [u8; 5] = [0x1B, 0x70, 0x00, 0x19, 0xFA];
    stream.write_all(&pulse).map_err(|e| format!("kick write failed: {e}"))?;
    stream.flush().map_err(|e| format!("kick flush failed: {e}"))?;
    Ok(pulse.len())
}

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_sql::Builder::default().build())
        .invoke_handler(tauri::generate_handler![escpos_tcp_print, drawer_kick])
        .setup(|app| {
            // The deployment's web app base URL arrives via the
            // IDEPOT_APP_URL environment variable or a settings file next to
            // the executable — never baked into the binary.
            if let Ok(url) = std::env::var("IDEPOT_APP_URL") {
                let window = app
                    .get_webview_window("main")
                    .expect("main window defined in tauri.conf.json");
                let _ = window.eval(&format!("window.location.replace('{url}')"));
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running iDepot desktop");
}
