"use strict";

// P2-272 (spec section 3.5): JS mirror of reprompt/scripts/prompt_prefix.py, the one prompt-prefix grammar.
// Both pass test/fixtures/prompt-prefix-vectors.json; change them together.
//   raw (pass untouched): `raw:` `rp-raw:` `/wk raw:` `:raw <body>`
//   rewrite: `rp:` `reprompt:` `re-prompt:` `rp-spec:` `rp-deep:` `rp-bug:` `rp-refactor:` `rp-concise:` `rp-short:`
//            `:rp <body>` `:reprompt <body>` `:re-prompt <body>`  (colon-first forms need white space after the word)
// Machine turns (a leading hyphenated tag) and loop text ("[Re-Prompt ·" and friends) are never rewritten.
// P2-273: a plain prompt of more than AUTO_OVER_WORDS (30) words is rewritten without a prefix (wantsAutoRewrite);
// a word is a white-space token holding a letter or digit, and each Chinese/Japanese character counts as one word.

const PREFIX_MODE_MAP = Object.freeze({
  rp: null,
  reprompt: null,
  "re-prompt": null,
  "rp-spec": "deep_spec",
  "rp-deep": "deep_spec",
  "rp-bug": "bug_fix",
  "rp-refactor": "refactor",
  "rp-concise": "concise",
  "rp-short": "concise",
});

const REWRITE_PREFIX_RE =
  /^\s*(?:(rp-spec|rp-deep|rp-bug|rp-refactor|rp-concise|rp-short|re-prompt|reprompt|rp)\s*:|:(re-prompt|reprompt|rp)(?=\s))\s*([\s\S]+)$/i;
const RAW_PREFIX_RE = /^\s*(?:(rp-raw|raw|\/wk\s+raw)\s*:|:(raw)(?=\s))\s*([\s\S]+)$/i;
const TAKE_TASK_RE = /^\s*\/wk(?:-|\s+)take-task(?:\s+([A-Za-z0-9_-]{4,80}))?\s*$/i;

const SYSTEM_OVERRIDE_SENTINEL = "SYSTEM OVERRIDE: You are Re-Prompt";
const LOOP_MARKERS = Object.freeze(["[Re-Prompt ·", "[Re-Prompt Inline", "[WK-SPEC-V2:"]);
const AUTO_FLOOR_CHARS = 8;
const SHORT_REPLY_CHARS = 40;
const AUTO_OVER_WORDS = 30;
// P2-307 (owner, 8 Dec 2026): above AUTO_MAX_WORDS a plain prompt is not rewritten either (most likely pasted; 0 = no
// upper bound); pasted text, whole or part, switches the rewrite off. Twin of prompt_prefix.py.
const AUTO_MAX_WORDS = 80;
// A machine tag name has a hyphen or an underscore inside: the harness's (<system-reminder>, <task-notification>,
// <browser_instruction>) and the editor's (<ide_opened_file>). P2-326 (owner, 12 Dec 2026): the Antigravity IDE puts a
// <browser_instruction> block before every typed line and the guard counted it as pasted text. Never <pasted_content>.
const MACHINE_NAME = "((?!pasted_content\\b)[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+)";
const MACHINE_TAG_RE = new RegExp("^\\s*<" + MACHINE_NAME + "\\b", "i");
const MACHINE_OPEN_BLOCK_RE = new RegExp("^\\s*<" + MACHINE_NAME + "\\b[^>]*>[\\s\\S]*?</\\1\\s*>", "i");
const MACHINE_BLOCK_RE = new RegExp("<" + MACHINE_NAME + "\\b[^>]*>[\\s\\S]*?</\\1\\s*>", "gi");
const MACHINE_LONE_TAG_RE = new RegExp("</?" + MACHINE_NAME + "\\b[^>]*>", "gi");
const PASTE_TAG_RE = /<pasted_content\b|\[Pasted text #\d+/i;
const PASTE_CODE_RE = /^\s*(?:\$ |#!|import |from \S+ import |def |class |function |const |let |var |return |if \(|for \(|while \(|#include|using |package |namespace )|[;{}]\s*$|=>|==|!=|&&|\|\||\(\)\s*[{:;]|^\s*"[A-Za-z_][\w.-]*":/gm;
const PASTE_LOG_RE = /\b\w+(?:Error|Exception)\b|\bError:|Traceback \(most recent|^\s*at \S+ \(|\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\b\d{2}:\d{2}:\d{2}\b|\b(?:ERROR|WARN|WARNING|FATAL)\b[:\]]|\bexit code \d+/m;
const PASTE_LINK_RE = /https?:\/\/\S+|(?<![\w/])(?:\/[\w.~-]+){3,}|~\/(?:[\w.-]+\/)+[\w.-]*|\b[\w.-]+@[\w-]+\.[a-z]{2,}\b/gi;
const PASTE_QUOTE_RE = /^\s*>\s|^(?:From|To|Subject|Sent|Date|Cc):\s/gim;
const PASTE_TABLE_RE = /^\s*\|.*\|\s*$|\t\S.*\t/gm;
const PASTE_INDENT_RE = /^(?: {4}|\t)\S/gm;
const PASTE_MIN_LINES = 5;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
// P2-273 review: one explicit white-space class, the same in reprompt/scripts/prompt_prefix.py (JS \s and Python's split differ).
const WS_CLASS = "[\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]";
const WS_RE = new RegExp(WS_CLASS + "+");
const OVER_WORDS_RE = new RegExp("^" + WS_CLASS + "*([0-9]{1,9})(?:\\.[0-9]+)?" + WS_CLASS + "*$");
// Settings written before P2-273 held the old defaults (Claude Code "prefix", hookAutoAll true); version 2 moves them once.
const SETTINGS_VERSION = 2;

function normPrefix(word) {
  return String(word || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function parseRaw(text) {
  const m = RAW_PREFIX_RE.exec(String(text || "").trim());
  if (!m) return null;
  const body = String(m[3] || "").trim();
  return body || null;
}

function parseRewrite(text) {
  const m = REWRITE_PREFIX_RE.exec(String(text || ""));
  if (!m) return null;
  const body = String(m[3] || "").trim();
  if (!body) return null;
  const prefix = normPrefix(m[1] || m[2] || "rp");
  const mode = Object.prototype.hasOwnProperty.call(PREFIX_MODE_MAP, prefix) ? PREFIX_MODE_MAP[prefix] : null;
  return { prefix, body, mode };
}

// The harness's or the editor's turn alone: it opens with a machine tag and, with the machine blocks and tags removed,
// none of the owner's words remain (P2-326: an injected block before the owner's line is not a machine turn).
function isMachineTurn(text) {
  const s = String(text || "");
  if (!MACHINE_TAG_RE.test(s)) return false;
  if (!MACHINE_OPEN_BLOCK_RE.test(s)) return true; // the opening tag is never closed: all of it is the harness's
  return !stripMachineBlocks(s);
}

function isLoopText(text) {
  const s = String(text || "");
  if (s.trimStart().startsWith(SYSTEM_OVERRIDE_SENTINEL)) return true;
  if (LOOP_MARKERS.some((marker) => s.includes(marker))) return true;
  return (s.includes("## Goal") || s.includes("## Objective")) && s.includes("## Verification"); // "## Verification Gate" too (P2-356)
}

function matchTakeTask(text) {
  const m = TAKE_TASK_RE.exec(String(text || ""));
  if (!m) return null;
  return { taskId: m[1] || "" };
}

function wordCount(text) {
  let n = 0;
  for (const token of String(text || "").split(WS_RE)) {
    if (!token) continue;
    const cjk = token.match(CJK_CHAR_RE);
    if (cjk) {
      n += cjk.length;
      for (const part of token.replace(CJK_CHAR_RE, " ").split(WS_RE)) if (part && WORD_CHAR_RE.test(part)) n += 1;
    } else if (WORD_CHAR_RE.test(token)) {
      n += 1;
    }
  }
  return n;
}

function autoOverWords(value, fallback = AUTO_OVER_WORDS) {
  if (typeof value === "boolean" || value === null || value === undefined) return fallback;
  const m = OVER_WORDS_RE.exec(String(value));
  return m ? Number(m[1]) : fallback;
}

// A copy of a settings object moved to SETTINGS_VERSION (twin of prompt_prefix.py migrate_settings).
function migrateSettings(raw) {
  const out = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  const ver = out.settingsVersion;
  if (!Number.isInteger(ver) || ver < SETTINGS_VERSION) {
    if (String(out.claudeCodeRewrite || "").trim().toLowerCase() === "prefix") out.claudeCodeRewrite = "words";
    if (out.hookAutoAll === true) out.hookAutoAll = false;
    out.settingsVersion = SETTINGS_VERSION;
  }
  return out;
}

// P2-307: the owner's own words, without the notes the harness or the editor wraps around them.
function stripMachineBlocks(text) {
  return String(text || "").replace(MACHINE_BLOCK_RE, " ").replace(MACHINE_LONE_TAG_RE, " ").trim();
}

function countMatches(re, s) {
  const m = s.match(re);
  return m ? m.length : 0;
}

// Why a text looks pasted, whole or in part; [] when it reads as typed words.
function pasteSignals(text) {
  const s = String(text || "");
  const out = [];
  if (PASTE_TAG_RE.test(s)) out.push("paste marker");
  if (s.includes("```") || countMatches(PASTE_CODE_RE, s) >= 2) out.push("code");
  if (PASTE_LOG_RE.test(s)) out.push("log or error text");
  if (countMatches(PASTE_LINK_RE, s) >= 2) out.push("links or paths");
  if (countMatches(PASTE_QUOTE_RE, s) >= 2) out.push("quoted text");
  if (countMatches(PASTE_TABLE_RE, s) >= 2) out.push("table");
  if (countMatches(PASTE_INDENT_RE, s) >= 2) out.push("indented lines");
  const lines = s.split(/\r?\n/).filter((ln) => ln.trim());
  if (lines.length >= PASTE_MIN_LINES) out.push(`${lines.length} lines`);
  return out;
}

function looksPasted(text) {
  return pasteSignals(text).length > 0;
}

function autoMaxWords(value, fallback = AUTO_MAX_WORDS) {
  return autoOverWords(value, fallback);
}

// "" when the length rule rewrites; a reason when the prompt is above the threshold but still not rewritten; null when
// the rule does not apply (off, short, slash command, prefix, machine or loop turn).
function rewriteSkipReason(text, overWords = AUTO_OVER_WORDS, maxWords = AUTO_MAX_WORDS) {
  const limit = autoOverWords(overWords);
  if (limit <= 0) return null;
  if (classify(String(text || "")).kind !== "none") return null; // a machine turn, loop text or a prefix: the hyphen rule still decides
  const s = stripMachineBlocks(text);
  if (!s || s.startsWith("/")) return null;
  if (classify(s).kind !== "none") return null;
  const n = wordCount(s);
  if (n <= limit) return null;
  const signals = pasteSignals(s);
  if (signals.length) return "pasted text (" + signals.slice(0, 2).join(", ") + ")";
  const top = autoMaxWords(maxWords);
  if (top && n > top) return `${n} words, over the ${top}-word window`;
  return "";
}

function wantsAutoRewrite(text, overWords = AUTO_OVER_WORDS, maxWords = AUTO_MAX_WORDS) {
  return rewriteSkipReason(text, overWords, maxWords) === "";
}

function classify(text) {
  const s = String(text || "");
  const out = { kind: "none", prefix: null, body: s.trim(), mode: null, task_id: null };
  if (!s.trim()) return { ...out, kind: "empty", body: "" };
  const take = matchTakeTask(s);
  if (take) return { ...out, kind: "take_task", task_id: take.taskId || null };
  if (isMachineTurn(s)) return { ...out, kind: "machine" };
  if (isLoopText(s)) return { ...out, kind: "loop" };
  const m = RAW_PREFIX_RE.exec(s.trim());
  if (m && String(m[3] || "").trim()) {
    return { ...out, kind: "raw", prefix: normPrefix(m[1] || m[2]), body: m[3].trim() };
  }
  const rw = parseRewrite(s);
  if (rw) return { ...out, kind: "rewrite", prefix: rw.prefix, body: rw.body, mode: rw.mode };
  return out;
}

module.exports = {
  AUTO_FLOOR_CHARS,
  AUTO_MAX_WORDS,
  AUTO_OVER_WORDS,
  LOOP_MARKERS,
  SETTINGS_VERSION,
  WS_CLASS,
  MACHINE_TAG_RE,
  PREFIX_MODE_MAP,
  RAW_PREFIX_RE,
  REWRITE_PREFIX_RE,
  SHORT_REPLY_CHARS,
  SYSTEM_OVERRIDE_SENTINEL,
  TAKE_TASK_RE,
  autoMaxWords,
  autoOverWords,
  classify,
  isLoopText,
  isMachineTurn,
  matchTakeTask,
  migrateSettings,
  parseRaw,
  parseRewrite,
  looksPasted,
  pasteSignals,
  rewriteSkipReason,
  stripMachineBlocks,
  wantsAutoRewrite,
  wordCount,
};
