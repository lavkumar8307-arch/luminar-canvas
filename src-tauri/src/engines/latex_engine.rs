// src-tauri/src/engines/latex_engine.rs
// Ring 3: Dual-mode LaTeX engine (inline math + full documents).
//
// Pipeline:
//   1. Syntax validation (balanced `{}` / `$`, with line:column diagnostics).
//   2. Hardened external TeX (`tectonic --untrusted` or `pdflatex -no-shell-escape`
//      + `pdf2svg` / `dvisvgm`) inside a `tempfile::TempDir` with a hard timeout.
//   3. Deterministic, offline built-in Rust typesetter when no TeX toolchain exists.

use std::fmt::Write as _;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tempfile::TempDir;

const INLINE_TIMEOUT: Duration = Duration::from_secs(5);
const DOCUMENT_TIMEOUT: Duration = Duration::from_secs(20);

const MATH_FONT: &str = "'Latin Modern Math','STIX Two Math','Cambria Math','Times New Roman',serif";
const TEXT_FONT: &str = "'Latin Modern Roman','Computer Modern','Times New Roman',serif";

const DEFAULT_FG: &str = "#0f172a";
const DEFAULT_SIZE_PT: f64 = 20.0;

const PAGE_W: f64 = 595.28;
const PAGE_H: f64 = 841.89;
const MARGIN: f64 = 72.0;
const BODY_PT: f64 = 11.0;

// ============================================================================
// PUBLIC API
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatexRenderOptions {
    pub foreground_color: Option<String>,
    pub background_color: Option<String>,
    pub font_size_pt: Option<f64>,
}

/// Alias matching the name used by `ipc::commands`.
pub type InlineLatexOptions = LatexRenderOptions;

#[derive(Debug, Clone, Copy, Default)]
pub struct LatexEngine;

impl LatexEngine {
    pub fn new() -> Self {
        Self
    }

    /// Compiles inline/display math to a standalone `<svg>` string.
    pub fn compile_inline(&self, latex: &str, options: &LatexRenderOptions) -> Result<String, String> {
        if latex.trim().is_empty() {
            return Err("LaTeX error: input is empty".to_string());
        }
        validate_syntax(latex, true)?;
        if let Some(cmd) = find_forbidden(latex) {
            return Err(format!("LaTeX security error: command `\\{cmd}` is not allowed"));
        }

        let size = options
            .font_size_pt
            .filter(|s| s.is_finite())
            .unwrap_or(DEFAULT_SIZE_PT)
            .clamp(6.0, 400.0);
        let fg = options
            .foreground_color
            .as_deref()
            .and_then(sanitize_color)
            .unwrap_or_else(|| DEFAULT_FG.to_string());
        let bg = options.background_color.as_deref().and_then(sanitize_color);

        match compile_external(&build_inline_tex(latex), INLINE_TIMEOUT, false, 3) {
            External::Pages(pages) => match pages.into_iter().next() {
                Some(svg) => Ok(style_external_svg(&svg, &fg, bg.as_deref(), size / 10.0)),
                None => Ok(render_builtin_math_svg(latex, options)),
            },
            External::TexError(e) => Err(e),
            External::Unavailable => Ok(render_builtin_math_svg(latex, options)),
        }
    }

    /// Compiles a multi-line / full `\documentclass` source into one `<svg>` per page.
    pub fn compile_document(&self, tex_source: &str) -> Result<Vec<String>, String> {
        if tex_source.trim().is_empty() {
            return Err("LaTeX error: document is empty".to_string());
        }
        validate_document(tex_source)?;
        if let Some(cmd) = find_forbidden(tex_source) {
            return Err(format!("LaTeX security error: command `\\{cmd}` is not allowed"));
        }

        let (source, offset) = if tex_source.contains("\\documentclass") {
            (tex_source.to_string(), 0)
        } else {
            (
                format!(
                    "\\documentclass[11pt]{{article}}\n\\usepackage{{amsmath,amssymb}}\n\\begin{{document}}\n{tex_source}\n\\end{{document}}\n"
                ),
                3,
            )
        };

        match compile_external(&source, DOCUMENT_TIMEOUT, true, offset) {
            External::Pages(pages) if !pages.is_empty() => Ok(pages),
            External::TexError(e) => Err(e),
            _ => Ok(render_builtin_document_svgs(tex_source)),
        }
    }

    /// Async wrapper used by `ipc::commands::latex_compile_inline`.
    pub async fn compile_inline_svg(
        &self,
        latex: &str,
        options: &InlineLatexOptions,
    ) -> Result<String, String> {
        let engine = *self;
        let latex = latex.to_string();
        let options = options.clone();
        tokio::task::spawn_blocking(move || engine.compile_inline(&latex, &options))
            .await
            .map_err(|e| format!("LaTeX worker failed: {e}"))?
    }

    /// Async wrapper used by `ipc::commands::latex_compile_document`.
    pub async fn compile_full_document(&self, tex_source: &str) -> Result<Vec<String>, String> {
        let engine = *self;
        let src = tex_source.to_string();
        tokio::task::spawn_blocking(move || engine.compile_document(&src))
            .await
            .map_err(|e| format!("LaTeX worker failed: {e}"))?
    }
}

// ============================================================================
// GENERIC HELPERS
// ============================================================================

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out
}

/// Accepts only characters that can appear in CSS colors, preventing SVG attribute injection.
fn sanitize_color(c: &str) -> Option<String> {
    let t = c.trim();
    if t.is_empty() || t.len() > 64 {
        return None;
    }
    if t.eq_ignore_ascii_case("transparent") || t.eq_ignore_ascii_case("none") {
        return None;
    }
    if t.chars()
        .all(|ch| ch.is_ascii_alphanumeric() || "#(),.% -".contains(ch))
    {
        Some(t.to_string())
    } else {
        None
    }
}

fn strip_comment(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut prev_bs = false;
    for c in line.chars() {
        if c == '%' && !prev_bs {
            break;
        }
        out.push(c);
        prev_bs = c == '\\' && !prev_bs;
    }
    out
}

// ============================================================================
// VALIDATION & SECURITY
// ============================================================================

/// Checks balanced `{}` (and optionally `$` / `$$`) with 1-based line/column diagnostics.
fn validate_syntax(src: &str, check_dollars: bool) -> Result<(), String> {
    let mut line = 1usize;
    let mut col = 0usize;
    let mut braces: Vec<(usize, usize)> = Vec::new();
    let mut dollar_open: Option<(usize, usize, bool)> = None;
    let mut chars = src.chars().peekable();

    while let Some(c) = chars.next() {
        if c == '\n' {
            line += 1;
            col = 0;
            continue;
        }
        col += 1;
        match c {
            '\\' => {
                if let Some(&n) = chars.peek() {
                    if n != '\n' {
                        chars.next();
                        col += 1;
                    }
                }
            }
            '%' => {
                while let Some(&n) = chars.peek() {
                    if n == '\n' {
                        break;
                    }
                    chars.next();
                }
            }
            '{' => braces.push((line, col)),
            '}' => {
                if braces.pop().is_none() {
                    return Err(format!(
                        "LaTeX syntax error at line {line}, column {col}: unmatched closing brace `}}`"
                    ));
                }
            }
            '$' if check_dollars => {
                let display = chars.peek() == Some(&'$');
                if display {
                    chars.next();
                    col += 1;
                }
                match dollar_open {
                    None => dollar_open = Some((line, col, display)),
                    Some((_, _, d)) if d == display => dollar_open = None,
                    Some((_, _, false)) if display => dollar_open = Some((line, col, false)),
                    Some(_) => {}
                }
            }
            _ => {}
        }
    }

    if let Some((l, c)) = braces.first() {
        return Err(format!(
            "LaTeX syntax error at line {l}, column {c}: unclosed brace `{{`"
        ));
    }
    if let Some((l, c, display)) = dollar_open {
        let d = if display { "$$" } else { "$" };
        return Err(format!(
            "LaTeX syntax error at line {l}, column {c}: math delimiter `{d}` is never closed"
        ));
    }
    Ok(())
}

fn validate_document(src: &str) -> Result<(), String> {
    validate_syntax(src, false)?;
    let mut stack: Vec<(String, usize)> = Vec::new();
    for (idx, raw) in src.lines().enumerate() {
        let line = strip_comment(raw);
        let ln = idx + 1;
        let mut search = 0usize;
        while search < line.len() {
            let b = line[search..].find("\\begin{").map(|p| (p + search, true));
            let e = line[search..].find("\\end{").map(|p| (p + search, false));
            let next = match (b, e) {
                (Some(x), Some(y)) => {
                    if x.0 < y.0 {
                        x
                    } else {
                        y
                    }
                }
                (Some(x), None) => x,
                (None, Some(y)) => y,
                (None, None) => break,
            };
            let name_start = next.0 + if next.1 { 7 } else { 5 };
            let Some(close) = line[name_start..].find('}') else {
                break;
            };
            let name = line[name_start..name_start + close].to_string();
            if next.1 {
                stack.push((name, ln));
            } else {
                match stack.pop() {
                    Some((open, _)) if open == name => {}
                    Some((open, l)) => {
                        return Err(format!(
                            "LaTeX error (line {ln}): \\end{{{name}}} does not match \\begin{{{open}}} from line {l}"
                        ));
                    }
                    None => {
                        return Err(format!(
                            "LaTeX error (line {ln}): \\end{{{name}}} has no matching \\begin"
                        ));
                    }
                }
            }
            search = name_start + close + 1;
        }
    }
    if let Some((name, l)) = stack.first() {
        return Err(format!(
            "LaTeX error (line {l}): environment `{name}` is never closed"
        ));
    }
    Ok(())
}

/// Rejects primitives that read/write files or execute code before TeX ever sees the source.
fn find_forbidden(src: &str) -> Option<String> {
    const BLOCKED: &[&str] = &[
        "write", "openout", "openin", "input", "include", "read", "immediate", "catcode",
        "directlua", "luaexec", "newwrite", "newread", "special",
    ];
    let chars: Vec<char> = src.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\\' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_ascii_alphabetic() {
                j += 1;
            }
            let name: String = chars[i + 1..j].iter().collect();
            if BLOCKED.contains(&name.as_str()) {
                return Some(name);
            }
            i = if j > i + 1 { j } else { i + 2 };
        } else {
            i += 1;
        }
    }
    None
}

// ============================================================================
// EXTERNAL TEX PIPELINE
// ============================================================================

enum External {
    Unavailable,
    TexError(String),
    Pages(Vec<String>),
}

enum TexBackend {
    Tectonic(PathBuf),
    PdfLatex(PathBuf),
}

enum Converter {
    Pdf2Svg(PathBuf),
    Dvisvgm(PathBuf),
}

struct Toolchain {
    tex: TexBackend,
    conv: Converter,
}

enum RunResult {
    Done { ok: bool, output: String },
    TimedOut,
    SpawnFailed,
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT".to_string())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(&path) {
        for ext in &exts {
            let cand = dir.join(format!("{name}{ext}"));
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn detect_toolchain() -> Option<Toolchain> {
    let tex = find_in_path("tectonic")
        .map(TexBackend::Tectonic)
        .or_else(|| find_in_path("pdflatex").map(TexBackend::PdfLatex))?;
    let conv = find_in_path("pdf2svg")
        .map(Converter::Pdf2Svg)
        .or_else(|| find_in_path("dvisvgm").map(Converter::Dvisvgm))?;
    Some(Toolchain { tex, conv })
}

fn run_with_timeout(cmd: &mut Command, timeout: Duration) -> RunResult {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return RunResult::SpawnFailed,
    };

    let out = child.stdout.take();
    let err = child.stderr.take();
    let t_out = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut o) = out {
            let _ = o.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });
    let t_err = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut e) = err {
            let _ = e.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let o = t_out.join().unwrap_or_default();
    let e = t_err.join().unwrap_or_default();
    match status {
        Some(st) => RunResult::Done {
            ok: st.success(),
            output: format!("{o}\n{e}"),
        },
        None => RunResult::TimedOut,
    }
}

/// Parses `! LaTeX Error:` / `! ...` blocks (with their `l.<n>` line) and `error:` lines.
fn parse_tex_diagnostics(log: &str, line_offset: usize) -> Vec<String> {
    let lines: Vec<&str> = log.lines().collect();
    let mut diags: Vec<String> = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        let t = l.trim_end();
        if let Some(rest) = t.strip_prefix("! ") {
            let rest = rest.trim();
            let msg = rest.strip_prefix("LaTeX Error:").unwrap_or(rest).trim();
            let mut line_no: Option<usize> = None;
            for next in lines.iter().skip(i + 1).take(8) {
                if let Some(r) = next.strip_prefix("l.") {
                    let digits: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if let Ok(n) = digits.parse::<usize>() {
                        line_no = Some(n.saturating_sub(line_offset).max(1));
                    }
                    break;
                }
            }
            diags.push(match line_no {
                Some(n) => format!("LaTeX error (line {n}): {msg}"),
                None => format!("LaTeX error: {msg}"),
            });
        } else if let Some(rest) = t.strip_prefix("error: ") {
            diags.push(format!("TeX error: {}", rest.trim()));
        }
    }
    diags.dedup();
    diags
}

/// Missing packages / offline bundle problems are environment issues, not user errors.
fn is_environment_failure(diags: &[String]) -> bool {
    const MARKERS: &[&str] = &[
        "not found", "download", "network", "bundle", "dns", "connection", "resolve", "timed out",
    ];
    diags.iter().any(|d| {
        let low = d.to_ascii_lowercase();
        MARKERS.iter().any(|m| low.contains(m))
    })
}

fn extract_svg_root(s: &str) -> Option<String> {
    s.find("<svg").map(|i| s[i..].trim().to_string())
}

fn compile_external(source: &str, timeout: Duration, all_pages: bool, line_offset: usize) -> External {
    let Some(tc) = detect_toolchain() else {
        return External::Unavailable;
    };
    let Ok(dir) = TempDir::new() else {
        return External::Unavailable;
    };
    let root = dir.path();
    if std::fs::write(root.join("main.tex"), source).is_err() {
        return External::Unavailable;
    }

    // ---- TeX -> PDF (shell escape disabled) ----
    let mut tex_cmd = match &tc.tex {
        TexBackend::Tectonic(p) => {
            let mut c = Command::new(p);
            c.arg("--untrusted").arg("--outdir").arg(root).arg("main.tex");
            c
        }
        TexBackend::PdfLatex(p) => {
            let mut c = Command::new(p);
            c.arg("-no-shell-escape")
                .arg("-interaction=nonstopmode")
                .arg("-halt-on-error")
                .arg("-output-directory")
                .arg(root)
                .arg("main.tex")
                .env("openin_any", "p")
                .env("openout_any", "p");
            c
        }
    };
    tex_cmd.current_dir(root);

    match run_with_timeout(&mut tex_cmd, timeout) {
        RunResult::SpawnFailed | RunResult::TimedOut => return External::Unavailable,
        RunResult::Done { ok, output } => {
            if !ok {
                let log = std::fs::read_to_string(root.join("main.log")).unwrap_or_default();
                let combined = format!("{output}\n{log}");
                let diags = parse_tex_diagnostics(&combined, line_offset);
                if diags.is_empty() || is_environment_failure(&diags) {
                    return External::Unavailable;
                }
                return External::TexError(diags.join("\n"));
            }
        }
    }
    if !root.join("main.pdf").is_file() {
        return External::Unavailable;
    }

    // ---- PDF -> SVG ----
    let mut conv_cmd = match &tc.conv {
        Converter::Pdf2Svg(p) => {
            let mut c = Command::new(p);
            if all_pages {
                c.arg("main.pdf").arg("page-%d.svg").arg("all");
            } else {
                c.arg("main.pdf").arg("page-1.svg").arg("1");
            }
            c
        }
        Converter::Dvisvgm(p) => {
            let mut c = Command::new(p);
            c.arg("--pdf").arg("--no-fonts");
            if all_pages {
                c.arg("--page=1-");
            } else {
                c.arg("--page=1");
            }
            c.arg("--output=page-%p.svg").arg("main.pdf");
            c
        }
    };
    conv_cmd.current_dir(root);
    match run_with_timeout(&mut conv_cmd, timeout) {
        RunResult::Done { ok: true, .. } => {}
        _ => return External::Unavailable,
    }

    let mut found: Vec<(u32, PathBuf)> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(root) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("page-") && name.ends_with(".svg") {
                let digits: String = name
                    .chars()
                    .filter(|c| c.is_ascii_digit())
                    .collect();
                if let Ok(n) = digits.parse::<u32>() {
                    found.push((n, entry.path()));
                }
            }
        }
    }
    found.sort_by_key(|(n, _)| *n);

    let mut pages = Vec::new();
    for (_, path) in found {
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Some(svg) = extract_svg_root(&text) {
                pages.push(svg);
            }
        }
    }
    if pages.is_empty() {
        External::Unavailable
    } else {
        External::Pages(pages)
    }
}

fn build_inline_tex(latex: &str) -> String {
    let t = latex.trim();
    let body = if t.starts_with('$')
        || t.starts_with("\\(")
        || t.starts_with("\\[")
        || t.contains("\\begin{")
    {
        t.to_string()
    } else {
        format!("${{\\displaystyle {t}}}$")
    };
    format!(
        "\\documentclass[preview,border=2pt]{{standalone}}\n\\usepackage{{amsmath,amssymb}}\n\\begin{{document}}\n{body}\n\\end{{document}}\n"
    )
}

fn scale_dimension(tag: &str, attr: &str, factor: f64) -> String {
    let needle = format!(" {attr}=\"");
    if let Some(p) = tag.find(&needle) {
        let vs = p + needle.len();
        if let Some(rel) = tag[vs..].find('"') {
            let val = &tag[vs..vs + rel];
            let num: String = val
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect();
            let unit = &val[num.len()..];
            if let Ok(n) = num.parse::<f64>() {
                return format!("{}{:.3}{}{}", &tag[..vs], n * factor, unit, &tag[vs + rel..]);
            }
        }
    }
    tag.to_string()
}

/// Recolors, scales and optionally adds a background to an externally produced SVG.
fn style_external_svg(svg: &str, fg: &str, bg: Option<&str>, scale: f64) -> String {
    let quoted = format!("=\"{fg}\"");
    let s = svg
        .replace("rgb(0%, 0%, 0%)", fg)
        .replace("rgb(0%,0%,0%)", fg)
        .replace("#000000", fg)
        .replace("=\"#000\"", &quoted)
        .replace("=\"black\"", &quoted);
    let Some(start) = s.find("<svg") else {
        return s;
    };
    let Some(rel) = s[start..].find('>') else {
        return s;
    };
    let open_end = start + rel + 1;
    let mut tag = scale_dimension(&s[start..open_end], "width", scale);
    tag = scale_dimension(&tag, "height", scale);
    let bg_rect = match bg {
        Some(c) => format!("<rect width=\"100%\" height=\"100%\" fill=\"{c}\"/>"),
        None => String::new(),
    };
    let close = s.rfind("</svg>").unwrap_or(s.len()).max(open_end);
    let inner = &s[open_end..close];
    format!("{tag}{bg_rect}<g color=\"{fg}\" fill=\"{fg}\">{inner}</g></svg>")
}

// ============================================================================
// BUILT-IN MATH TYPESETTER: TOKENS -> AST
// ============================================================================

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Cmd(String),
    Ch(char),
    Open,
    Close,
    Sup,
    Sub,
    Space,
}

fn tokenize(src: &str) -> Vec<Tok> {
    let chars: Vec<char> = src.chars().collect();
    let mut out: Vec<Tok> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '\\' => {
                i += 1;
                if i >= chars.len() {
                    break;
                }
                if chars[i].is_ascii_alphabetic() {
                    let s = i;
                    while i < chars.len() && chars[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    out.push(Tok::Cmd(chars[s..i].iter().collect()));
                } else {
                    out.push(Tok::Cmd(chars[i].to_string()));
                    i += 1;
                }
            }
            '{' => {
                out.push(Tok::Open);
                i += 1;
            }
            '}' => {
                out.push(Tok::Close);
                i += 1;
            }
            '^' => {
                out.push(Tok::Sup);
                i += 1;
            }
            '_' => {
                out.push(Tok::Sub);
                i += 1;
            }
            '$' | '&' => i += 1,
            '%' => {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
            }
            '~' => {
                out.push(Tok::Space);
                i += 1;
            }
            c if c.is_whitespace() => {
                if out.last() != Some(&Tok::Space) {
                    out.push(Tok::Space);
                }
                i += 1;
            }
            _ => {
                out.push(Tok::Ch(c));
                i += 1;
            }
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Face {
    Italic,
    Roman,
    Bold,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Class {
    Ord,
    Bin,
    Rel,
    Open,
    Close,
    Punct,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum AccentKind {
    Hat,
    Vec,
    Tilde,
    Bar,
    Dot,
}

#[derive(Debug, Clone)]
enum Nuc {
    Sym { ch: String, face: Face, class: Class },
    Run { text: String, face: Face, pad: f64 },
    Group(Vec<Atom>),
    Frac(Vec<Atom>, Vec<Atom>, bool),
    Sqrt(Vec<Atom>, Option<Vec<Atom>>),
    BigOp { ch: char, limits: bool },
    Space(f64),
    Accent { kind: AccentKind, body: Vec<Atom> },
}

#[derive(Debug, Clone)]
struct Atom {
    nuc: Nuc,
    sup: Option<Vec<Atom>>,
    sub: Option<Vec<Atom>>,
}

impl Atom {
    fn new(nuc: Nuc) -> Self {
        Atom { nuc, sup: None, sub: None }
    }
    fn sym(s: &str) -> Self {
        Atom::new(sym_nuc(s))
    }
    fn class(&self) -> Class {
        match &self.nuc {
            Nuc::Sym { class, .. } => *class,
            _ => Class::Ord,
        }
    }
}

fn classify(s: &str) -> Class {
    match s.chars().next() {
        Some(
            '+' | '−' | '×' | '÷' | '±' | '∓' | '⋅' | '∪' | '∩' | '∧' | '∨' | '⊕' | '⊗' | '∘' | '∙'
            | '⋆' | '∗' | '∖',
        ) => Class::Bin,
        Some(
            '=' | '<' | '>' | '≤' | '≥' | '≠' | '≈' | '≡' | '∼' | '∝' | '→' | '←' | '⇒' | '⇐' | '↔'
            | '⇔' | '↦' | '∈' | '∉' | '⊂' | '⊆' | '⊃' | '⊇' | '≪' | '≫' | '∥' | '⊥',
        ) => Class::Rel,
        Some('(' | '[' | '{' | '⟨' | '⌊' | '⌈') => Class::Open,
        Some(')' | ']' | '}' | '⟩' | '⌋' | '⌉') => Class::Close,
        Some(',' | ';') => Class::Punct,
        _ => Class::Ord,
    }
}

fn face_for(c: char) -> Face {
    if c.is_ascii_alphabetic()
        || ('\u{3b1}'..='\u{3c9}').contains(&c)
        || matches!(c, 'ϑ' | 'ϕ' | 'ϖ' | 'ϱ' | 'ϵ' | 'ℓ' | 'ℏ')
    {
        Face::Italic
    } else {
        Face::Roman
    }
}

fn sym_nuc(s: &str) -> Nuc {
    let c = s.chars().next().unwrap_or(' ');
    Nuc::Sym {
        ch: s.to_string(),
        face: face_for(c),
        class: classify(s),
    }
}

fn sym_for_char(c: char) -> Nuc {
    match c {
        '-' => sym_nuc("−"),
        '*' => sym_nuc("∗"),
        '\'' => sym_nuc("′"),
        _ => sym_nuc(&c.to_string()),
    }
}

fn blackboard(c: char) -> char {
    match c {
        'C' => 'ℂ',
        'H' => 'ℍ',
        'N' => 'ℕ',
        'P' => 'ℙ',
        'Q' => 'ℚ',
        'R' => 'ℝ',
        'Z' => 'ℤ',
        'A'..='Z' => char::from_u32(0x1D538 + (c as u32 - 'A' as u32)).unwrap_or(c),
        'a'..='z' => char::from_u32(0x1D552 + (c as u32 - 'a' as u32)).unwrap_or(c),
        '0'..='9' => char::from_u32(0x1D7D8 + (c as u32 - '0' as u32)).unwrap_or(c),
        _ => c,
    }
}

fn lookup_symbol(name: &str) -> Option<&'static str> {
    Some(match name {
        // Greek lowercase
        "alpha" => "α", "beta" => "β", "gamma" => "γ", "delta" => "δ", "epsilon" => "ϵ",
        "varepsilon" => "ε", "zeta" => "ζ", "eta" => "η", "theta" => "θ", "vartheta" => "ϑ",
        "iota" => "ι", "kappa" => "κ", "lambda" => "λ", "mu" => "μ", "nu" => "ν", "xi" => "ξ",
        "omicron" => "ο", "pi" => "π", "varpi" => "ϖ", "rho" => "ρ", "varrho" => "ϱ",
        "sigma" => "σ", "varsigma" => "ς", "tau" => "τ", "upsilon" => "υ", "phi" => "ϕ",
        "varphi" => "φ", "chi" => "χ", "psi" => "ψ", "omega" => "ω",
        // Greek uppercase
        "Gamma" => "Γ", "Delta" => "Δ", "Theta" => "Θ", "Lambda" => "Λ", "Xi" => "Ξ",
        "Pi" => "Π", "Sigma" => "Σ", "Upsilon" => "Υ", "Phi" => "Φ", "Psi" => "Ψ",
        "Omega" => "Ω",
        // Symbols
        "infty" => "∞", "nabla" => "∇", "partial" => "∂", "cdot" => "⋅", "times" => "×",
        "div" => "÷", "pm" => "±", "mp" => "∓", "leq" => "≤", "le" => "≤", "geq" => "≥",
        "ge" => "≥", "neq" => "≠", "ne" => "≠", "approx" => "≈", "equiv" => "≡", "sim" => "∼",
        "propto" => "∝", "to" => "→", "rightarrow" => "→", "leftarrow" => "←",
        "Rightarrow" => "⇒", "Leftarrow" => "⇐", "leftrightarrow" => "↔",
        "Leftrightarrow" => "⇔", "mapsto" => "↦", "in" => "∈", "notin" => "∉",
        "subset" => "⊂", "subseteq" => "⊆", "supset" => "⊃", "supseteq" => "⊇",
        "cup" => "∪", "cap" => "∩", "forall" => "∀", "exists" => "∃", "emptyset" => "∅",
        "ldots" => "…", "dots" => "…", "cdots" => "⋯", "vdots" => "⋮", "ddots" => "⋱",
        "prime" => "′", "angle" => "∠", "perp" => "⊥", "parallel" => "∥", "ll" => "≪",
        "gg" => "≫", "circ" => "∘", "bullet" => "∙", "star" => "⋆", "ast" => "∗",
        "oplus" => "⊕", "otimes" => "⊗", "hbar" => "ℏ", "ell" => "ℓ", "Re" => "ℜ",
        "Im" => "ℑ", "aleph" => "ℵ", "neg" => "¬", "land" => "∧", "lor" => "∨",
        "setminus" => "∖", "langle" => "⟨", "rangle" => "⟩", "lbrace" => "{", "rbrace" => "}",
        "lvert" | "rvert" => "|", "Vert" | "|" => "‖", "lfloor" => "⌊", "rfloor" => "⌋",
        "lceil" => "⌈", "rceil" => "⌉", "{" => "{", "}" => "}", "%" => "%", "$" => "$",
        "&" => "&", "#" => "#", "_" => "_",
        _ => return None,
    })
}

const FUNCTION_NAMES: &[&str] = &[
    "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh",
    "tanh", "log", "ln", "lg", "exp", "lim", "max", "min", "sup", "inf", "det", "dim", "ker",
    "gcd", "deg", "arg", "Pr", "limsup", "liminf",
];

fn tok_text(t: &Tok) -> String {
    match t {
        Tok::Ch(c) => c.to_string(),
        Tok::Space => " ".to_string(),
        Tok::Cmd(n) => lookup_symbol(n).map(|s| s.to_string()).unwrap_or_default(),
        Tok::Sup => "^".to_string(),
        Tok::Sub => "_".to_string(),
        _ => String::new(),
    }
}

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
    depth: usize,
}

impl Parser {
    fn new(toks: Vec<Tok>) -> Self {
        Parser { toks, pos: 0, depth: 0 }
    }

    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(Tok::Space)) {
            self.pos += 1;
        }
    }

    fn parse_seq(&mut self, until_close: bool) -> Vec<Atom> {
        let mut atoms = Vec::new();
        loop {
            self.skip_ws();
            match self.peek().cloned() {
                None => break,
                Some(Tok::Close) => {
                    self.pos += 1;
                    if until_close {
                        break;
                    } else {
                        continue;
                    }
                }
                _ => {}
            }
            if let Some(a) = self.parse_atom() {
                atoms.push(a);
            }
        }
        atoms
    }

    fn parse_atom(&mut self) -> Option<Atom> {
        self.skip_ws();
        let tok = self.peek().cloned()?;
        let nuc = match tok {
            Tok::Sup | Tok::Sub => Nuc::Group(Vec::new()),
            _ => self.parse_nucleus()?,
        };
        let mut sup: Option<Vec<Atom>> = None;
        let mut sub: Option<Vec<Atom>> = None;
        loop {
            let save = self.pos;
            self.skip_ws();
            match self.peek().cloned() {
                Some(Tok::Sup) => {
                    self.pos += 1;
                    let a = self.parse_arg();
                    sup = Some(merge(sup, a));
                }
                Some(Tok::Sub) => {
                    self.pos += 1;
                    let a = self.parse_arg();
                    sub = Some(merge(sub, a));
                }
                Some(Tok::Ch('\'')) => {
                    self.pos += 1;
                    sup = Some(merge(sup, vec![Atom::sym("′")]));
                }
                _ => {
                    self.pos = save;
                    break;
                }
            }
        }
        Some(Atom { nuc, sup, sub })
    }

    fn parse_arg(&mut self) -> Vec<Atom> {
        self.skip_ws();
        match self.peek().cloned() {
            Some(Tok::Open) => {
                if self.depth > 48 {
                    self.pos = self.toks.len();
                    return Vec::new();
                }
                self.pos += 1;
                self.depth += 1;
                let v = self.parse_seq(true);
                self.depth -= 1;
                v
            }
            Some(Tok::Close) | None => Vec::new(),
            Some(_) => match self.parse_nucleus() {
                Some(n) => vec![Atom::new(n)],
                None => Vec::new(),
            },
        }
    }

    fn parse_nucleus(&mut self) -> Option<Nuc> {
        let tok = self.peek().cloned()?;
        self.pos += 1;
        match tok {
            Tok::Open => {
                if self.depth > 48 {
                    self.pos = self.toks.len();
                    return None;
                }
                self.depth += 1;
                let v = self.parse_seq(true);
                self.depth -= 1;
                Some(Nuc::Group(v))
            }
            Tok::Close | Tok::Sup | Tok::Sub | Tok::Space => None,
            Tok::Ch(c) => Some(sym_for_char(c)),
            Tok::Cmd(name) => self.parse_command(&name),
        }
    }

    fn parse_raw_text(&mut self) -> String {
        self.skip_ws();
        let mut out = String::new();
        match self.peek().cloned() {
            Some(Tok::Open) => {
                self.pos += 1;
                let mut depth: i32 = 1;
                while let Some(t) = self.peek().cloned() {
                    self.pos += 1;
                    match t {
                        Tok::Open => depth += 1,
                        Tok::Close => {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        other => out.push_str(&tok_text(&other)),
                    }
                }
            }
            Some(t) => {
                self.pos += 1;
                out.push_str(&tok_text(&t));
            }
            None => {}
        }
        out
    }

    fn parse_command(&mut self, name: &str) -> Option<Nuc> {
        match name {
            "frac" | "dfrac" | "tfrac" => {
                let n = self.parse_arg();
                let d = self.parse_arg();
                Some(Nuc::Frac(n, d, true))
            }
            "binom" => {
                let n = self.parse_arg();
                let d = self.parse_arg();
                Some(Nuc::Group(vec![
                    Atom::sym("("),
                    Atom::new(Nuc::Frac(n, d, false)),
                    Atom::sym(")"),
                ]))
            }
            "sqrt" => {
                self.skip_ws();
                let idx = if matches!(self.peek(), Some(Tok::Ch('['))) {
                    self.pos += 1;
                    let mut inner = Vec::new();
                    while let Some(t) = self.peek().cloned() {
                        self.pos += 1;
                        if t == Tok::Ch(']') {
                            break;
                        }
                        inner.push(t);
                    }
                    Some(Parser::new(inner).parse_seq(false))
                } else {
                    None
                };
                let body = self.parse_arg();
                Some(Nuc::Sqrt(body, idx))
            }
            "sum" => Some(Nuc::BigOp { ch: '∑', limits: true }),
            "prod" => Some(Nuc::BigOp { ch: '∏', limits: true }),
            "bigcup" => Some(Nuc::BigOp { ch: '⋃', limits: true }),
            "bigcap" => Some(Nuc::BigOp { ch: '⋂', limits: true }),
            "int" => Some(Nuc::BigOp { ch: '∫', limits: false }),
            "iint" => Some(Nuc::BigOp { ch: '∬', limits: false }),
            "iiint" => Some(Nuc::BigOp { ch: '∭', limits: false }),
            "oint" => Some(Nuc::BigOp { ch: '∮', limits: false }),
            "left" | "right" => {
                self.skip_ws();
                match self.peek().cloned() {
                    Some(Tok::Ch('.')) => {
                        self.pos += 1;
                        Some(Nuc::Space(0.0))
                    }
                    Some(Tok::Ch(c)) => {
                        self.pos += 1;
                        Some(sym_for_char(c))
                    }
                    Some(Tok::Cmd(n)) => {
                        self.pos += 1;
                        self.parse_command(&n)
                    }
                    _ => None,
                }
            }
            "mathbb" => {
                let t: String = self.parse_raw_text().chars().map(blackboard).collect();
                Some(Nuc::Run { text: t, face: Face::Roman, pad: 0.0 })
            }
            "mathrm" | "text" | "textrm" | "mathsf" | "mathtt" => {
                let t = self.parse_raw_text();
                Some(Nuc::Run { text: t, face: Face::Roman, pad: 0.0 })
            }
            "operatorname" => {
                let t = self.parse_raw_text();
                Some(Nuc::Run { text: t, face: Face::Roman, pad: 0.1 })
            }
            "mathbf" | "boldsymbol" | "bm" | "textbf" => {
                let t = self.parse_raw_text();
                Some(Nuc::Run { text: t, face: Face::Bold, pad: 0.0 })
            }
            "mathit" | "textit" | "mathcal" | "mathscr" | "mathfrak" => {
                let t = self.parse_raw_text();
                Some(Nuc::Run { text: t, face: Face::Italic, pad: 0.0 })
            }
            "hat" | "widehat" => {
                let body = self.parse_arg();
                Some(Nuc::Accent { kind: AccentKind::Hat, body })
            }
            "vec" => {
                let body = self.parse_arg();
                Some(Nuc::Accent { kind: AccentKind::Vec, body })
            }
            "tilde" | "widetilde" => {
                let body = self.parse_arg();
                Some(Nuc::Accent { kind: AccentKind::Tilde, body })
            }
            "bar" | "overline" => {
                let body = self.parse_arg();
                Some(Nuc::Accent { kind: AccentKind::Bar, body })
            }
            "dot" => {
                let body = self.parse_arg();
                Some(Nuc::Accent { kind: AccentKind::Dot, body })
            }
            "begin" | "end" | "label" | "tag" => {
                let _ = self.parse_raw_text();
                None
            }
            "nonumber" | "notag" | "displaystyle" | "textstyle" | "scriptstyle" | "limits"
            | "nolimits" | "big" | "Big" | "bigg" | "Bigg" | "bigl" | "bigr" | "Bigl" | "Bigr"
            | "biggl" | "biggr" | "Biggl" | "Biggr" => None,
            "," => Some(Nuc::Space(0.17)),
            ";" => Some(Nuc::Space(0.28)),
            ":" => Some(Nuc::Space(0.22)),
            "!" => Some(Nuc::Space(-0.17)),
            " " => Some(Nuc::Space(0.28)),
            "quad" => Some(Nuc::Space(1.0)),
            "qquad" => Some(Nuc::Space(2.0)),
            "\\" => Some(Nuc::Space(0.5)),
            n if FUNCTION_NAMES.contains(&n) => Some(Nuc::Run {
                text: n.to_string(),
                face: Face::Roman,
                pad: 0.1,
            }),
            n => match lookup_symbol(n) {
                Some(s) => Some(sym_nuc(s)),
                None => Some(Nuc::Run { text: n.to_string(), face: Face::Roman, pad: 0.0 }),
            },
        }
    }
}

fn merge(existing: Option<Vec<Atom>>, extra: Vec<Atom>) -> Vec<Atom> {
    match existing {
        Some(mut v) => {
            v.extend(extra);
            v
        }
        None => extra,
    }
}

// ============================================================================
// BUILT-IN MATH TYPESETTER: LAYOUT
// ============================================================================

#[derive(Clone, Default)]
struct LBox {
    w: f64,
    asc: f64,
    desc: f64,
    svg: String,
}

fn translate(svg: &str, dx: f64, dy: f64) -> String {
    if svg.is_empty() {
        return String::new();
    }
    format!("<g transform=\"translate({dx:.2} {dy:.2})\">{svg}</g>")
}

fn push_box(row: &mut LBox, child: LBox, dy: f64) {
    if !child.svg.is_empty() {
        row.svg.push_str(&translate(&child.svg, row.w, dy));
    }
    row.w += child.w;
    row.asc = row.asc.max(child.asc - dy);
    row.desc = row.desc.max(child.desc + dy);
}

/// Approximate (width, ascent, descent) in em for a glyph; no font access required.
fn glyph_metrics(c: char) -> (f64, f64, f64) {
    let w = match c {
        ' ' => 0.28,
        'i' | 'j' | 'l' | '!' | '|' | '\'' | '′' => 0.3,
        '.' | ',' | ':' | ';' => 0.28,
        'f' | 't' | 'r' | 'I' => 0.36,
        'm' | 'w' => 0.8,
        'M' | 'W' => 0.92,
        '(' | ')' | '[' | ']' => 0.36,
        '{' | '}' => 0.42,
        '⋅' | '∙' => 0.3,
        '+' | '−' | '=' | '<' | '>' | '×' | '÷' | '±' | '∓' | '≤' | '≥' | '≠' | '≈' | '≡' | '∼' => 0.68,
        '∞' => 0.9,
        '…' | '⋯' => 1.0,
        '→' | '←' | '⇒' | '⇐' | '↔' | '⇔' | '↦' => 1.0,
        c if c.is_ascii_uppercase() => 0.68,
        c if c.is_ascii_lowercase() => 0.5,
        c if c.is_ascii_digit() => 0.5,
        c if ('\u{370}'..='\u{3ff}').contains(&c) => 0.6,
        c if (c as u32) >= 0x1D400 => 0.72,
        _ => 0.7,
    };
    let asc = match c {
        'b' | 'd' | 'f' | 'h' | 'k' | 'l' | 't' | 'i' | 'j' => 0.72,
        c if c.is_ascii_lowercase() => 0.46,
        c if c.is_ascii_uppercase() || c.is_ascii_digit() => 0.72,
        '(' | ')' | '[' | ']' | '{' | '}' | '|' | '‖' | '⟨' | '⟩' | '⌊' | '⌋' | '⌈' | '⌉' => 0.78,
        '+' | '−' | '=' | '<' | '>' | '±' | '∓' | '×' | '÷' | '≤' | '≥' | '≠' | '≈' | '≡' | '∼'
        | '→' | '←' | '⇒' | '⇐' | '↔' | '⇔' | '↦' | '∞' => 0.55,
        '.' | ',' => 0.1,
        ':' | ';' | '⋅' | '∙' | '…' | '⋯' => 0.3,
        '′' => 0.72,
        'β' | 'δ' | 'ζ' | 'θ' | 'λ' | 'ξ' | 'ϑ' | 'ϕ' | 'φ' | 'ψ' | '∂' | 'ℓ' | 'ℏ' => 0.72,
        c if ('\u{3b1}'..='\u{3c9}').contains(&c) => 0.48,
        _ => 0.72,
    };
    let desc = match c {
        'g' | 'j' | 'p' | 'q' | 'y' | 'γ' | 'μ' | 'ρ' | 'ξ' | 'ζ' | 'η' | 'φ' | 'ϕ' | 'χ' | 'ψ'
        | 'β' | 'ς' | 'ϱ' => 0.22,
        '(' | ')' | '[' | ']' | '{' | '}' | '|' | '‖' | '⟨' | '⟩' | '⌊' | '⌋' | '⌈' | '⌉' => 0.22,
        ',' | ';' => 0.12,
        _ => 0.0,
    };
    (w, asc, desc)
}

fn text_box(text: &str, size: f64, face: Face, math: bool) -> LBox {
    if text.is_empty() {
        return LBox::default();
    }
    let mut w = 0.0;
    let mut asc: f64 = 0.0;
    let mut desc: f64 = 0.0;
    for c in text.chars() {
        let (cw, a, d) = glyph_metrics(c);
        w += cw;
        asc = asc.max(a);
        desc = desc.max(d);
    }
    if face == Face::Bold {
        w *= 1.07;
    }
    let (style, weight) = match face {
        Face::Italic => (" font-style=\"italic\"", ""),
        Face::Bold => ("", " font-weight=\"bold\""),
        Face::Roman => ("", ""),
    };
    let fam = if math { MATH_FONT } else { TEXT_FONT };
    let svg = format!(
        "<text x=\"0\" y=\"0\" font-family=\"{fam}\" font-size=\"{size:.2}\"{style}{weight} xml:space=\"preserve\">{}</text>",
        xml_escape(text)
    );
    LBox { w: w * size, asc: asc * size, desc: desc * size, svg }
}

fn layout_atoms(atoms: &[Atom], size: f64, display: bool) -> LBox {
    let mut row = LBox::default();
    let mut prev: Option<Class> = None;
    let mut after = 0.0;
    for atom in atoms {
        let mut cls = atom.class();
        if cls == Class::Bin
            && matches!(
                prev,
                None | Some(Class::Bin) | Some(Class::Rel) | Some(Class::Open) | Some(Class::Punct)
            )
        {
            cls = Class::Ord;
        }
        let before = if prev.is_some() {
            match cls {
                Class::Bin => 0.22,
                Class::Rel => 0.28,
                _ => 0.0,
            }
        } else {
            0.0
        };
        let gap = (after + before) * size;
        if gap > 0.0 {
            row.w += gap;
        }
        let b = layout_atom(atom, size, display);
        push_box(&mut row, b, 0.0);
        after = match cls {
            Class::Bin => 0.22,
            Class::Rel => 0.28,
            Class::Punct => 0.17,
            _ => 0.0,
        };
        prev = Some(cls);
    }
    row
}

fn layout_atom(atom: &Atom, size: f64, display: bool) -> LBox {
    if let Nuc::BigOp { ch, limits } = &atom.nuc {
        return layout_bigop(*ch, *limits, atom.sup.as_deref(), atom.sub.as_deref(), size, display);
    }
    let nuc = layout_nuc(&atom.nuc, size, display);
    attach_scripts(nuc, atom.sup.as_deref(), atom.sub.as_deref(), size)
}

fn layout_nuc(n: &Nuc, size: f64, display: bool) -> LBox {
    match n {
        Nuc::Sym { ch, face, .. } => text_box(ch, size, *face, true),
        Nuc::Run { text, face, pad } => {
            let mut b = text_box(text, size, *face, true);
            if *pad > 0.0 {
                let p = pad * size;
                b.svg = translate(&b.svg, p, 0.0);
                b.w += 2.0 * p;
            }
            b
        }
        Nuc::Group(a) => layout_atoms(a, size, display),
        Nuc::Frac(num, den, bar) => layout_frac(num, den, *bar, size, display),
        Nuc::Sqrt(body, idx) => layout_sqrt(body, idx.as_deref(), size, display),
        Nuc::BigOp { ch, .. } => layout_bigop(*ch, false, None, None, size, display),
        Nuc::Space(em) => LBox { w: em * size, asc: 0.0, desc: 0.0, svg: String::new() },
        Nuc::Accent { kind, body } => layout_accent(*kind, body, size, display),
    }
}

fn layout_frac(num: &[Atom], den: &[Atom], bar: bool, size: f64, display: bool) -> LBox {
    let fs = if display { size * 0.92 } else { size * 0.78 };
    let nb = layout_atoms(num, fs, false);
    let db = layout_atoms(den, fs, false);
    let axis = 0.25 * size;
    let gap = 0.12 * size;
    let pad = 0.1 * size;
    let inner_w = nb.w.max(db.w);
    let w = inner_w + 2.0 * pad;
    let n_base = -(axis + gap + nb.desc);
    let d_base = -axis + gap + db.asc;
    let mut svg = String::new();
    svg.push_str(&translate(&nb.svg, pad + (inner_w - nb.w) / 2.0, n_base));
    svg.push_str(&translate(&db.svg, pad + (inner_w - db.w) / 2.0, d_base));
    if bar {
        let _ = write!(
            svg,
            "<line x1=\"0\" y1=\"{y:.2}\" x2=\"{w:.2}\" y2=\"{y:.2}\" stroke=\"currentColor\" stroke-width=\"{sw:.2}\"/>",
            y = -axis,
            sw = 0.06 * size
        );
    }
    LBox {
        w,
        asc: axis + gap + nb.desc + nb.asc,
        desc: (d_base + db.desc).max(0.0),
        svg,
    }
}

fn layout_sqrt(body: &[Atom], idx: Option<&[Atom]>, size: f64, display: bool) -> LBox {
    let inner = layout_atoms(body, size, display);
    let inner_asc = inner.asc.max(0.5 * size);
    let yt = -(inner_asc + 0.2 * size);
    let yb = inner.desc + 0.06 * size;
    let h = yb - yt;
    let rw = 0.62 * size;
    let idx_box = idx.map(|a| layout_atoms(a, (size * 0.5).max(5.0), false));
    let x0 = idx_box.as_ref().map(|b| (b.w - 0.35 * rw).max(0.0)).unwrap_or(0.0);
    let ym = yt + 0.6 * h;
    let total_w = x0 + rw + inner.w + 0.1 * size;
    let d = format!(
        "M{:.2} {:.2} L{:.2} {:.2} L{:.2} {:.2} L{:.2} {:.2} L{:.2} {:.2}",
        x0,
        ym,
        x0 + 0.18 * rw,
        ym - 0.05 * h,
        x0 + 0.45 * rw,
        yb,
        x0 + rw,
        yt,
        total_w,
        yt
    );
    let mut svg = format!(
        "<path d=\"{d}\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"{:.2}\" stroke-linejoin=\"round\" stroke-linecap=\"round\"/>",
        0.06 * size
    );
    svg.push_str(&translate(&inner.svg, x0 + rw + 0.05 * size, 0.0));
    let mut asc = -yt;
    if let Some(b) = &idx_box {
        let y_idx = ym - 0.2 * size;
        svg.push_str(&translate(&b.svg, 0.0, y_idx));
        asc = asc.max(b.asc - y_idx);
    }
    LBox { w: total_w, asc, desc: yb, svg }
}

fn layout_accent(kind: AccentKind, body: &[Atom], size: f64, display: bool) -> LBox {
    let b = layout_atoms(body, size, display);
    let cx = b.w / 2.0;
    let y0 = -(b.asc.max(0.46 * size)) - 0.08 * size;
    let s = size;
    let sw = 0.06 * size;
    let mut svg = b.svg.clone();
    let stroke = format!(
        "fill=\"none\" stroke=\"currentColor\" stroke-width=\"{sw:.2}\" stroke-linecap=\"round\" stroke-linejoin=\"round\""
    );
    match kind {
        AccentKind::Hat => {
            let _ = write!(
                svg,
                "<path d=\"M{:.2} {:.2} L{:.2} {:.2} L{:.2} {:.2}\" {stroke}/>",
                cx - 0.2 * s, y0, cx, y0 - 0.16 * s, cx + 0.2 * s, y0
            );
        }
        AccentKind::Vec => {
            let _ = write!(
                svg,
                "<path d=\"M{:.2} {:.2} L{:.2} {:.2} M{:.2} {:.2} L{:.2} {:.2} L{:.2} {:.2}\" {stroke}/>",
                cx - 0.22 * s, y0, cx + 0.22 * s, y0,
                cx + 0.12 * s, y0 - 0.07 * s, cx + 0.22 * s, y0, cx + 0.12 * s, y0 + 0.07 * s
            );
        }
        AccentKind::Tilde => {
            let _ = write!(
                svg,
                "<path d=\"M{:.2} {:.2} Q{:.2} {:.2} {:.2} {:.2} Q{:.2} {:.2} {:.2} {:.2}\" {stroke}/>",
                cx - 0.2 * s, y0, cx - 0.1 * s, y0 - 0.15 * s, cx, y0 - 0.05 * s,
                cx + 0.1 * s, y0 + 0.05 * s, cx + 0.2 * s, y0 - 0.08 * s
            );
        }
        AccentKind::Bar => {
            let _ = write!(
                svg,
                "<path d=\"M0 {:.2} L{:.2} {:.2}\" {stroke}/>",
                y0 - 0.02 * s, b.w, y0 - 0.02 * s
            );
        }
        AccentKind::Dot => {
            let _ = write!(
                svg,
                "<circle cx=\"{cx:.2}\" cy=\"{:.2}\" r=\"{:.2}\" fill=\"currentColor\"/>",
                y0 - 0.05 * s, 0.045 * s
            );
        }
    }
    LBox { w: b.w, asc: b.asc.max(-y0 + 0.2 * size), desc: b.desc, svg }
}

fn layout_bigop(
    ch: char,
    limits: bool,
    sup: Option<&[Atom]>,
    sub: Option<&[Atom]>,
    size: f64,
    display: bool,
) -> LBox {
    let gs = if display { size * 1.45 } else { size * 1.1 };
    let gw = match ch {
        '∫' | '∮' => 0.5 * gs,
        '∬' => 0.85 * gs,
        '∭' => 1.15 * gs,
        _ => 0.85 * gs,
    };
    let half = 0.48 * gs;
    let asc = 0.25 * size + half;
    let desc = (half - 0.25 * size).max(0.0);
    let base_y = -0.25 * size + 0.33 * gs;
    let glyph = format!(
        "<text x=\"0\" y=\"{base_y:.2}\" font-family=\"{MATH_FONT}\" font-size=\"{gs:.2}\">{}</text>",
        xml_escape(&ch.to_string())
    );
    let g = LBox { w: gw, asc, desc, svg: glyph };

    if limits && display && (sup.is_some() || sub.is_some()) {
        let ss = (size * 0.7).max(5.0);
        let up = sup.map(|a| layout_atoms(a, ss, false));
        let lo = sub.map(|a| layout_atoms(a, ss, false));
        let w = gw
            .max(up.as_ref().map_or(0.0, |b| b.w))
            .max(lo.as_ref().map_or(0.0, |b| b.w));
        let mut svg = translate(&g.svg, (w - gw) / 2.0, 0.0);
        let mut a = g.asc;
        let mut d = g.desc;
        if let Some(u) = &up {
            let y = -(g.asc + 0.1 * size + u.desc);
            svg.push_str(&translate(&u.svg, (w - u.w) / 2.0, y));
            a = g.asc + 0.1 * size + u.desc + u.asc;
        }
        if let Some(l) = &lo {
            let y = g.desc + 0.1 * size + l.asc;
            svg.push_str(&translate(&l.svg, (w - l.w) / 2.0, y));
            d = g.desc + 0.1 * size + l.asc + l.desc;
        }
        return LBox { w, asc: a, desc: d, svg };
    }
    attach_scripts(g, sup, sub, size)
}

fn attach_scripts(nuc: LBox, sup: Option<&[Atom]>, sub: Option<&[Atom]>, size: f64) -> LBox {
    if sup.is_none() && sub.is_none() {
        return nuc;
    }
    let ss = (size * 0.7).max(5.0);
    let supb = sup.map(|a| layout_atoms(a, ss, false));
    let subb = sub.map(|a| layout_atoms(a, ss, false));

    let mut up = 0.0;
    let mut down = 0.0;
    if supb.is_some() {
        up = (nuc.asc - 0.3 * size).max(0.38 * size);
    }
    if let Some(s) = &subb {
        down = (nuc.desc + 0.1 * size).max(0.18 * size).max(s.asc * 0.35);
    }
    if let (Some(a), Some(b)) = (&supb, &subb) {
        let gap = up + down - b.asc - a.desc;
        let min_gap = 0.15 * size;
        if gap < min_gap {
            down += min_gap - gap;
        }
    }

    let x0 = nuc.w + 0.03 * size;
    let mut asc = nuc.asc;
    let mut desc = nuc.desc;
    let mut svg = nuc.svg;
    let mut sw: f64 = 0.0;
    if let Some(a) = &supb {
        svg.push_str(&translate(&a.svg, x0, -up));
        asc = asc.max(up + a.asc);
        desc = desc.max(a.desc - up);
        sw = sw.max(a.w);
    }
    if let Some(b) = &subb {
        svg.push_str(&translate(&b.svg, x0, down));
        desc = desc.max(down + b.desc);
        asc = asc.max(b.asc - down);
        sw = sw.max(b.w);
    }
    LBox { w: x0 + sw + 0.02 * size, asc, desc, svg }
}

fn strip_math_delimiters(s: &str) -> &str {
    let t = s.trim();
    for (a, b) in [("$$", "$$"), ("\\[", "\\]"), ("\\(", "\\)"), ("$", "$")] {
        if t.len() >= a.len() + b.len() && t.starts_with(a) && t.ends_with(b) {
            return t[a.len()..t.len() - b.len()].trim();
        }
    }
    t
}

fn parse_math(src: &str) -> Vec<Atom> {
    Parser::new(tokenize(src)).parse_seq(false)
}

/// Deterministic offline math typesetter producing a standalone SVG.
pub fn render_builtin_math_svg(latex: &str, options: &LatexRenderOptions) -> String {
    let size = options
        .font_size_pt
        .filter(|s| s.is_finite())
        .unwrap_or(DEFAULT_SIZE_PT)
        .clamp(6.0, 400.0);
    let fg = options
        .foreground_color
        .as_deref()
        .and_then(sanitize_color)
        .unwrap_or_else(|| DEFAULT_FG.to_string());
    let bg = options.background_color.as_deref().and_then(sanitize_color);

    let atoms = parse_math(strip_math_delimiters(latex));
    let b = layout_atoms(&atoms, size, true);

    let pad = (size * 0.3).max(2.0);
    let w = (b.w + 2.0 * pad).max(2.0 * pad + size * 0.5);
    let asc = b.asc.max(0.5 * size);
    let h = asc + b.desc + 2.0 * pad;
    let base = pad + asc;
    let bg_rect = match &bg {
        Some(c) => format!("<rect width=\"100%\" height=\"100%\" fill=\"{c}\"/>"),
        None => String::new(),
    };
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{w:.2}\" height=\"{h:.2}\" viewBox=\"0 0 {w:.2} {h:.2}\" role=\"img\">{bg_rect}<g color=\"{fg}\" fill=\"{fg}\" transform=\"translate({pad:.2} {base:.2})\">{}</g></svg>",
        b.svg
    )
}

// ============================================================================
// BUILT-IN DOCUMENT RENDERER (OFFLINE, MULTI-PAGE)
// ============================================================================

enum Block {
    Heading { level: u8, text: String },
    Para { text: String, indent: bool, center: bool },
    Display(String),
    PageBreak,
}

enum Seg {
    Text(String),
    Math(String),
}

struct DisplayAcc {
    end: String,
    buf: String,
    split: bool,
}

struct Line {
    items: Vec<(f64, LBox)>,
    x: f64,
    asc: f64,
    desc: f64,
}

impl Line {
    fn new() -> Self {
        Line { items: Vec::new(), x: 0.0, asc: 0.0, desc: 0.0 }
    }
    fn height(&self, size: f64) -> f64 {
        self.asc.max(0.78 * size) + self.desc.max(0.22 * size) + 0.32 * size
    }
}

struct Pager {
    pages: Vec<String>,
    cur: String,
    y: f64,
}

impl Pager {
    fn new() -> Self {
        Pager { pages: Vec::new(), cur: String::new(), y: MARGIN }
    }

    fn break_page(&mut self) {
        self.pages.push(std::mem::take(&mut self.cur));
        self.y = MARGIN;
    }

    fn ensure(&mut self, h: f64) {
        if self.y + h > PAGE_H - MARGIN && self.y > MARGIN + 0.5 {
            self.break_page();
        }
    }

    fn emit_line(&mut self, line: &Line, x_off: f64, size: f64) {
        let asc = line.asc.max(0.78 * size);
        let h = line.height(size);
        self.ensure(h);
        let base = self.y + asc;
        for (x, b) in &line.items {
            self.cur.push_str(&translate(&b.svg, MARGIN + x_off + *x, base));
        }
        self.y += h;
    }

    fn finish(mut self) -> Vec<String> {
        if !self.cur.is_empty() || self.pages.is_empty() {
            self.pages.push(std::mem::take(&mut self.cur));
        }
        self.pages
            .iter()
            .enumerate()
            .map(|(i, body)| {
                format!(
                    "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{w}\" height=\"{h}\" viewBox=\"0 0 {w} {h}\"><rect width=\"100%\" height=\"100%\" fill=\"#ffffff\"/><g color=\"{fg}\" fill=\"{fg}\">{body}</g><text x=\"{cx:.2}\" y=\"{fy:.2}\" text-anchor=\"middle\" font-size=\"9\" fill=\"#64748b\" font-family=\"{font}\">{n}</text></svg>",
                    w = PAGE_W,
                    h = PAGE_H,
                    fg = DEFAULT_FG,
                    body = body,
                    cx = PAGE_W / 2.0,
                    fy = PAGE_H - 36.0,
                    font = TEXT_FONT,
                    n = i + 1
                )
            })
            .collect()
    }
}

fn balanced_arg(s: &str) -> Option<String> {
    let mut depth = 0i32;
    let mut out = String::new();
    for c in s.chars() {
        match c {
            '{' => {
                depth += 1;
                if depth > 1 {
                    out.push(c);
                }
            }
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(out);
                }
                out.push(c);
            }
            _ => {
                if depth >= 1 {
                    out.push(c);
                }
            }
        }
    }
    None
}

fn extract_braced(src: &str, cmd: &str) -> Option<String> {
    let key = format!("\\{cmd}{{");
    src.find(&key)
        .and_then(|p| balanced_arg(&src[p + key.len() - 1..]))
}

fn heading_cmd(t: &str) -> Option<(u8, bool, String)> {
    for (name, level) in [("\\subsubsection", 3u8), ("\\subsection", 2), ("\\section", 1)] {
        if let Some(rest) = t.strip_prefix(name) {
            let (starred, rest) = match rest.strip_prefix('*') {
                Some(r) => (true, r),
                None => (false, rest),
            };
            let rest = rest.trim_start();
            if rest.starts_with('{') {
                return Some((level, starred, balanced_arg(rest)?));
            }
        }
    }
    None
}

fn push_display(blocks: &mut Vec<Block>, content: &str, split: bool) {
    if split {
        for piece in content.split("\\\\") {
            let p = piece.replace('&', "");
            let p = p.trim();
            if !p.is_empty() {
                blocks.push(Block::Display(p.to_string()));
            }
        }
    } else {
        let c = content.trim();
        if !c.is_empty() {
            blocks.push(Block::Display(c.to_string()));
        }
    }
}

fn feed_display(mut acc: DisplayAcc, text: &str, blocks: &mut Vec<Block>) -> Option<DisplayAcc> {
    if let Some(pos) = text.find(&acc.end) {
        acc.buf.push(' ');
        acc.buf.push_str(&text[..pos]);
        push_display(blocks, &acc.buf, acc.split);
        None
    } else {
        acc.buf.push(' ');
        acc.buf.push_str(text);
        Some(acc)
    }
}

fn flush_para(blocks: &mut Vec<Block>, para: &mut String, indent: bool) {
    let text = std::mem::take(para);
    if !text.trim().is_empty() {
        blocks.push(Block::Para { text: text.trim().to_string(), indent, center: false });
    }
}

fn parse_blocks(source: &str) -> Vec<Block> {
    const BEGIN_DOC: &str = "\\begin{document}";
    const END_DOC: &str = "\\end{document}";
    let body = match (source.find(BEGIN_DOC), source.rfind(END_DOC)) {
        (Some(s), Some(e)) if e > s => &source[s + BEGIN_DOC.len()..e],
        (Some(s), _) => &source[s + BEGIN_DOC.len()..],
        _ => source,
    };
    let title = extract_braced(source, "title");
    let author = extract_braced(source, "author");

    const STARTS: [(&str, &str, bool); 9] = [
        ("\\[", "\\]", false),
        ("$$", "$$", false),
        ("\\begin{equation*}", "\\end{equation*}", false),
        ("\\begin{equation}", "\\end{equation}", false),
        ("\\begin{displaymath}", "\\end{displaymath}", false),
        ("\\begin{align*}", "\\end{align*}", true),
        ("\\begin{align}", "\\end{align}", true),
        ("\\begin{gather*}", "\\end{gather*}", true),
        ("\\begin{gather}", "\\end{gather}", true),
    ];

    let mut blocks: Vec<Block> = Vec::new();
    let mut para = String::new();
    let mut para_indent = false;
    let mut sec = 0u32;
    let mut subsec = 0u32;
    let mut lists: Vec<(bool, u32)> = Vec::new();
    let mut display: Option<DisplayAcc> = None;

    'lines: for raw in body.lines() {
        let line = strip_comment(raw);
        let t = line.trim();

        if let Some(acc) = display.take() {
            display = feed_display(acc, t, &mut blocks);
            continue;
        }
        if t.is_empty() {
            flush_para(&mut blocks, &mut para, para_indent);
            continue;
        }
        for (start, end, split) in STARTS {
            if t.starts_with(start) {
                flush_para(&mut blocks, &mut para, para_indent);
                display = feed_display(
                    DisplayAcc { end: end.to_string(), buf: String::new(), split },
                    &t[start.len()..],
                    &mut blocks,
                );
                continue 'lines;
            }
        }
        if let Some((level, starred, text)) = heading_cmd(t) {
            flush_para(&mut blocks, &mut para, para_indent);
            let label = match (level, starred) {
                (1, false) => {
                    sec += 1;
                    subsec = 0;
                    format!("{sec} {text}")
                }
                (2, false) => {
                    subsec += 1;
                    format!("{sec}.{subsec} {text}")
                }
                _ => text,
            };
            blocks.push(Block::Heading { level, text: label });
            continue;
        }
        if t.starts_with("\\maketitle") {
            flush_para(&mut blocks, &mut para, para_indent);
            if let Some(tt) = &title {
                blocks.push(Block::Heading { level: 0, text: tt.clone() });
            }
            if let Some(a) = &author {
                blocks.push(Block::Para { text: a.clone(), indent: false, center: true });
            }
            continue;
        }
        if t.starts_with("\\newpage") || t.starts_with("\\clearpage") || t.starts_with("\\pagebreak") {
            flush_para(&mut blocks, &mut para, para_indent);
            blocks.push(Block::PageBreak);
            continue;
        }
        if t.starts_with("\\begin{itemize}") {
            flush_para(&mut blocks, &mut para, para_indent);
            lists.push((false, 0));
            continue;
        }
        if t.starts_with("\\begin{enumerate}") {
            flush_para(&mut blocks, &mut para, para_indent);
            lists.push((true, 0));
            continue;
        }
        if t.starts_with("\\end{itemize}") || t.starts_with("\\end{enumerate}") {
            flush_para(&mut blocks, &mut para, para_indent);
            lists.pop();
            continue;
        }
        if let Some(rest) = t.strip_prefix("\\item") {
            flush_para(&mut blocks, &mut para, para_indent);
            let marker = match lists.last_mut() {
                Some((true, n)) => {
                    *n += 1;
                    format!("{n}. ")
                }
                _ => "• ".to_string(),
            };
            para_indent = true;
            para.push_str(&marker);
            para.push_str(rest.trim());
            continue;
        }
        const SKIPPED: [&str; 9] = [
            "\\documentclass", "\\usepackage", "\\title", "\\author", "\\date", "\\label",
            "\\begin{", "\\end{", "\\bibliographystyle",
        ];
        if SKIPPED.iter().any(|p| t.starts_with(p)) {
            continue;
        }
        if para.is_empty() {
            para_indent = !lists.is_empty();
        } else {
            para.push(' ');
        }
        para.push_str(t);
    }
    flush_para(&mut blocks, &mut para, para_indent);
    blocks
}

fn split_segments(text: &str) -> Vec<Seg> {
    let chars: Vec<char> = text.chars().collect();
    let mut segs: Vec<Seg> = Vec::new();
    let mut cur = String::new();
    let mut in_math = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            let n = chars[i + 1];
            if !in_math && n == '(' {
                segs.push(Seg::Text(std::mem::take(&mut cur)));
                in_math = true;
                i += 2;
                continue;
            }
            if in_math && n == ')' {
                segs.push(Seg::Math(std::mem::take(&mut cur)));
                in_math = false;
                i += 2;
                continue;
            }
            cur.push(c);
            cur.push(n);
            i += 2;
            continue;
        }
        if c == '$' {
            if in_math {
                segs.push(Seg::Math(std::mem::take(&mut cur)));
            } else {
                segs.push(Seg::Text(std::mem::take(&mut cur)));
            }
            in_math = !in_math;
            i += 1;
            continue;
        }
        cur.push(c);
        i += 1;
    }
    if in_math {
        segs.push(Seg::Math(cur));
    } else {
        segs.push(Seg::Text(cur));
    }
    segs
}

fn skip_group(chars: &[char], i: &mut usize) {
    if *i < chars.len() && chars[*i] == '[' {
        while *i < chars.len() && chars[*i] != ']' {
            *i += 1;
        }
        *i += 1;
    }
    if *i < chars.len() && chars[*i] == '{' {
        let mut d = 0i32;
        while *i < chars.len() {
            match chars[*i] {
                '{' => d += 1,
                '}' => {
                    d -= 1;
                    if d == 0 {
                        *i += 1;
                        break;
                    }
                }
                _ => {}
            }
            *i += 1;
        }
    }
}

/// Converts running LaTeX text into plain text (markup commands dropped, escapes resolved).
fn clean_text(s: &str) -> String {
    const SKIP_ARG: [&str; 8] = [
        "cite", "ref", "label", "eqref", "footnote", "vspace", "hspace", "includegraphics",
    ];
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '\\' => {
                i += 1;
                if i >= chars.len() {
                    break;
                }
                if chars[i].is_ascii_alphabetic() {
                    let st = i;
                    while i < chars.len() && chars[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    let name: String = chars[st..i].iter().collect();
                    match name.as_str() {
                        "LaTeX" => out.push_str("LaTeX"),
                        "TeX" => out.push_str("TeX"),
                        "ldots" | "dots" => out.push('…'),
                        "quad" | "qquad" => out.push(' '),
                        n if SKIP_ARG.contains(&n) => skip_group(&chars, &mut i),
                        _ => {}
                    }
                } else {
                    match chars[i] {
                        '%' | '&' | '$' | '#' | '_' | '{' | '}' => out.push(chars[i]),
                        '\\' | ',' | ';' | ':' | ' ' => out.push(' '),
                        _ => {}
                    }
                    i += 1;
                }
            }
            '{' | '}' => i += 1,
            '~' => {
                out.push(' ');
                i += 1;
            }
            _ => {
                out.push(c);
                i += 1;
            }
        }
    }
    out.replace("---", "—")
        .replace("--", "–")
        .replace("``", "“")
        .replace("''", "”")
}

fn typeset_paragraph(text: &str, size: f64, face: Face, max_w: f64) -> Vec<Line> {
    struct Item {
        space: bool,
        b: LBox,
    }
    let mut items: Vec<Item> = Vec::new();
    let mut pending = false;
    for seg in split_segments(text) {
        match seg {
            Seg::Text(t) => {
                let t = clean_text(&t);
                if t.is_empty() {
                    continue;
                }
                if t.starts_with(char::is_whitespace) {
                    pending = true;
                }
                let ends = t.ends_with(char::is_whitespace);
                for w in t.split_whitespace() {
                    items.push(Item { space: pending, b: text_box(w, size, face, false) });
                    pending = true;
                }
                pending = ends || pending && t.trim().is_empty();
            }
            Seg::Math(m) => {
                let atoms = parse_math(&m);
                items.push(Item { space: pending, b: layout_atoms(&atoms, size, false) });
                pending = false;
            }
        }
    }

    let space_w = 0.28 * size;
    let mut lines: Vec<Line> = Vec::new();
    let mut cur = Line::new();
    for it in items {
        let mut gap = if it.space && !cur.items.is_empty() { space_w } else { 0.0 };
        if cur.x + gap + it.b.w > max_w && !cur.items.is_empty() {
            lines.push(std::mem::replace(&mut cur, Line::new()));
            gap = 0.0;
        }
        let x = cur.x + gap;
        cur.asc = cur.asc.max(it.b.asc);
        cur.desc = cur.desc.max(it.b.desc);
        cur.x = x + it.b.w;
        cur.items.push((x, it.b));
    }
    if !cur.items.is_empty() {
        lines.push(cur);
    }
    lines
}

fn render_builtin_document_svgs(tex: &str) -> Vec<String> {
    let blocks = parse_blocks(tex);
    let text_w = PAGE_W - 2.0 * MARGIN;
    let mut pager = Pager::new();

    for block in blocks {
        match block {
            Block::Heading { level, text } => {
                let (size, center) = match level {
                    0 => (20.0, true),
                    1 => (15.5, false),
                    2 => (13.0, false),
                    _ => (11.5, false),
                };
                let lines = typeset_paragraph(&text, size, Face::Bold, text_w);
                if pager.y > MARGIN + 0.5 {
                    pager.y += size * 0.8;
                }
                let first_h = lines.first().map(|l| l.height(size)).unwrap_or(0.0);
                pager.ensure(first_h + BODY_PT * 3.0);
                for l in &lines {
                    let off = if center { (text_w - l.x) / 2.0 } else { 0.0 };
                    pager.emit_line(l, off, size);
                }
                pager.y += size * 0.35;
            }
            Block::Para { text, indent, center } => {
                let (off, mw) = if indent { (18.0, text_w - 18.0) } else { (0.0, text_w) };
                let lines = typeset_paragraph(&text, BODY_PT, Face::Roman, mw);
                for l in &lines {
                    let o = if center { (text_w - l.x) / 2.0 } else { off };
                    pager.emit_line(l, o, BODY_PT);
                }
                pager.y += BODY_PT * 0.35;
            }
            Block::Display(src) => {
                let size = BODY_PT * 1.1;
                let atoms = parse_math(&src);
                let mut b = layout_atoms(&atoms, size, true);
                if b.w > text_w {
                    let s = text_w / b.w;
                    b.svg = format!("<g transform=\"scale({s:.4})\">{}</g>", b.svg);
                    b.w *= s;
                    b.asc *= s;
                    b.desc *= s;
                }
                let mut line = Line::new();
                line.asc = b.asc;
                line.desc = b.desc;
                line.x = b.w;
                let off = (text_w - b.w) / 2.0;
                line.items.push((0.0, b));
                pager.y += size * 0.4;
                pager.emit_line(&line, off, size);
                pager.y += size * 0.4;
            }
            Block::PageBreak => {
                if pager.y > MARGIN + 0.5 {
                    pager.break_page();
                }
            }
        }
    }
    pager.finish()
}


