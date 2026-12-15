//! Windows PDF export, the platform-neutral half (P6-1a). The already scanned export HTML is kept in memory under a
//! one-time id and served once, through the `dcprint` URI scheme, to the hidden print window of
//! `report_pdf_windows.rs`; the PDF is printed to a temporary name beside the target and then renamed onto it, like
//! `report_export::atomic_export`. Everything here is unit-tested on every platform; only the WebView2 calls are
//! Windows-only. Self-contained (no `crate::` items) so `scripts/check-windows-pdf.mjs` can type-check it for Windows
//! together with `report_pdf_windows.rs`.
use std::{
    collections::HashMap,
    future::Future,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::http::{header, Method, Request, Response, StatusCode};

/// The scheme of the print page (`dcprint://localhost/<id>`; WebView2 serves it as `http://dcprint.localhost/<id>`).
pub const SCHEME: &str = "dcprint";
/// The export's own Content-Security-Policy, the same as the meta tag `export-render.tsx` writes into every export:
/// nothing but the inline style and `data:` images and fonts may load.
pub const EXPORT_CSP: &str = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
/// The export write error (`report_export::WRITE`); the UI shows it for any failed PDF.
pub const WRITE: &str = "export.error.write";

/// The pages of the running print jobs: id → the HTML until its print window has read it, then only the fact that it
/// was served. An id is served at most once and only to its own print window; the entry is dropped after printing
/// whether or not it was served (`drop_page`).
#[derive(Default)]
pub struct PrintPages {
    pages: Mutex<HashMap<String, Page>>,
}

enum Page {
    Waiting(String),
    Served,
}

/// The label of the hidden print window of `id`; the only webview the page of `id` is served to.
pub fn window_label(id: &str) -> String {
    format!("report-pdf-{id}")
}

impl PrintPages {
    /// Keeps `html` under a new random 128-bit id.
    pub fn add(&self, html: String) -> Result<String, String> {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| WRITE)?;
        let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        self.pages.lock().unwrap().insert(id.clone(), Page::Waiting(html));
        Ok(id)
    }
    /// Forgets the page of `id` (after printing, served or not).
    pub fn drop_page(&self, id: &str) {
        self.pages.lock().unwrap().remove(id);
    }
    /// How many pages wait for their print window.
    pub fn waiting(&self) -> usize {
        self.pages.lock().unwrap().values().filter(|p| matches!(p, Page::Waiting(_))).count()
    }
    /// Whether the print window of `id` has read its page.
    pub fn served(&self, id: &str) -> bool {
        matches!(self.pages.lock().unwrap().get(id), Some(Page::Served))
    }
    /// The `dcprint` scheme handler: a GET of `dcprint://localhost/<id>` for a waiting id, from the webview labelled
    /// `window_label(id)`, returns its HTML once, with the export's CSP; any other webview, method, host, path, query
    /// or id, and a second request, get an empty 404 and leave the page waiting.
    pub fn respond(&self, request: &Request<Vec<u8>>, webview_label: &str) -> Response<Vec<u8>> {
        let html = page_id(request.uri())
            .filter(|id| request.method() == Method::GET && webview_label == window_label(id))
            .and_then(|id| {
                let mut pages = self.pages.lock().unwrap();
                let page = pages.get_mut(&id)?;
                match std::mem::replace(page, Page::Served) {
                    Page::Waiting(html) => Some(html),
                    Page::Served => None,
                }
            });
        let builder = Response::builder()
            .header(header::CONTENT_SECURITY_POLICY, EXPORT_CSP)
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(header::REFERRER_POLICY, "no-referrer");
        match html {
            Some(html) => builder
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                .body(html.into_bytes()),
            None => builder.status(StatusCode::NOT_FOUND).body(Vec::new()),
        }
        .unwrap_or_else(|_| Response::new(Vec::new()))
    }
}

/// The id a print page URI names: exactly `dcprint://localhost/<32 lower-case hex digits>`, nothing else.
fn page_id(uri: &tauri::http::Uri) -> Option<String> {
    let id = uri.path().strip_prefix('/')?;
    (uri.scheme_str() == Some(SCHEME)
        && uri.host() == Some("localhost")
        && uri.port().is_none()
        && uri.query().is_none()
        && id.len() == 32
        && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then(|| id.to_owned())
}

/// The URL the print window opens for `id`.
pub fn page_url(id: &str) -> String {
    format!("{SCHEME}://localhost/{id}")
}

/// Whether the print window may navigate to `url`: only its own page, in either spelling (WebView2 reports the
/// `http://dcprint.localhost/` form), fragments allowed.
pub fn is_page_url(url: &tauri::Url, id: &str) -> bool {
    let own = (url.scheme() == SCHEME && url.host_str() == Some("localhost"))
        || (url.scheme() == "http" && url.host_str() == Some(&format!("{SCHEME}.localhost")));
    own && url.port().is_none() && url.query().is_none() && url.path() == format!("/{id}")
}

/// Whether the print window, at the first `Finished` of its load (WebView2's `NavigationCompleted`, which Wry reports
/// without its success flag), may print: only when that load is of its own page (`url`) and the scheme handler did
/// serve the page (`served`). Anything else (an error page, a refused request, a load of another URL) fails the
/// export with the write error instead of printing whatever is shown.
pub fn ready_to_print(url: &tauri::Url, id: &str, served: bool) -> bool {
    served && is_page_url(url, id)
}

/// Prints through `print` to a temporary file beside `path` and renames it onto `path` (replacing a file the player
/// chose to overwrite) only when `print` succeeded and wrote a PDF. On any failure nothing new is left in the folder
/// and an existing file at `path` is untouched.
pub async fn print_atomically<F, Fut>(path: &Path, print: F) -> Result<(), String>
where
    F: FnOnce(PathBuf) -> Fut,
    Fut: Future<Output = Result<(), String>>,
{
    let parent = path.parent().filter(|p| p.is_dir()).ok_or(WRITE)?;
    let temporary = tempfile::Builder::new()
        .prefix(".demo-coach-export-")
        .suffix(".pdf")
        .tempfile_in(parent)
        .map_err(|_| WRITE)?
        .into_temp_path();
    print(temporary.to_path_buf()).await?;
    let mut head = [0u8; 5];
    std::fs::File::open(&temporary)
        .and_then(|mut f| f.read_exact(&mut head))
        .map_err(|_| WRITE)?;
    if &head != b"%PDF-" {
        return Err(WRITE.into());
    }
    temporary.persist(path).map_err(|_| WRITE)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(uri: &str) -> Request<Vec<u8>> {
        Request::builder().uri(uri).body(Vec::new()).unwrap()
    }
    fn header<'a>(response: &'a Response<Vec<u8>>, name: header::HeaderName) -> &'a str {
        response.headers().get(name).unwrap().to_str().unwrap()
    }

    /// The scheme handler serves a waiting page exactly once, as UTF-8 HTML with the export's own CSP; unknown ids, a
    /// second request, other methods, hosts, paths and queries get an empty 404 that still carries the CSP.
    #[test]
    fn serves_each_page_once_with_the_export_csp() {
        let pages = PrintPages::default();
        let html = "<!doctype html><p>报告 · report</p>".to_owned();
        let id = pages.add(html.clone()).unwrap();
        assert_eq!(id.len(), 32);
        assert_ne!(pages.add("other".into()).unwrap(), id, "ids are random");
        assert_eq!(pages.waiting(), 2);
        let own = window_label(&id);
        assert_eq!(own, format!("report-pdf-{id}"));

        let refused = |uri: String, method: Method| {
            let mut request = get(&uri);
            *request.method_mut() = method;
            let response = pages.respond(&request, &own);
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{uri}");
            assert!(response.body().is_empty(), "{uri}");
            assert_eq!(header(&response, header::CONTENT_SECURITY_POLICY), EXPORT_CSP);
        };
        for uri in [
            format!("dcprint://localhost/{}", "0".repeat(32)),
            format!("dcprint://localhost/{id}?x=1"),
            format!("dcprint://localhost/{id}/"),
            format!("dcprint://localhost/../{id}"),
            format!("dcprint://localhost:80/{id}"),
            format!("dcprint://example.com/{id}"),
            format!("http://dcprint.localhost/{id}"),
            format!("tauri://localhost/{id}"),
            format!("dcprint://localhost/{}", id.to_uppercase()),
            "dcprint://localhost/".into(),
        ] {
            refused(uri, Method::GET);
        }
        refused(page_url(&id), Method::POST);
        refused(page_url(&id), Method::HEAD);
        assert_eq!(pages.waiting(), 2, "refused requests take nothing");
        assert!(!pages.served(&id));

        let response = pages.respond(&get(&page_url(&id)), &own);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), html.as_bytes());
        assert_eq!(header(&response, header::CONTENT_TYPE), "text/html; charset=utf-8");
        assert_eq!(header(&response, header::CONTENT_SECURITY_POLICY), EXPORT_CSP);
        assert_eq!(header(&response, header::CACHE_CONTROL), "no-store");
        assert_eq!(header(&response, header::X_CONTENT_TYPE_OPTIONS), "nosniff");
        assert_eq!(pages.waiting(), 1, "served pages leave memory");
        assert!(pages.served(&id));
        refused(page_url(&id), Method::GET);
        pages.drop_page(&id);
        assert!(!pages.served(&id), "forgotten after printing");
    }

    /// Review suggestion 1: the page goes only to the print window registered for it. Any other webview (the main
    /// window, another print window, a label that merely contains the id) gets the empty 404 and the page stays
    /// waiting for its own window.
    #[test]
    fn serves_a_page_only_to_its_own_print_window() {
        let pages = PrintPages::default();
        let id = pages.add("<p>x</p>".into()).unwrap();
        let other = pages.add("<p>y</p>".into()).unwrap();
        let request = get(&page_url(&id));
        for label in [
            "main".to_owned(),
            window_label(&other),
            format!("{}-2", window_label(&id)),
            format!("x{}", window_label(&id)),
            window_label(&id).to_uppercase(),
            id.clone(),
            String::new(),
        ] {
            let response = pages.respond(&request, &label);
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{label}");
            assert!(response.body().is_empty(), "{label}");
        }
        assert_eq!(pages.waiting(), 2, "a refused webview consumes nothing");
        assert!(!pages.served(&id));
        let response = pages.respond(&request, &window_label(&id));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), b"<p>x</p>");
        assert!(pages.served(&id) && !pages.served(&other));
    }

    /// Review suggestion 2: the print starts only after the window's own page finished loading and the handler did
    /// serve it; an error page, a refused request or another URL fails the export.
    #[test]
    fn prints_only_its_own_served_page() {
        let id = "0123456789abcdef0123456789abcdef";
        let url = |u: &str| -> tauri::Url { u.parse().unwrap() };
        for own in [format!("dcprint://localhost/{id}"), format!("http://dcprint.localhost/{id}")] {
            assert!(ready_to_print(&url(&own), id, true), "{own}");
            assert!(!ready_to_print(&url(&own), id, false), "not served: {own}");
        }
        for other in [
            "about:blank".to_owned(),
            format!("http://dcprint.localhost/{}", "f".repeat(32)),
            format!("http://dcprint.localhost/{id}?retry"),
            "http://tauri.localhost/".into(),
            "https://example.com/".into(),
        ] {
            assert!(!ready_to_print(&url(&other), id, true), "{other}");
        }
        // with the real page store: refused, then served to its own window
        let pages = PrintPages::default();
        let id = pages.add("<p>x</p>".into()).unwrap();
        let finished = url(&format!("http://dcprint.localhost/{id}"));
        pages.respond(&get(&page_url(&id)), "main");
        assert!(!ready_to_print(&finished, &id, pages.served(&id)), "the page went to no one");
        pages.respond(&get(&page_url(&id)), &window_label(&id));
        assert!(ready_to_print(&finished, &id, pages.served(&id)));
    }

    /// After printing the page is dropped whether or not the window ever asked for it.
    #[test]
    fn drops_an_unserved_page() {
        let pages = PrintPages::default();
        let id = pages.add("<p>x</p>".into()).unwrap();
        pages.drop_page(&id);
        assert_eq!(pages.waiting(), 0);
        assert_eq!(pages.respond(&get(&page_url(&id)), &window_label(&id)).status(), StatusCode::NOT_FOUND);
    }

    /// The CSP header is the one every export carries in its meta tag (`export-render.tsx`).
    #[test]
    fn the_csp_is_the_exports_own() {
        let render = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/export-render.tsx"),
        )
        .unwrap();
        assert!(
            render.contains(&format!(r#"http-equiv="Content-Security-Policy" content="{EXPORT_CSP}""#)),
            "export-render.tsx and print_page.rs must use the same CSP"
        );
        assert_eq!(WRITE, "export.error.write");
    }

    /// The print window navigates only to its own page.
    #[test]
    fn the_window_stays_on_its_page() {
        let id = "0123456789abcdef0123456789abcdef";
        let ok = |u: &str| is_page_url(&u.parse().unwrap(), id);
        assert!(ok(&format!("dcprint://localhost/{id}")));
        assert!(ok(&format!("http://dcprint.localhost/{id}")));
        assert!(ok(&format!("http://dcprint.localhost/{id}#round-3")));
        for bad in [
            format!("https://dcprint.localhost/{id}"),
            format!("http://dcprint.localhost/{id}?q"),
            format!("http://dcprint.localhost:8080/{id}"),
            format!("http://dcprint.localhost/{id}x"),
            format!("http://tauri.localhost/{id}"),
            format!("http://dcprint.localhost.example.com/{id}"),
            "https://example.com/".into(),
            "about:blank".into(),
            format!("file:///{id}"),
        ] {
            assert!(!ok(&bad), "{bad}");
        }
    }

    fn block_on<F: Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(future)
    }

    /// A successful print lands at the chosen path (replacing a file the player chose to overwrite); a failed print,
    /// or one that wrote no PDF, leaves the folder as it was.
    #[test]
    fn prints_beside_the_target_then_renames() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("报告 report.pdf");
        std::fs::write(&target, "old").unwrap();
        let entries = || std::fs::read_dir(dir.path()).unwrap().count();

        let seen = std::sync::Mutex::new(None);
        block_on(print_atomically(&target, |tmp| {
            assert_eq!(tmp.parent(), Some(dir.path()), "printed beside the target");
            assert_ne!(tmp, target);
            *seen.lock().unwrap() = Some(tmp.clone());
            async move { std::fs::write(&tmp, b"%PDF-1.7 new").map_err(|_| WRITE.to_owned()) }
        }))
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"%PDF-1.7 new");
        assert!(!seen.into_inner().unwrap().unwrap().exists(), "the temporary name is gone");
        assert_eq!(entries(), 1);

        for print in [
            Box::new(|tmp: PathBuf| {
                std::fs::write(tmp, b"%PDF-partial").unwrap();
                Err::<(), String>(WRITE.into())
            }) as Box<dyn Fn(PathBuf) -> Result<(), String>>,
            Box::new(|tmp: PathBuf| {
                std::fs::write(tmp, b"<html>").unwrap();
                Ok(())
            }),
            Box::new(|tmp: PathBuf| {
                std::fs::write(tmp, b"").unwrap();
                Ok(())
            }),
        ] {
            let result = block_on(print_atomically(&target, |tmp| async move { print(tmp) }));
            assert_eq!(result, Err(WRITE.into()));
            assert_eq!(std::fs::read(&target).unwrap(), b"%PDF-1.7 new", "the old file stays");
            assert_eq!(entries(), 1, "no temporary file is left");
        }

        let missing = dir.path().join("no-such-folder/report.pdf");
        assert_eq!(
            block_on(print_atomically(&missing, |_| async { Ok(()) })),
            Err(WRITE.into())
        );
    }
}
