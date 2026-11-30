//! Text normalization, paragraph-aware chunking, and SHA-256 content hashing.
//! A faithful Rust port of `packages/core/src/ingest/{chunk,hash}.ts` so a note
//! added via the CLI dedupes against — and chunks identically to — one added in
//! the app. The shared SQLite schema is the contract; this keeps the derived
//! data byte-compatible across both writers.

use std::collections::HashSet;

use sha2::{Digest, Sha256};

const DEFAULT_MAX_CHARS: usize = 1000;

/// Normalize newlines to `\n`, strip trailing line whitespace, collapse 3+ blank
/// lines to one, and trim. Mirrors `normalizeText`.
pub fn normalize_text(raw: &str) -> String {
    let unified = raw.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed_lines: Vec<&str> = unified
        .lines()
        .map(|line| line.trim_end_matches([' ', '\t']))
        .collect();
    let joined = trimmed_lines.join("\n");
    // Collapse runs of 3+ newlines down to exactly two.
    let mut out = String::with_capacity(joined.len());
    let mut newline_run = 0usize;
    for ch in joined.chars() {
        if ch == '\n' {
            newline_run += 1;
            if newline_run <= 2 {
                out.push('\n');
            }
        } else {
            newline_run = 0;
            out.push(ch);
        }
    }
    out.trim().to_string()
}

fn ends_with_wrote_colon(line: &str) -> bool {
    let trimmed = line.trim_end();
    if trimmed.len() < 6 {
        return false;
    }
    let lower = trimmed.to_lowercase();
    lower.ends_with("wrote:") || lower.ends_with("wrote :")
}

fn looks_like_date_or_attribution(line: &str) -> bool {
    line.contains(',') || line.chars().any(|ch| ch.is_ascii_digit())
}

/// Detect a single-line or 2-line wrapped `On <date>, <sender> wrote:` header.
/// Returns the number of lines consumed (`1` or `2`).
fn match_on_wrote_header(lines: &[&str], idx: usize) -> Option<usize> {
    let line = lines[idx].trim();
    if line.starts_with('>') || line.len() < 7 || !line[..3].eq_ignore_ascii_case("on ") {
        return None;
    }
    if !looks_like_date_or_attribution(line) {
        return None;
    }
    if ends_with_wrote_colon(line) {
        return Some(1);
    }
    if idx + 1 < lines.len() && line.len() <= 200 {
        let next = lines[idx + 1].trim();
        if !next.is_empty()
            && !next.starts_with('>')
            && next.len() <= 160
            && ends_with_wrote_colon(next)
        {
            return Some(2);
        }
    }
    None
}

fn is_original_message_separator(line: &str) -> bool {
    let trimmed = line.trim();
    if !(trimmed.starts_with("--") || trimmed.starts_with("__")) {
        return false;
    }
    trimmed.to_lowercase().contains("original message")
}

fn is_horizontal_divider(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.len() >= 10
        && (trimmed.chars().all(|ch| ch == '_') || trimmed.chars().all(|ch| ch == '-'))
}

fn starts_with_header(line: &str, prefix: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.len() >= prefix.len() && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix)
}

/// Detect an Outlook-style quoted reply header block: `From:` followed within a
/// few lines by `Sent:`/`Date:` and `To:`/`Subject:`.
fn is_outlook_reply_block(lines: &[&str], idx: usize) -> bool {
    if !starts_with_header(lines[idx], "from:") {
        return false;
    }
    let end = (idx + 6).min(lines.len());
    let mut has_sent_or_date = false;
    let mut has_to_or_subject = false;
    for line in &lines[idx + 1..end] {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if starts_with_header(trimmed, "sent:") || starts_with_header(trimmed, "date:") {
            has_sent_or_date = true;
        }
        if starts_with_header(trimmed, "to:") || starts_with_header(trimmed, "subject:") {
            has_to_or_subject = true;
        }
    }
    has_sent_or_date && has_to_or_subject
}

/// Strip quoted email reply chains (`On <date>, <sender> wrote:`,
/// `-----Original Message-----`, Outlook `From:/Sent:/To:` chains, and trailing
/// `>` quoted lines) while preserving fresh human content and inline replies.
///
/// Safety guard: never empties a message. If stripping removes everything (or
/// removes >90% leaving no alphanumeric content), falls back to the normalized
/// original text.
pub fn strip_quoted_replies(text: &str) -> String {
    let normalized = normalize_text(text);
    if normalized.is_empty() {
        return normalized;
    }
    let lines: Vec<&str> = normalized.lines().collect();
    let mut kept: Vec<&str> = Vec::with_capacity(lines.len());
    let mut idx = 0;
    let mut stripping_inline_quotes = false;

    while idx < lines.len() {
        let trimmed = lines[idx].trim();

        // Outlook divider immediately preceding a From:/Sent:/To: block.
        if is_horizontal_divider(trimmed)
            && kept.iter().any(|l| !l.trim().is_empty())
            && idx + 1 < lines.len()
            && is_outlook_reply_block(&lines, idx + 1)
        {
            break;
        }

        if is_original_message_separator(trimmed) {
            break;
        }

        if kept.iter().any(|l| !l.trim().is_empty()) && is_outlook_reply_block(&lines, idx) {
            break;
        }

        if let Some(span) = match_on_wrote_header(&lines, idx) {
            // Inspect the next non-blank line after the `On ... wrote:` header.
            // If it uses `>` prefixes, skip the header and quoted lines while
            // still allowing inline fresh responses between quoted blocks.
            // Otherwise (HTML-converted unquoted quote chain), truncate here.
            let mut look = idx + span;
            while look < lines.len() && lines[look].trim().is_empty() {
                look += 1;
            }
            if look >= lines.len() {
                break;
            }
            if lines[look].trim_start().starts_with('>') {
                stripping_inline_quotes = true;
                idx = look;
                while idx < lines.len() {
                    let cur = lines[idx].trim();
                    if cur.starts_with('>') || cur.is_empty() {
                        idx += 1;
                    } else if let Some(nested_span) = match_on_wrote_header(&lines, idx) {
                        idx += nested_span;
                    } else {
                        break;
                    }
                }
                continue;
            }
            break;
        }

        if stripping_inline_quotes && trimmed.starts_with('>') {
            idx += 1;
            continue;
        }

        kept.push(lines[idx]);
        idx += 1;
    }

    // Strip any trailing `>` quoted lines (and trailing blank lines / dividers).
    while let Some(last) = kept.last() {
        let trimmed = last.trim();
        if trimmed.is_empty() || trimmed.starts_with('>') {
            kept.pop();
        } else {
            break;
        }
    }

    let stripped = normalize_text(&kept.join("\n"));
    let has_alnum = stripped.chars().any(char::is_alphanumeric);
    if stripped.is_empty() || !has_alnum {
        return normalized;
    }
    stripped
}

/// Lowercase SHA-256 hex of arbitrary bytes. The one hashing primitive for the
/// CLI: text dedupe ([`content_hash`]) and binary asset dedupe both hash through
/// here so the digest format can never diverge between them.
pub fn sha256_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push(HEX[(byte >> 4) as usize] as char);
        hex.push(HEX[(byte & 0x0f) as usize] as char);
    }
    hex
}

/// SHA-256 hex of the UTF-8 bytes (already-normalized text). Mirrors `contentHash`.
pub fn content_hash(text: &str) -> String {
    sha256_hex(text.as_bytes())
}

/// Hard-split a paragraph longer than `max_chars` (in UTF-16 code units) into
/// whole-char pieces, each within budget. Packing by UTF-16 units — not Unicode
/// scalars — keeps boundaries aligned with the TS `chunkText`, which measures
/// with `String.length`.
fn split_oversized(paragraph: &str, max_chars: usize) -> Vec<String> {
    let mut pieces: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut units = 0usize;
    for ch in paragraph.chars() {
        let width = ch.len_utf16();
        if units + width > max_chars && !current.is_empty() {
            pieces.push(std::mem::take(&mut current));
            units = 0;
        }
        current.push(ch);
        units += width;
    }
    if !current.is_empty() {
        pieces.push(current);
    }
    pieces
}

/// Length in UTF-16 code units, mirroring JavaScript's `String.length` so chunk
/// sizing matches the TS port byte-for-byte for the same normalized text.
fn char_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// Split normalized text into ordered chunk strings. Mirrors `chunkText`
/// (paragraph packing up to `max_chars`, hard-split of oversized paragraphs).
pub fn chunk_text(text: &str) -> Vec<String> {
    chunk_text_with(text, DEFAULT_MAX_CHARS)
}

pub fn chunk_text_with(text: &str, max_chars: usize) -> Vec<String> {
    let normalized = normalize_text(text);
    if normalized.is_empty() {
        return Vec::new();
    }

    let mut paragraphs: Vec<String> = Vec::new();
    for para in normalized.split("\n\n") {
        let trimmed = para.trim();
        if trimmed.is_empty() {
            continue;
        }
        if char_len(trimmed) > max_chars {
            paragraphs.extend(split_oversized(trimmed, max_chars));
        } else {
            paragraphs.push(trimmed.to_string());
        }
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    for paragraph in paragraphs {
        if current.is_empty() {
            current = paragraph;
        } else if char_len(&current) + 2 + char_len(&paragraph) <= max_chars {
            current.push_str("\n\n");
            current.push_str(&paragraph);
        } else {
            chunks.push(std::mem::take(&mut current));
            current = paragraph;
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    // Preserve the complete source body, but index only the earliest occurrence
    // of byte-identical chunks. Quoted email history otherwise creates hundreds
    // of redundant FTS rows and embeddings for one interaction. This is the
    // Rust twin of the exact-text de-duplication in the TypeScript `chunkText`.
    let mut seen = HashSet::new();
    chunks
        .into_iter()
        .filter(|chunk| seen.insert(chunk.clone()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_whitespace_like_the_ts_port() {
        assert_eq!(normalize_text("a  \r\n\r\n\r\n\r\nb  "), "a\n\nb");
    }

    #[test]
    fn hash_is_stable_sha256_hex() {
        // echo -n "hello" | sha256sum
        assert_eq!(
            content_hash("hello"),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
    }

    #[test]
    fn chunks_pack_paragraphs_and_hard_split_oversized() {
        assert_eq!(chunk_text(""), Vec::<String>::new());
        let packed = chunk_text("one\n\ntwo");
        assert_eq!(packed, vec!["one\n\ntwo".to_string()]);

        let big = format!(
            "{}{}{}",
            "a".repeat(1000),
            "b".repeat(1000),
            "c".repeat(500)
        );
        let pieces = chunk_text_with(&big, 1000);
        assert_eq!(pieces.len(), 3);
        assert_eq!(char_len(&pieces[0]), 1000);
    }

    #[test]
    fn packs_by_utf16_units_like_js_string_length() {
        // "😀" is one Unicode scalar but two UTF-16 code units, like JS counts it.
        // 600 of them is 1200 units, so the 1000 cap must hard-split (a scalar
        // count of 600 would have wrongly fit in a single chunk).
        let emoji = "😀".repeat(600);
        let pieces = chunk_text_with(&emoji, 1000);
        assert!(
            pieces.len() >= 2,
            "expected a hard split, got {}",
            pieces.len()
        );
        for piece in &pieces {
            assert!(char_len(piece) <= 1000);
        }
    }

    #[test]
    fn keeps_only_the_earliest_byte_identical_searchable_chunk() {
        let repeated = "x".repeat(10);
        let text = format!("{repeated}\n\nunique text\n\n{repeated}");
        assert_eq!(
            chunk_text_with(&text, 10),
            vec![repeated, "unique tex".to_string(), "t".to_string()]
        );
    }

    #[test]
    fn exact_chunk_dedupe_is_case_sensitive() {
        assert_eq!(
            chunk_text_with("Quoted text\n\nquoted text", 11),
            vec!["Quoted text".to_string(), "quoted text".to_string()]
        );
    }

    #[test]
    fn strips_nested_gmail_on_wrote_chains() {
        let raw = "\
Thanks, Thursday at 2pm works great!

On Tue, Jun 19, 2026 at 10:00 AM Alice <alice@example.com> wrote:
> Hi Alex,
> Does Thursday at 2pm work for you?
>
> On Mon, Jun 18, 2026, Alex wrote:
> > Let's meet next week.";
        assert_eq!(
            strip_quoted_replies(raw),
            "Thanks, Thursday at 2pm works great!"
        );
    }

    #[test]
    fn strips_wrapped_on_wrote_and_unquoted_reply_blocks() {
        let wrapped = "\
Sounds good!

On Tue, Jun 19, 2026 at 10:00 AM Alice Smith
<alice@example.com> wrote:
> Can we push to Friday?";
        assert_eq!(strip_quoted_replies(wrapped), "Sounds good!");

        let unquoted = "\
Approved, please proceed.

On Jun 19, 2026, at 9:41 AM, Bob Jones <bob@example.com> wrote:

Here is the prior thread body without angle brackets.";
        assert_eq!(strip_quoted_replies(unquoted), "Approved, please proceed.");
    }

    #[test]
    fn strips_original_message_and_outlook_chains() {
        let orig = "\
Sending the signed PDF now.

-----Original Message-----
From: Legal <legal@example.com>
Sent: Monday, June 19, 2026 9:00 AM
To: Alex <alex@example.com>
Subject: Re: NDA

Please sign and return.";
        assert_eq!(strip_quoted_replies(orig), "Sending the signed PDF now.");

        let outlook = "\
Confirmed for 3pm.

________________________________
From: Maya Chen <maya@example.com>
Sent: Tuesday, June 19, 2026 11:05 AM
To: Alex MacCaw <alex@example.com>
Subject: Re: Lab logistics

Does 3pm work?";
        assert_eq!(strip_quoted_replies(outlook), "Confirmed for 3pm.");
    }

    #[test]
    fn strips_trailing_quotes_and_preserves_inline_replies() {
        let trailing = "\
Looks good to me.

> Previously we discussed changing the vendor.
> Let's revisit next quarter.";
        assert_eq!(strip_quoted_replies(trailing), "Looks good to me.");

        let inline = "\
On Mon, Jun 18, 2026, Alice wrote:
> Should we ship Tuesday?

Yes, let's ship Tuesday morning.

> And who owns the release notes?

I'll draft them Monday afternoon.";
        assert_eq!(
            strip_quoted_replies(inline),
            "Yes, let's ship Tuesday morning.\n\nI'll draft them Monday afternoon."
        );
    }

    #[test]
    fn falls_back_to_original_when_stripping_would_empty_message() {
        let all_quoted = "> Entire email was quoted text.\n> Nothing fresh outside.";
        assert_eq!(strip_quoted_replies(all_quoted), normalize_text(all_quoted));

        let prose = "On the whiteboard she wrote:\nShip before Friday.";
        assert_eq!(strip_quoted_replies(prose), normalize_text(prose));
    }
}
