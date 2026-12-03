// Formatted JSON for the viewer: re-indents a minified (or messy) JSON file
// without parsing its values, so nothing changes but whitespace: big numbers
// keep every digit, strings keep their escapes, and JSONC comments and
// trailing commas stay. Linear, so a few MB take a few tens of ms.

/** Files shown formatted by default (when that changes anything). */
export const isJsonPath = (path: string) => /\.(json|jsonc|json5|geojson|webmanifest|map)$/i.test(path);

const DELIM = /[\s,:[\]{}"'/]/;

/** `src` indented with two spaces; null if its brackets don't match (a
 *  truncated file) or it isn't an object or array. */
export function formatJson(src: string): string | null {
  const out: string[] = [];
  const stack: string[] = [];
  const pad = () => "\n" + "  ".repeat(stack.length);
  /** Drops the indentation just written (before a closing bracket). */
  const trimEnd = () => {
    while (out.length && /^\s*$/.test(out[out.length - 1])) out.pop();
    if (out.length) out[out.length - 1] = out[out.length - 1].replace(/\s+$/, "");
  };
  const n = src.length;
  let i = 0;
  /** End of the last token written: a line comment right after it (no
   *  newline between) stays on its line. */
  let last = 0;
  /** The output ends with a line comment and its newline. */
  let afterComment = false;
  const skipWs = () => {
    while (i < n && /\s/.test(src[i])) i++;
  };
  const token = (t: string, end: number) => {
    out.push(t);
    i = last = end;
    afterComment = false;
  };
  skipWs();
  if (src[i] !== "{" && src[i] !== "[") return null;

  while (i < n) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      if (j >= n) return null;
      token(src.slice(i, j + 1), j + 1);
    } else if (c === "/" && src[i + 1] === "/") {
      const end = src.indexOf("\n", i);
      const j = end < 0 ? n : end;
      if (last > 0 && !src.slice(last, i).includes("\n") && !afterComment) {
        trimEnd();
        out.push(" ");
      }
      out.push(src.slice(i, j).trimEnd(), pad());
      i = j;
      afterComment = true;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) return null;
      const fresh = /\n\s*$/.test(out[out.length - 1] ?? "");
      token((fresh ? "" : " ") + src.slice(i, end + 2) + " ", end + 2);
    } else if (c === "{" || c === "[") {
      const close = c === "{" ? "}" : "]";
      i++;
      skipWs();
      if (src[i] === close) {
        token(c + close, i + 1);
      } else {
        stack.push(close);
        token(c, i);
        out.push(pad());
      }
    } else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return null;
      if (!afterComment) trimEnd();
      else out.pop();
      out.push(pad());
      token(c, i + 1);
    } else if (c === ",") {
      if (!afterComment) trimEnd();
      token(",", i + 1);
      out.push(pad());
    } else if (c === ":") {
      token(": ", i + 1);
    } else {
      let j = i + 1;
      while (j < n && !DELIM.test(src[j])) j++;
      token(src.slice(i, j), j);
    }
  }
  if (stack.length) return null;
  return out.join("").trimEnd() + "\n";
}
