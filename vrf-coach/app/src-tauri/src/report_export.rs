//! Local-only, static report export. Never expose privacy failures or paths in logs.
use crate::{
    llm::Llm,
    service::Service,
    work::{self, Gate},
};
use regex::Regex;
use std::{io::Write, path::Path, sync::Arc};
use tauri::{AppHandle, Runtime, State};

const PRIVACY: &str = "export.error.privacy";
const WRITE: &str = "export.error.write";
/// The start of every inline schematic picture (`schematic.tsx`): the one URL the export may contain.
const SVG_START: &str = r#"<svg xmlns="http://www.w3.org/2000/svg""#;

// Decode character references before scanning visible text and attributes as well as raw HTML.
fn decoded(raw: &str) -> String {
    let numeric = Regex::new(r"&#(?:(?i:x)([0-9a-fA-F]+)|([0-9]+));?").unwrap();
    numeric
        .replace_all(raw, |c: &regex::Captures<'_>| {
            let number = if let Some(hex) = c.get(1) {
                u32::from_str_radix(hex.as_str(), 16).ok()
            } else {
                c[2].parse().ok()
            };
            number
                .and_then(char::from_u32)
                .map(|ch| ch.to_string())
                .unwrap_or_default()
        })
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
}
pub(crate) fn scan(
    html: &str,
    accounts: &[String],
    ids: &[String],
    paths: &[String],
    ai: &Llm,
) -> Result<(), String> {
    if html.len() > 32 * 1024 * 1024 {
        return Err(PRIVACY.into());
    }
    // Scan both forms: escaping must not hide a secret. Scan resource syntax in raw markup,
    // so an escaped '<b>' in the model's plain text remains permitted.
    for raw in [html.to_owned(), decoded(html)] {
        ai.scan_export(&raw, accounts).map_err(|_| PRIVACY)?;
        let lower = raw.to_lowercase();
        if ids
            .iter()
            .chain(paths)
            .filter(|p| !p.is_empty())
            .any(|p| lower.contains(&p.to_lowercase()))
        {
            return Err(PRIVACY.into());
        }
        // The inline schematic SVG declares the standard SVG namespace on its start tag, and the `p:/` of that URL is
        // not a drive letter. Exactly that spelling at exactly that place is taken out before the path rule; any other
        // URL, spelling or place still matches it (TA-4 fix 2).
        let local = raw.replace(SVG_START, "<svg");
        if Regex::new(r"(?i)(?:file://|[a-z]:[\\/]|/(?:Users|home|private|var|tmp)/|\.vrf\b)")
            .unwrap()
            .is_match(&local)
        {
            return Err(PRIVACY.into());
        }
    }
    // Restrict the document to the inert vocabulary produced by our static renderer.
    let tags = Regex::new(r"(?is)<\s*/?\s*([a-z][a-z0-9:-]*)\b([^>]*)>").unwrap();
    const TAGS: &[&str] = &[
        "html", "head", "meta", "title", "style", "body", "main", "header", "footer", "section",
        "article", "aside", "div", "span", "p", "small", "b", "strong", "i", "br", "h1", "h2",
        "h3", "h4", "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "colgroup",
        "col", "img", "svg", "rect", "line", "circle", "path", "g", "defs", "clippath", "polygon",
        "polyline", "text",
    ];
    let attrs = Regex::new(r#"(?is)([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).unwrap();
    for tag in tags.captures_iter(html) {
        if !TAGS.contains(&tag[1].to_lowercase().as_str()) {
            return Err(PRIVACY.into());
        }
        for attr in attrs.captures_iter(&tag[2]) {
            let name = attr[1].to_lowercase();
            let value = decoded(
                attr.get(2)
                    .or_else(|| attr.get(3))
                    .or_else(|| attr.get(4))
                    .unwrap()
                    .as_str(),
            );
            let value = value.trim().to_lowercase();
            if name == "style" && value.contains('\\') {
                return Err(PRIVACY.into());
            }
            if name.starts_with("on")
                || matches!(
                    name.as_str(),
                    "srcdoc"
                        | "action"
                        | "formaction"
                        | "poster"
                        | "srcset"
                        | "background"
                        | "http-equiv"
                ) && !(tag[1].eq_ignore_ascii_case("meta")
                    && name == "http-equiv"
                    && value == "content-security-policy")
            {
                return Err(PRIVACY.into());
            }
            if name == "src" || name == "href" || name.ends_with(":href") {
                if !value.starts_with('#')
                    && !value.starts_with("data:image/png;base64,")
                    && !value.starts_with("data:font/woff2;base64,")
                {
                    return Err(PRIVACY.into());
                }
            }
        }
    }
    if Regex::new(r"(?i)<\s*script|@import|@charset|expression\s*\(|-moz-binding")
        .unwrap()
        .is_match(html)
    {
        return Err(PRIVACY.into());
    }
    // CSS escapes can disguise resource-loading tokens. Our bundled styles do not
    // use escapes; reject them rather than attempt partial CSS tokenization.
    let styles = Regex::new(r"(?is)<style[^>]*>(.*?)</style>").unwrap();
    if styles.captures_iter(html).any(|c| c[1].contains('\\')) {
        return Err(PRIVACY.into());
    }
    let urls = Regex::new(r#"(?is)url\s*\(\s*['"]?\s*([^)'"\s]+)"#).unwrap();
    if urls
        .captures_iter(&decoded(html))
        .any(|c| !c[1].to_lowercase().starts_with("data:font/woff2;base64,"))
    {
        return Err(PRIVACY.into());
    }
    Ok(())
}
fn atomic_export(path: &Path, html: &str, format: &str) -> Result<(), String> {
    let parent = path.parent().filter(|p| p.is_dir()).ok_or(WRITE)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".demo-coach-export-")
        .tempfile_in(parent)
        .map_err(|_| WRITE)?;
    if format == "html" {
        tmp.write_all(html.as_bytes()).map_err(|_| WRITE)?;
    } else if format == "pdf" {
        #[cfg(target_os = "macos")]
        mac_pdf(html, tmp.path())?;
        #[cfg(not(target_os = "macos"))]
        return Err(WRITE.into());
    } else {
        return Err(WRITE.into());
    }
    tmp.as_file().sync_all().map_err(|_| WRITE)?;
    tmp.persist(path).map_err(|_| WRITE)?;
    Ok(())
}
#[cfg(target_os = "macos")]
fn mac_pdf(html: &str, path: &Path) -> Result<(), String> {
    use std::ffi::{c_char, c_void, CString};
    extern "C" {
        fn dc_export_pdf(
            html: *const c_char,
            path: *const c_char,
            callback: extern "C" fn(*mut c_void, bool),
            context: *mut c_void,
        );
    }
    extern "C" fn finished(context: *mut c_void, ok: bool) {
        // Exactly one completion is guaranteed by the native session.
        let sender = unsafe { Box::from_raw(context.cast::<std::sync::mpsc::Sender<bool>>()) };
        let _ = sender.send(ok);
    }
    let html = CString::new(html).map_err(|_| PRIVACY)?;
    let path = CString::new(path.to_string_lossy().as_bytes()).map_err(|_| WRITE)?;
    let (tx, rx) = std::sync::mpsc::channel();
    unsafe {
        dc_export_pdf(
            html.as_ptr(),
            path.as_ptr(),
            finished,
            Box::into_raw(Box::new(tx)).cast(),
        );
    }
    // Loading is bounded to 60 seconds. Cocoa printing runs on a worker while the
    // app main loop handles WebKit callbacks; only the completed job is persisted.
    if rx.recv().map_err(|_| WRITE)? {
        Ok(())
    } else {
        Err(WRITE.into())
    }
}
/// Both export commands hold a work pass until the file is written (HTML, the macOS PDF and the Windows PDF): an
/// update install waits for them and never leaves a half-written file.
#[tauri::command]
pub async fn export_report<R: Runtime>(
    app: AppHandle<R>,
    gate: State<'_, Arc<Gate>>,
    state: State<'_, Arc<Service>>,
    ai: State<'_, Arc<Llm>>,
    html: String,
    format: String,
    match_ids: Vec<String>,
    player_key: String,
    path: String,
) -> Result<String, String> {
    let _pass = gate.enter(work::EXPORT)?;
    let service = state.inner().clone();
    write_report(
        app,
        html,
        format,
        path,
        move |_| {
            let (accounts, paths) = service.export_context(&match_ids, &player_key)?;
            Ok((accounts, match_ids, paths))
        },
        ai.inner().clone(),
    )
    .await
}

#[tauri::command]
pub async fn coach_export<R: Runtime>(
    app: AppHandle<R>,
    gate: State<'_, Arc<Gate>>,
    state: State<'_, Arc<Service>>,
    ai: State<'_, Arc<Llm>>,
    html: String,
    format: String,
    replay_hashes: Vec<String>,
    path: String,
) -> Result<String, String> {
    let _pass = gate.enter(work::EXPORT)?;
    let service = state.inner().clone();
    write_report(
        app,
        html,
        format,
        path,
        move |cache| service.coach_export_context(&replay_hashes, cache),
        ai.inner().clone(),
    )
    .await
}

type ScanScope = (Vec<String>, Vec<String>, Vec<String>);

async fn write_report<R: Runtime>(
    app: AppHandle<R>,
    html: String,
    format: String,
    path: String,
    scope: impl FnOnce(&Path) -> Result<ScanScope, String> + Send + 'static,
    ai: Arc<Llm>,
) -> Result<String, String> {
    if !matches!(format.as_str(), "html" | "pdf")
        || Path::new(&path)
            .extension()
            .and_then(|x| x.to_str())
            .is_none_or(|x| !x.eq_ignore_ascii_case(&format))
    {
        return Err(WRITE.into());
    }
    let input = tauri::async_runtime::spawn_blocking(move || {
        let cache = crate::cache_path(&app).map_err(|_| WRITE)?;
        let (accounts, ids, mut paths) = scope(&cache)?;
        paths.push(cache.to_string_lossy().into_owned());
        if let Some(home) = std::env::var_os("VRF_COACH_HOME") {
            paths.push(home.to_string_lossy().into_owned());
        }
        scan(&html, &accounts, &ids, &paths, &ai)?;
        Ok::<_, String>((app, html))
    })
    .await
    .map_err(|_| WRITE)?;
    let (app, html) = input?;
    // Windows: WebView2 prints the scanned HTML to a temporary name beside the target, then it is renamed (P6-1a).
    #[cfg(windows)]
    if format == "pdf" {
        crate::print_page::print_atomically(Path::new(&path), |tmp| {
            crate::report_pdf_windows::print_pdf(&app, html, tmp)
        })
        .await?;
        return Ok("written".into());
    }
    let _ = app;
    tauri::async_runtime::spawn_blocking(move || atomic_export(Path::new(&path), &html, &format))
        .await
        .map_err(|_| WRITE)??;
    Ok("written".into())
}
#[tauri::command]
pub fn export_open_folder(path: String) -> Result<(), String> {
    let path = Path::new(&path);
    if !path.is_absolute() || !path.is_file() {
        return Err(WRITE.into());
    }
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open")
        .arg("-R")
        .arg(path)
        .spawn();
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("explorer")
        .arg(format!("/select,{}", path.display()))
        .spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let result = std::process::Command::new("xdg-open")
        .arg(path.parent().ok_or(WRITE)?)
        .spawn();
    result.map(|_| ()).map_err(|_| WRITE.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_private_or_active_content_before_writing() {
        let ai = Llm::default();
        ai.save_key(
            crate::llm::Provider::Openai,
            "fake-export-secret-canary".into(),
            true,
        )
        .unwrap();
        let ids = vec!["1234abcd-5678-4000-9000-123456789abc".into()];
        let paths = vec!["/cache/demo-private".into()];
        for bad in [
            "1234abcd",
            "1234abcd5678",
            "&#49;234abcd",
            "fake-export-secret-canary",
            "fake-export-secret-canar&#121;",
            "<script >alert(1)</script>",
            "<img src='https://example.com/x'>",
            "<img src=https://example.com/x>",
            "<img srcset='x 2x'>",
            "<svg onload='x'>",
            "<style>@import 'https://example.com';</style>",
            "<style>a{background:url(https://example.com)}</style>",
            "<iframe src='data:text/html,x'></iframe>",
            "/cache/demo-private",
            "C:\\Replay\\private.vrf",
            "<meta http-equiv='refresh' content='0;url=https://example.com'>",
        ] {
            assert_eq!(
                scan(bad, &ids, &[], &paths, &ai),
                Err(PRIVACY.into()),
                "canary not rejected"
            );
        }
        assert!(scan(
            "<p>&lt;b&gt;plain text&lt;/b&gt;</p><svg><rect width=2 /></svg>",
            &ids,
            &[],
            &paths,
            &ai
        )
        .is_ok());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.html");
        // The command runs this scan before it ever creates its temporary file.
        let guarded = |html: &str| {
            scan(html, &ids, &[], &paths, &ai).and_then(|_| atomic_export(&path, html, "html"))
        };
        assert!(guarded("<p>1234abcd</p>").is_err());
        assert!(!path.exists());
        assert!(guarded("fake-export-secret-canary").is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        guarded("<p>safe</p>").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "<p>safe</p>");
        assert!(guarded("1234abcd").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "<p>safe</p>");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
    /// TA-4 fix 2 (Review 2, block 1): the inline schematic SVG carries the standard SVG namespace, whose `p:/` once
    /// matched the drive-letter rule and refused every export with a picture. Exactly that namespace on an `<svg>` start
    /// tag is admitted; every real path, local file, replay, account, cache path and external resource is still refused,
    /// in the same document as an admitted picture too.
    #[test]
    fn admits_the_svg_namespace_and_nothing_else() {
        let ai = Llm::default();
        let ids = vec!["1234abcd-5678-4000-9000-123456789abc".into()];
        let paths = vec!["/cache/demo-private".into()];
        let picture = r##"<div class="ta-fig-svg"><svg xmlns="http://www.w3.org/2000/svg" width="720" height="610" viewBox="0 0 720 610" font-family="PingFang SC, 'Helvetica Neue', Arial, sans-serif" data-need-overlays="[&quot;ghost&quot;]"><g><rect x="0" y="0" width="720" height="610" fill="#f4f1ea"/><text x="12" y="20">B 点 · Sage</text><circle cx="40.5" cy="88.25" r="6"/></g></svg></div>"##;
        let ok = |html: &str| scan(html, &ids, &[], &paths, &ai);
        assert_eq!(ok(picture), Ok(()), "a schematic picture is admitted");
        assert_eq!(ok(&format!("<p>{picture}{picture}</p>")), Ok(()), "two variants");
        for bad in [
            "C:\\Users\\me\\report.html",
            "C:/Users/me",
            "d:\\x",
            "file:///tmp/x",
            "/Users/me/x",
            "/home/me/x",
            "match.vrf",
            "1234abcd-5678-4000-9000-123456789abc",
            "1234abcd",
            "/cache/demo-private/x",
            "<img src=\"https://example.com/x.png\">",
            "<img src=\"http://example.com/x.png\">",
            "<g href=\"https://example.com/x\"></g>",
            "<p>http://example.com</p>",
            // the namespace admits nothing around it or under another spelling
            "<svg xmlns=\"http://www.w3.org/2000/svg\"><text>C:/Users/me</text></svg>",
            "<svg xmlns=\"http://www.w3.org/2000/svgC:/x\"></svg>",
            "<svg xmlns=\"http://www.w3.org/2000/svg/../C:/x\"></svg>",
            "<svg xmlns=\"http://example.com/2000/svg\"></svg>",
            "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
            "<svg xmlns=\"http://www.w3.org/2000/svg\" href=\"https://example.com\"></svg>",
            "<div xmlns=\"http://www.w3.org/2000/svg\"></div>",
            "<p>xmlns=\"http://www.w3.org/2000/svg\"</p>",
            "<svg xmlns=&quot;http://www.w3.org/2000/svg&quot;></svg>",
        ] {
            let doc = format!("{picture}{bad}");
            assert_eq!(ok(&doc), Err(PRIVACY.into()), "not refused: {bad}");
        }
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn native_pdf_paginates_a4_without_a_dialog() {
        // A separate NSApplication pumps Cocoa's main loop in cargo test. The shipping
        // app links the exact same source and calls it on its existing main loop.
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("input.html");
        let output = dir.path().join("output.pdf");
        std::fs::write(&input, "<!doctype html><style>@page{size:A4;margin:16mm}section{break-before:page}</style><h1>First page</h1><section><h1>Second page</h1></section>").unwrap();
        let result = std::process::Command::new(env!("DC_PDF_TEST_BIN"))
            .arg(&input)
            .arg(&output)
            .output()
            .unwrap();
        assert!(result.status.success());
        assert_eq!(String::from_utf8(result.stdout).unwrap().trim(), "pages=2");
        let pdf = std::fs::read(output).unwrap();
        assert!(pdf.starts_with(b"%PDF-"));
        assert!(pdf.len() > 1000);
    }
}
