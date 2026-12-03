//! `preview:` protocol: serves the files of a repository or folder to the HTML
//! preview, so a page's scripts can run in an origin of their own, apart from
//! the app's (which has IPC). Files are read through the agent, like
//! everything else, so WSL repos work too.
//!
//! A page is opened with `preview_open`, which returns a base URL with a
//! random token. The token maps to one repo (and commit): the page can read
//! files of that repo only. The UI shows the page in an iframe sandboxed with
//! `allow-scripts` only; this origin has no capabilities, so Tauri refuses
//! its IPC calls (checked: `invoke` from a page has no effect).
//!
//! Whether scripts run at all is the user's choice, asked in the UI (see
//! HtmlView.tsx). Internet access is a second choice, kept in the token: the
//! page's CSP allows only this origin unless it was granted.
//!
//! A page's scripts can read what this serves, so it serves less than the
//! repo holds: never a path with a dot segment (`.git/config`, `.env`,
//! `.npmrc`…), never a symlink (the agent refuses them), and in a working
//! tree no file git ignores (local secrets), except next to a page that is
//! itself ignored (a build in `dist/` and its assets).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use debutuuru_core::location::Location;
use serde_json::{json, Value};
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

use crate::agents::Agents;

pub const SCHEME: &str = "preview";

/// The origin pages are served from, as the webview sees it.
#[cfg(windows)]
pub const ORIGIN: &str = "http://preview.localhost";
#[cfg(not(windows))]
pub const ORIGIN: &str = "preview://localhost";

/// What a token serves: a repo or folder (`repo` as the UI names it), for a
/// commit its rev, and the page it was opened for.
struct Root {
    repo: String,
    rev: Option<String>,
    network: bool,
    page: String,
    /// Paths git doesn't ignore, per folder, briefly kept.
    visible: Mutex<HashMap<String, (Instant, Listing)>>,
}

/// A folder's paths that git doesn't ignore; None when the root isn't a repo.
type Listing = Option<Arc<HashSet<String>>>;

/// How long a folder's "not ignored" list is reused (a page loads many files
/// at once; new files show up after this).
const LISTING_TTL: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct Previews(Mutex<HashMap<String, Arc<Root>>>);

/// 128 random bits from the OS, as hex: the only key to a repo's files.
fn token() -> Result<String, String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// A base URL (ending in `/`) under which `page` and the files it uses are
/// served.
#[tauri::command]
pub fn preview_open(
    previews: tauri::State<'_, Previews>,
    repo: String,
    rev: Option<String>,
    network: bool,
    page: String,
) -> Result<String, String> {
    let t = token()?;
    let root = Root {
        repo,
        rev,
        network,
        page,
        visible: Mutex::default(),
    };
    previews
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(t.clone(), Arc::new(root));
    Ok(format!("{ORIGIN}/{t}/"))
}

/// Forgets a base URL from `preview_open` (the page was closed).
#[tauri::command]
pub fn preview_close(previews: tauri::State<'_, Previews>, base: String) {
    if let Some(t) = base.strip_prefix(ORIGIN).map(|r| r.trim_matches('/')) {
        previews
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(t);
    }
}

/// Only this origin (the repo's own files), plus inline code.
const CSP_LOCAL: &str = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'self' 'unsafe-inline' data:; connect-src 'self'; form-action 'none'";
/// With internet: scripts, styles, fonts and requests from any https site.
const CSP_NETWORK: &str = "default-src 'self' data: blob: https:; script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:; style-src 'self' 'unsafe-inline' data: https:; img-src 'self' data: blob: https: http:; connect-src 'self' https: wss:; form-action 'none'";

fn mime(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn plain(status: StatusCode, text: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        // So the page sees a plain 404 rather than a CORS failure.
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(text.as_bytes().to_vec())
        .unwrap_or_default()
}

fn parent(rel: &str) -> &str {
    rel.rsplit_once('/').map_or("", |(d, _)| d)
}

/// The paths in `dir` that git doesn't ignore; None when the root isn't a
/// repository (a plain folder: nothing is ignored there).
fn visible(agents: &Agents, root: &Root, dir: &str) -> Listing {
    let mut cache = root.visible.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, list)) = cache.get(dir) {
        if at.elapsed() < LISTING_TTL {
            return list.clone();
        }
    }
    let list = agents
        .call(
            &Location::parse(&root.repo),
            debutuuru_protocol::git::TREE,
            json!({ "path": dir, "show_ignored": false }),
        )
        .ok()
        .and_then(|v| v.as_array().cloned())
        .map(|entries| {
            Arc::new(
                entries
                    .iter()
                    .filter_map(|e| e.get("path").and_then(Value::as_str).map(str::to_owned))
                    .collect::<HashSet<_>>(),
            )
        });
    cache.insert(dir.to_owned(), (Instant::now(), list.clone()));
    list
}

/// Whether a page may read `rel` (clean, `/`-separated): see the module docs.
fn allowed(agents: &Agents, root: &Root, rel: &str) -> bool {
    if rel.split('/').any(|s| s.starts_with('.')) {
        return false;
    }
    // A commit holds only what was committed: nothing ignored.
    if root.rev.is_some() {
        return true;
    }
    let Some(here) = visible(agents, root, parent(rel)) else {
        return true;
    };
    if here.contains(rel) {
        return true;
    }
    // Ignored (or missing): only beside a page that is ignored itself, under
    // its folder, and never at the repo root.
    let page_dir = parent(&root.page);
    let page_ignored = visible(agents, root, page_dir).is_some_and(|s| !s.contains(&root.page));
    page_ignored && !page_dir.is_empty() && rel.starts_with(&format!("{page_dir}/"))
}

/// `/<token>/<path>` → the file's bytes.
fn serve(previews: &Previews, agents: &Agents, uri_path: &str) -> Response<Vec<u8>> {
    let rest = uri_path.trim_start_matches('/');
    let (tok, rel) = rest.split_once('/').unwrap_or((rest, ""));
    let Some(root) = previews
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(tok)
        .cloned()
    else {
        return plain(StatusCode::NOT_FOUND, "unknown preview");
    };
    let rel = percent_decode(rel).replace('\\', "/");
    if rel.is_empty()
        || rel.split('/').any(|s| s == ".." || s.is_empty())
        || !allowed(agents, &root, &rel)
    {
        return plain(StatusCode::NOT_FOUND, "not found");
    }
    let loc = Location::parse(&root.repo);
    let (method, params) = match &root.rev {
        Some(rev) => (
            debutuuru_protocol::git::READ_BYTES,
            json!({ "path": rel, "rev": rev }),
        ),
        None => (debutuuru_protocol::fs::READ_BYTES, json!({ "path": rel })),
    };
    let bytes = agents
        .call(&loc, method, params)
        .ok()
        .and_then(|v: Value| v.get("base64").and_then(Value::as_str).map(str::to_owned))
        .and_then(|b| base64::engine::general_purpose::STANDARD.decode(b).ok());
    let Some(bytes) = bytes else {
        return plain(StatusCode::NOT_FOUND, "not found");
    };
    Response::builder()
        .header(header::CONTENT_TYPE, mime(&rel))
        .header(
            "Content-Security-Policy",
            if root.network { CSP_NETWORK } else { CSP_LOCAL },
        )
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store")
        .body(bytes)
        .unwrap_or_default()
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn handle<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    let path = request.uri().path().to_owned();
    std::thread::spawn(move || {
        let agents = app.state::<Arc<Agents>>();
        let previews = app.state::<Previews>();
        responder.respond(serve(&previews, &agents, &path));
    });
}
