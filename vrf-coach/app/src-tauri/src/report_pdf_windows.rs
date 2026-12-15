//! Windows PDF export (P6-1a), the WebView2 half. A hidden window with JavaScript off and no capability loads the
//! already scanned export once through the `dcprint` scheme (`print_page.rs`, which serves it only to this window's
//! label), and WebView2's `PrintToPdf` (ICoreWebView2_7) writes it straight to the given path, without a dialog: A4
//! portrait, 16 mm margins and backgrounds on like the macOS path (`report_pdf.m`), no header or footer. It prints
//! only when its first finished load is of its own page and the page was served (`print_page::ready_to_print`);
//! otherwise the export fails. Completion comes back through a channel; nothing blocks inside the `with_webview`
//! closure, which runs on the main thread. Self-contained apart from `crate::print_page`, so
//! `scripts/check-windows-pdf.mjs` can type-check both for Windows on any machine.
use crate::print_page::{self, PrintPages};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{webview::PageLoadEvent, AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::oneshot;
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2_7, COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
    },
    PrintToPdfCompletedHandler,
};
use windows_core::{Interface, HSTRING};

/// A4 and its 16 mm margins in inches, WebView2's unit (`report_pdf.m`: 595.28 × 841.89 pt, 45.35 pt margins).
const PAGE_WIDTH_IN: f64 = 210.0 / 25.4;
const PAGE_HEIGHT_IN: f64 = 297.0 / 25.4;
const MARGIN_IN: f64 = 16.0 / 25.4;
/// Loading and printing together, as on macOS.
const LIMIT: Duration = Duration::from_secs(60);

type Done = Arc<Mutex<Option<oneshot::Sender<bool>>>>;

fn finish(done: &Done, ok: bool) {
    if let Some(tx) = done.lock().unwrap().take() {
        let _ = tx.send(ok);
    }
}

/// Prints `html` to `out` (a temporary name beside the target; `print_page::print_atomically` renames it).
pub async fn print_pdf<R: Runtime>(app: &AppHandle<R>, html: String, out: PathBuf) -> Result<(), String> {
    let pages = app.state::<Arc<PrintPages>>().inner().clone();
    let id = pages.add(html)?;
    let printed = print_page_of(app, &pages, &id, out).await;
    // Served or not, the report leaves memory once its print job is over.
    pages.drop_page(&id);
    printed
}

async fn print_page_of<R: Runtime>(
    app: &AppHandle<R>,
    pages: &Arc<PrintPages>,
    id: &str,
    out: PathBuf,
) -> Result<(), String> {
    let url: tauri::Url = print_page::page_url(id).parse().map_err(|_| print_page::WRITE)?;
    let (tx, rx) = oneshot::channel();
    let done: Done = Arc::new(Mutex::new(Some(tx)));
    let on_load = done.clone();
    let target = Arc::new(Mutex::new(Some(out)));
    let own = id.to_owned();
    let loaded = (id.to_owned(), pages.clone());
    // The label matches no capability (`capabilities/default.json` lists only "main"); the page is served only to it.
    let window = WebviewWindowBuilder::new(
        app,
        print_page::window_label(id),
        WebviewUrl::CustomProtocol(url),
    )
    .title("Demo Coach for Valorant — PDF")
    .visible(false)
    .focused(false)
    .skip_taskbar(true)
    .disable_javascript()
    .on_navigation(move |url| print_page::is_page_url(url, &own))
    .on_page_load(move |window, payload| {
        if payload.event() != PageLoadEvent::Finished {
            return;
        }
        // The first finished load decides: print its own served page, or fail the export.
        let Some(out) = target.lock().unwrap().take() else {
            return;
        };
        let (id, pages) = &loaded;
        if !print_page::ready_to_print(payload.url(), id, pages.served(id)) {
            finish(&on_load, false);
            return;
        }
        let job = on_load.clone();
        let started = window.with_webview(move |webview| {
            // SAFETY: WebView2 COM calls on the thread Tauri runs this closure on (the main thread); the
            // completion handler only sends on the channel.
            if unsafe { start(&webview, &out, job.clone()) }.is_err() {
                finish(&job, false);
            }
        });
        if started.is_err() {
            finish(&on_load, false);
        }
    })
    .build()
    .map_err(|_| print_page::WRITE)?;
    let printed = matches!(tokio::time::timeout(LIMIT, rx).await, Ok(Ok(true)));
    let _ = window.destroy();
    if printed {
        Ok(())
    } else {
        Err(print_page::WRITE.into())
    }
}

/// Starts one PrintToPdf job; its completion handler reports success through `done`.
unsafe fn start(
    webview: &tauri::webview::PlatformWebview,
    out: &Path,
    done: Done,
) -> windows_core::Result<()> {
    let core: ICoreWebView2_7 = webview.controller().CoreWebView2()?.cast()?;
    let environment: ICoreWebView2Environment6 = webview.environment().cast()?;
    let settings = environment.CreatePrintSettings()?;
    settings.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT)?;
    settings.SetPageWidth(PAGE_WIDTH_IN)?;
    settings.SetPageHeight(PAGE_HEIGHT_IN)?;
    settings.SetMarginTop(MARGIN_IN)?;
    settings.SetMarginBottom(MARGIN_IN)?;
    settings.SetMarginLeft(MARGIN_IN)?;
    settings.SetMarginRight(MARGIN_IN)?;
    settings.SetScaleFactor(1.0)?;
    settings.SetShouldPrintBackgrounds(true)?;
    settings.SetShouldPrintHeaderAndFooter(false)?;
    settings.SetShouldPrintSelectionOnly(false)?;
    let handler = PrintToPdfCompletedHandler::create(Box::new(move |result, ok| {
        finish(&done, result.is_ok() && ok);
        Ok(())
    }));
    core.PrintToPdf(&HSTRING::from(out.as_os_str()), &settings, &handler)
}
