// Rendered HTML: the page as a browser would show it, inside the app.
//
// The page comes from the repository or folder, so it's untrusted. By
// default it's shown without its scripts: in an iframe sandboxed without
// `allow-scripts` (no scripts, forms or popups) and with its own CSP that
// allows no network at all, so external stylesheets, fonts and images
// (tracking pixels) stay blocked. Relative images, stylesheets and fonts are
// read through the agent, which also works for WSL repos, and inlined as
// data URLs. `allow-same-origin` only lets this component catch link clicks;
// the page itself can't run anything.
//
// A page with scripts can run them when the user allows it (once, or always
// for that folder in Settings). It's then served by the shell's `preview:`
// protocol (src-tauri/src/preview.rs) from an origin of its own with no IPC
// rights, in an iframe sandboxed with `allow-scripts` only: no access to the
// app, its files limited to the repo, and no internet unless allowed too.
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Globe, Play, ShieldCheck, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FileBytes } from "../../bindings/FileBytes";
import { useSettings } from "../../settings/SettingsProvider";
import { joinPath, type Link } from "./links";

/** Where scripts may run from: the tab's repo or folder, and the commit. */
export type PreviewRoot = { repo: string; rev: string | null };

type Props = {
  /** Reads a file of the repository or folder (stable between renders). */
  readBytes: (path: string) => Promise<FileBytes>;
  path: string;
  text: string;
  /** Opens a repo file or folder (relative links). */
  onFollow: (link: Link) => void;
  /** Lets the page's scripts run (on request); none: never. */
  root?: PreviewRoot;
};

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  css: "text/css",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
};

/** Files read for one page at most (each is up to the agent's 10 MiB). */
const MAX_FILES = 200;
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline' data:; font-src data:";

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const isExternal = (href: string) => /^(https?:|mailto:|tel:)/i.test(href);
const hasScheme = (u: string) => /^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith("//");

/** A relative URL of the page as a repo path; null for anything else. */
function repoPath(dir: string, url: string): string | null {
  const u = url.trim();
  if (!u || hasScheme(u) || u.startsWith("#")) return null;
  try {
    return joinPath(u.startsWith("/") ? "" : dir, decodeURIComponent(u.split(/[?#]/)[0]));
  } catch {
    return null;
  }
}

const decode = (b64: string) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

async function replaceAsync(s: string, re: RegExp, fn: (...m: string[]) => Promise<string>): Promise<string> {
  const found = [...s.matchAll(re)];
  const out = await Promise.all(found.map((m) => fn(...(m as unknown as string[]))));
  let i = 0;
  return s.replace(re, () => out[i++]);
}

/** `scripts`: the page has scripts or event handlers, which don't run here. */
type Built = { html: string; blocked: boolean; scripts: boolean };

/** The page with its relative files inlined, ready for `srcdoc`. */
async function build(text: string, path: string, read: (path: string) => Promise<FileBytes>): Promise<Built> {
  const doc = new DOMParser().parseFromString(text, "text/html");
  let blocked = false;
  let budget = MAX_FILES;
  const cache = new Map<string, Promise<FileBytes | null>>();
  const bytes = (p: string) => {
    let b = cache.get(p);
    if (!b) {
      b = budget-- > 0 ? read(p).catch(() => null) : Promise.resolve(null);
      cache.set(p, b);
    }
    return b;
  };
  /** `url` (relative to `dir`) as a data URL; external ones are left to the CSP. */
  const dataUrl = async (dir: string, url: string): Promise<string | null> => {
    if (/^https?:|^\/\//i.test(url.trim())) blocked = true;
    const p = repoPath(dir, url);
    const mime = p && MIME[p.slice(p.lastIndexOf(".") + 1).toLowerCase()];
    if (!p || !mime) return null;
    const b = await bytes(p);
    return b ? `data:${mime};base64,${b.base64}` : null;
  };
  /** A stylesheet at `dir`: its `@import`s inlined, its `url()`s as data URLs. */
  const css = async (src: string, dir: string, depth = 0): Promise<string> => {
    const imported = await replaceAsync(src, /@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1\s*\)?([^;]*);/g, async (all, _q, url) => {
      const p = repoPath(dir, url);
      if (/^https?:|^\/\//i.test(url)) blocked = true;
      if (!p || depth > 4) return all;
      const b = await bytes(p);
      return b ? await css(decode(b.base64), dirOf(p), depth + 1) : all;
    });
    return replaceAsync(imported, /url\(\s*(['"]?)([^'")]+)\1\s*\)/g, async (all, _q, url) => {
      if (url.startsWith("data:")) return all;
      const d = await dataUrl(dir, url);
      return d ? `url("${d}")` : all;
    });
  };

  const dir = dirOf(path);
  const scripts = !!doc.querySelector("script") || [...doc.querySelectorAll("*")].some((el) => [...el.attributes].some((a) => /^on/i.test(a.name)));
  if (doc.querySelector("iframe, object, embed")) blocked = true;
  doc.querySelectorAll("script, noscript, base, iframe, frame, object, embed, meta[http-equiv], link[rel~='icon']").forEach((e) => e.remove());
  const jobs: Promise<unknown>[] = [];
  for (const link of doc.querySelectorAll<HTMLLinkElement>("link[rel~='stylesheet'][href]")) {
    const href = link.getAttribute("href") ?? "";
    const p = repoPath(dir, href);
    if (!p) {
      if (/^https?:|^\/\//i.test(href)) blocked = true;
      continue;
    }
    jobs.push(
      bytes(p).then(async (b) => {
        if (!b) return;
        const style = doc.createElement("style");
        const media = link.getAttribute("media");
        if (media) style.setAttribute("media", media);
        style.textContent = await css(decode(b.base64), dirOf(p));
        link.replaceWith(style);
      }),
    );
  }
  for (const style of doc.querySelectorAll("style")) jobs.push(css(style.textContent ?? "", dir).then((s) => (style.textContent = s)));
  for (const el of doc.querySelectorAll<HTMLElement>("[style*='url(']")) jobs.push(css(el.getAttribute("style") ?? "", dir).then((s) => el.setAttribute("style", s)));
  for (const [sel, attr] of [["img[src], input[src], source[src]", "src"], ["video[poster]", "poster"], ["image[href], use[href]", "href"]] as const) {
    for (const el of doc.querySelectorAll(sel)) {
      const url = el.getAttribute(attr) ?? "";
      if (url.startsWith("data:")) continue;
      // srcset would win over the inlined src, and can't be read here.
      el.removeAttribute("srcset");
      jobs.push(dataUrl(dir, url).then((d) => d && el.setAttribute(attr, d)));
    }
  }
  await Promise.all(jobs);

  const meta = doc.createElement("meta");
  meta.setAttribute("http-equiv", "Content-Security-Policy");
  meta.setAttribute("content", CSP);
  doc.head.prepend(meta);
  // Keep quirks mode for pages written without a doctype.
  return { html: (doc.doctype ? "<!DOCTYPE html>" : "") + doc.documentElement.outerHTML, blocked, scripts };
}

export function HtmlView({ readBytes, path, text, onFollow, root }: Props) {
  const { preview, updatePreview } = useSettings();
  const trust = root ? preview.trusted.find((f) => f.path === root.repo) : undefined;
  /** Scripts allowed for this page (trusted folder, or "Run" pressed). */
  const [run, setRun] = useState(!!trust);
  /** Internet for a page run once (a trusted folder keeps its own). */
  const [network, setNetwork] = useState(false);
  useEffect(() => setRun(!!trust), [path, root?.repo, root?.rev, !!trust]);
  const net = trust ? trust.network : network;

  const setTrust = (on: boolean, withNetwork = net) => {
    if (!root) return;
    const rest = preview.trusted.filter((f) => f.path !== root.repo);
    updatePreview({ trusted: on ? [...rest, { path: root.repo, network: withNetwork }] : rest });
  };
  const toggleNetwork = () => (trust ? setTrust(true, !trust.network) : setNetwork((n) => !n));

  if (root && run) {
    return (
      <ScriptPage root={root} path={path} text={text} network={net} trusted={!!trust} onNetwork={toggleNetwork} onStop={() => setRun(false)} onUntrust={() => setTrust(false)} />
    );
  }
  return (
    <SafePage
      readBytes={readBytes}
      path={path}
      text={text}
      onFollow={onFollow}
      onRun={root && (() => setRun(true))}
      onTrust={root && (() => (setTrust(true), setRun(true)))}
    />
  );
}

/** The page without its scripts (inlined into `srcdoc`). */
function SafePage({ readBytes, path, text, onFollow, onRun, onTrust }: Omit<Props, "root"> & { onRun?: () => void; onTrust?: () => void }) {
  const { t } = useTranslation();
  const [built, setBuilt] = useState<Built | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const follow = useRef(onFollow);
  follow.current = onFollow;
  /** Scroll kept when the same page is shown again (the file changed). */
  const scroll = useRef<{ path: string; x: number; y: number } | null>(null);

  useEffect(() => {
    let stale = false;
    const w = frame.current?.contentWindow;
    if (w && scroll.current?.path === path) scroll.current = { path, x: w.scrollX, y: w.scrollY };
    else scroll.current = { path, x: 0, y: 0 };
    build(text, path, readBytes).then(
      (b) => !stale && setBuilt(b),
      () => !stale && setBuilt({ html: "", blocked: false, scripts: false }),
    );
    return () => {
      stale = true;
    };
  }, [text, path, readBytes]);

  const onLoad = () => {
    const d = frame.current?.contentDocument;
    const w = frame.current?.contentWindow;
    if (!d || !w) return;
    if (scroll.current) w.scrollTo(scroll.current.x, scroll.current.y);
    d.addEventListener("scroll", () => scroll.current && ((scroll.current.x = w.scrollX), (scroll.current.y = w.scrollY)), { passive: true });
    d.addEventListener("click", (e) => {
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute("href") ?? "";
      if (isExternal(href)) void openUrl(href);
      else if (href.startsWith("#")) {
        const id = decodeURIComponent(href.slice(1));
        (d.getElementById(id) ?? d.getElementsByName(id)[0])?.scrollIntoView({ block: "start" });
      } else if (!hasScheme(href)) follow.current({ from: 0, to: 0, spec: href, lang: "html" });
    });
  };

  if (!built) return <div className="empty">{t("common.loading")}</div>;
  return (
    <div className="html-view">
      {built.scripts && onRun ? (
        <div className="banner warn html-scripts" role="status">
          <span>{t("git.filesView.script.notice")}</span>
          <button onClick={onRun}>
            <Play size={14} /> {t("git.filesView.script.run")}
          </button>
          <button onClick={onTrust} title={t("git.filesView.script.trustHint")}>
            <ShieldCheck size={14} /> {t("git.filesView.script.trust")}
          </button>
        </div>
      ) : (
        (built.blocked || built.scripts) && <div className="banner">{t("git.filesView.htmlLimits")}</div>
      )}
      <iframe ref={frame} className="html-frame" sandbox="allow-same-origin" srcDoc={built.html} title={path} onLoad={onLoad} />
    </div>
  );
}

type ScriptProps = {
  root: PreviewRoot;
  path: string;
  /** Only to reload the page when the file changes. */
  text: string;
  network: boolean;
  trusted: boolean;
  onNetwork: () => void;
  onStop: () => void;
  onUntrust: () => void;
};

/** The page with its scripts, served from its own origin (no IPC). */
function ScriptPage({ root, path, text, network, trusted, onNetwork, onStop, onUntrust }: ScriptProps) {
  const { t } = useTranslation();
  const [base, setBase] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Bumped when the file changes, so the page loads again. */
  const [version, setVersion] = useState(0);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else setVersion((v) => v + 1);
  }, [text]);

  useEffect(() => {
    let stale = false;
    let opened: string | null = null;
    setBase(null);
    setFailed(null);
    invoke<string>("preview_open", { repo: root.repo, rev: root.rev, network, page: path }).then(
      (b) => {
        opened = b;
        if (stale) void invoke("preview_close", { base: b });
        else setBase(b);
      },
      (e) => !stale && setFailed(String(e)),
    );
    return () => {
      stale = true;
      if (opened) void invoke("preview_close", { base: opened });
    };
  }, [root.repo, root.rev, network, path]);

  const src = base && base + path.split("/").map(encodeURIComponent).join("/") + `?v=${version}`;
  return (
    <div className="html-view">
      <div className="banner html-scripts" role="status">
        <span>{t(trusted ? "git.filesView.script.runningTrusted" : "git.filesView.script.running")}</span>
        <button className={network ? "on" : ""} aria-pressed={network} onClick={onNetwork} title={t("git.filesView.script.networkHint")}>
          <Globe size={14} /> {t(network ? "git.filesView.script.networkOn" : "git.filesView.script.networkOff")}
        </button>
        {trusted && <button onClick={onUntrust}>{t("git.filesView.script.untrust")}</button>}
        <button onClick={onStop}>
          <Square size={14} /> {t("git.filesView.script.stop")}
        </button>
      </div>
      {failed ? (
        <div className="empty danger">{failed}</div>
      ) : src ? (
        <iframe key={src} className="html-frame" sandbox="allow-scripts" src={src} title={path} />
      ) : (
        <div className="empty">{t("common.loading")}</div>
      )}
    </div>
  );
}
