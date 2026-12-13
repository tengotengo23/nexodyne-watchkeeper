"use strict";
// P2-356: the literal guard of the 80/20 contract.
// A rewrite may reword the request; it may never lose what the user named. extractLiterals() lists the file paths,
// code spans, quoted text, URLs, flags, identifiers and numbers of the prompt; guardLiterals() puts back, word for
// word, each one the rewrite dropped. Plain regular expressions: no model call, the same answer every time.
// The same table as reprompt/server/reprompt_engine.py (extract_literals, guard_literals);
// test/fixtures/reprompt-literal-vectors.json keeps the two in step.

const LIT_MAX = 40;
const LIT_SCAN_MAX = 20000; // the finder reads this much of a prompt; a longer one is a paste, not a request
const EXT =
  "(?:py|pyi|js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|mdx|yml|yaml|toml|sh|zsh|bash|html|htm|css|scss|sql|go|rs|java|kt|" +
  "swift|c|h|cc|cpp|hpp|cs|rb|php|txt|lock|env|cfg|conf|ini|xml|csv|tsv|plist|gradle|vue|svelte|ipynb|pdf|png|jpg|svg|log)";

// [kind, pattern, group]: a group of 1 means the literal is the text between two one-character marks
const PATTERNS = [
  ["code", /`([^`\n]{1,200})`/g, 1],
  ["quote", /["“„«]([^"“”„«»\n]{2,200})["”“»]/g, 1],
  ["url", /\bhttps?:\/\/[^\s<>"'`)\]]+/g, 0],
  ["path", /(?<![\w/.~-])(?:~|\.{1,2}|\$\{?[A-Z_][A-Z0-9_]*\}?)?\/(?:[\w.@+-]+\/)*[\w.@+-]+/g, 0],
  ["path", /(?<![\w/.@+-])(?:[\w.@+-]+\/)+[\w.@+-]*\.[A-Za-z0-9]{1,8}\b/g, 0],
  ["path", /(?<![\w/.@+-])(?:[\w@+-]+\/){2,}[\w.@+-]+/g, 0],
  ["file", new RegExp("(?<![\\w/.@+-])[\\w@+-][\\w.@+-]*\\." + EXT + "\\b", "g"), 0],
  ["file", /(?<![\w/.-])\.[A-Za-z][\w-]*(?:\.[\w-]+)*/g, 0],
  ["flag", /(?<![\w-])--[a-z][\w-]+(?:=[^\s,;]+)?/g, 0],
  ["env", /\$\{?[A-Z_][A-Z0-9_]{2,}\}?/g, 0],
  ["call", /(?:(?<![\w.])|(?<=[^\w.]\.)|(?<=^\.))[A-Za-z_][\w.]*\(\)/g, 0],
  ["ident", /\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+\b/g, 0],
  ["ident", /\b[A-Za-z]+_[A-Za-z0-9_]+\b/g, 0],
  ["ident", /\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, 0],
  ["ident", /\bE[A-Z]{4,}\b|\b(?:TS|CS|LNK|E)\d{3,5}\b/g, 0],
  ["name", /\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b/g, 0],
  ["number", /(?<![\w.])v?\d+(?:[.,:/]\d+)*[A-Za-z%]*/g, 0],
];
// Each pattern starts once in a run of its own characters (the lookbehinds), so a long `a.a.a.` or `@a@a@a` costs
// one pass, not one pass for each character.
// Abbreviations and everyday product names: words, not symbols.
const STOP = new Set([
  "e.g", "i.e", "a.m", "p.m", "u.s", "u.k", "etc", "vs", "iphone", "ipad", "ios", "ipados", "macos", "imac", "icloud", "ebay",
  "javascript", "typescript", "github", "gitlab", "youtube", "paypal", "wordpress", "linkedin", "whatsapp", "openai", "chatgpt",
]);
const TRIM = { path: /[.,;:!?]+$/, url: /[.,;:!?]+$/, file: /[.,;:!?]+$/, ident: /[.,;:!?]+$/, call: /[.,;:!?]+$/, number: /[.,]+$/ };
const LIST_KINDS = ["code", "path", "file", "url", "flag", "env", "call", "ident"]; // what a Target Files/Symbols list names

// `1.` or `2)` that numbers a list is not a figure of the request
function isListMark(src, start, end) {
  if (end - start > 2 || !/^\d+$/.test(src.slice(start, end))) return false;
  const nxt = src.slice(end, end + 1);
  const line = src.slice(src.lastIndexOf("\n", start - 1) + 1, start);
  if (nxt === ")") return line.lastIndexOf("(") <= line.lastIndexOf(")"); // `2) next step`, not the end of `(was 80)`
  return nxt === "." && !line.trim() && [" ", "\t"].includes(src.slice(end + 1, end + 2));
}

// The prompt's literals in order of first appearance. A match that lies inside a longer one is part of it.
function extractLiterals(text, withKind = false) {
  const src = String(text || "").slice(0, LIT_SCAN_MAX);
  const spans = [];
  for (const [patKind, pat, group] of PATTERNS) {
    for (const m of src.matchAll(pat)) {
      let kind = patKind;
      let lit = String(m[group]).trim();
      if (TRIM[kind]) lit = lit.replace(TRIM[kind], "");
      if (!lit || (lit.length < 2 && kind !== "number") || STOP.has(lit.toLowerCase())) continue;
      const start = m.index + (group ? 1 : 0);
      if (kind === "path" && /^[\d/.,:]+$/.test(lit)) kind = "number"; // a date such as 2026/12/13 is a figure, not a file
      if (kind === "number" && isListMark(src, start, start + lit.length)) continue;
      spans.push([start, start + lit.length, kind, lit]);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || (a[0] - a[1]) - (b[0] - b[1]));
  const kept = [];
  const seen = new Set();
  let covered = 0;
  for (const [start, end, kind, lit] of spans) {
    if (start < covered) continue;
    covered = end;
    if (!seen.has(lit)) { seen.add(lit); kept.push([kind, lit]); }
  }
  const out = kept.slice(0, LIT_MAX);
  return withKind ? out : out.map(([, lit]) => lit);
}

const fmt = (lit) => (lit.includes("`") ? `"${lit}"` : `\`${lit}\``);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");

// True when the text has the literal as a whole token: `20` is not in `200ms`, `src/app.js` not in `src/app.json`,
// `.env` not in `.env.local`, `--force` not in `--force-with-lease`. A doubt counts as missing: the guard repeats it.
function present(kind, lit, text) {
  const e = escapeRe(lit);
  if (kind === "number") return new RegExp("(?<![\\w.])" + e + "(?![\\w])").test(text);
  return new RegExp("(?<![\\w/.~-])" + e + "(?![\\w/]|-[\\w-]|\\.\\w)").test(text); // `app.js-ში` (a Georgian case ending) still has `app.js`
}

const TARGET_RE = /^##\s+Target Files\/Symbols\b[\s\S]*?(?=\n##\s+|(?![\s\S]))/im;
const OBJECTIVE_RE = /^##\s+(?:Objective|Goal)\b[\s\S]*?(?=\n##\s+|(?![\s\S]))/im;

// The rewrite with every dropped literal put back under `## Target Files/Symbols`, and the count.
// A rewrite without that section gets it straight after the Objective (first, when there is none): the place the
// contract gives it, and one the hooks' 4,000-character cut of a long rewrite does not reach.
function guardLiterals(original, rewritten) {
  const lits = extractLiterals(original, true);
  let text = String(rewritten || "");
  const missing = lits.filter(([kind, lit]) => !present(kind, lit, text)).map(([, lit]) => lit);
  if (missing.length) {
    const block = "Verbatim from the user (keep exactly):\n" + missing.map((lit) => `- ${fmt(lit)}`).join("\n");
    const m = TARGET_RE.exec(text);
    if (m) {
      const end = m.index + m[0].length;
      const rest = text.slice(end); // "" or the next heading with its newline: keep a blank line before it
      text = text.slice(0, end).replace(/\s+$/, "") + "\n" + block + (rest ? "\n" + rest : "");
    } else {
      const section = "## Target Files/Symbols\n" + block;
      const o = OBJECTIVE_RE.exec(text);
      const end = o ? o.index + o[0].length : 0;
      const head = text.slice(0, end).replace(/\s+$/, "");
      text = [head, section, text.slice(end).trim()].filter(Boolean).join("\n\n");
    }
  }
  return { text, found: lits.length, restored: missing };
}

module.exports = { extractLiterals, guardLiterals, fmt, LIST_KINDS, LIT_MAX, LIT_SCAN_MAX, PATTERNS };
