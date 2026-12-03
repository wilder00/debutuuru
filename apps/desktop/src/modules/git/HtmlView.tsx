// Rendered HTML: the page as a browser would show it, inside the app.
//
// The page comes from the repository or folder, so it's untrusted. It runs in
// an iframe sandboxed without `allow-scripts` (no scripts, forms or popups)
// and with its own CSP that allows no network at all: external stylesheets,
// fonts and images (tracking pixels) stay blocked. Relative images,
// stylesheets and fonts are read through the agent, which also works for WSL
// repos, and inlined as data URLs. `allow-same-origin` only lets this
// component catch link clicks; the page itself can't run anything.
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FileBytes } from "../../bindings/FileBytes";
import { joinPath, type Link } from "./links";

type Props = {
  /** Reads a file of the repository or folder (stable between renders). */
  readBytes: (path: string) => Promise<FileBytes>;
  path: string;
  text: string;
  /** Opens a repo file or folder (relative links). */
  onFollow: (link: Link) => void;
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

type Built = { html: string; blocked: boolean };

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
  if (doc.querySelector("script, iframe, object, embed")) blocked = true;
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
  return { html: (doc.doctype ? "<!DOCTYPE html>" : "") + doc.documentElement.outerHTML, blocked };
}

export function HtmlView({ readBytes, path, text, onFollow }: Props) {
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
    build(text, path, readBytes).then((b) => !stale && setBuilt(b), () => !stale && setBuilt({ html: "", blocked: false }));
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
      {built.blocked && <div className="banner">{t("git.filesView.htmlLimits")}</div>}
      <iframe ref={frame} className="html-frame" sandbox="allow-same-origin" srcDoc={built.html} title={path} onLoad={onLoad} />
    </div>
  );
}
