//! Edits the MCP tools make to a page's markdown: templates filled in, properties set, text added under
//! a heading or replaced, headings told apart. Text in, text out.

/// `{{title}}`, `{{date}}` and `{{time}}` filled in (`fromTemplate` in app.js).
pub fn fill_template(text: &str, title: &str, date: &str, time: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("{{") {
        out.push_str(&rest[..i]);
        let after = &rest[i + 2..];
        let hit = after.find("}}").and_then(|j| {
            let v = match after[..j].trim().to_ascii_lowercase().as_str() {
                "title" => title,
                "date" => date,
                "time" => time,
                _ => return None,
            };
            Some((v, j))
        });
        match hit {
            Some((v, j)) => {
                out.push_str(v);
                rest = &after[j + 2..];
            }
            None => {
                out.push_str("{{");
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// `props` added to the front matter where it lacks them (`withProps` in app.js).
pub fn with_props(text: &str, props: &[(String, String)]) -> String {
    if props.is_empty() {
        return text.to_string();
    }
    let line = |(k, v): &(String, String)| format!("{}: {v}", crate::bases::yaml_str(k));
    let first = text.split_inclusive('\n').next().unwrap_or("");
    let fm_end = (first.trim_end() == "---").then(|| {
        let mut at = first.len();
        for l in text[first.len()..].split_inclusive('\n') {
            if l.trim_end() == "---" {
                return Some(at);
            }
            at += l.len();
        }
        None
    });
    let Some(Some(end)) = fm_end else {
        return format!("---\n{}\n---\n{text}", props.iter().map(line).collect::<Vec<_>>().join("\n"));
    };
    let have: Vec<&str> = text[first.len()..end]
        .lines()
        .filter(|l| l.chars().next().is_some_and(|c| !c.is_whitespace() && c != '#' && c != ':'))
        .filter_map(|l| l.split_once(':').map(|(k, _)| k.trim()))
        .collect();
    let add: Vec<String> = props.iter().filter(|(k, _)| !have.iter().any(|h| h == k || h.trim_matches('"') == k)).map(line).collect();
    if add.is_empty() {
        return text.to_string();
    }
    format!("{first}{}\n{}", add.join("\n"), &text[first.len()..])
}

/// The headings of a page, in order, as links write them (md.js `headingRef`): outside its front
/// matter and code blocks, without formatting.
fn headings(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut lines = text.lines().peekable();
    if lines.peek().is_some_and(|l| l.trim_end() == "---") {
        lines.next();
        for l in lines.by_ref() {
            if matches!(l.trim_end(), "---" | "...") {
                break;
            }
        }
    }
    let mut fence: Option<String> = None;
    for l in lines {
        let t = l.trim_start_matches(' ');
        if l.len() - t.len() > 3 {
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            let mark: String = t.chars().take_while(|c| *c == t.as_bytes()[0] as char).collect();
            match &fence {
                Some(f) if mark.len() >= f.len() && t[mark.len()..].trim().is_empty() && mark.starts_with(&f[..1]) => fence = None,
                None => fence = Some(mark),
                _ => {}
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        let n = t.chars().take_while(|c| *c == '#').count();
        if !(1..=6).contains(&n) || !(t.len() == n || t[n..].starts_with([' ', '\t'])) {
            continue;
        }
        let h = t[n..].trim();
        let h = h.trim_end_matches('#').trim_end();
        let plain: String = h.replace("**", "").replace("__", "").replace("==", "").replace("~~", "").chars().filter(|c| !matches!(c, '`' | '*')).collect();
        let r: String = plain.chars().map(|c| if matches!(c, '[' | ']' | '#' | '|' | '^' | '\\') { ' ' } else { c }).collect();
        out.push(r.split_whitespace().collect::<Vec<_>>().join(" "));
    }
    out
}

/// The one heading an edit renamed (from, to), as the web app tells one apart: the same headings
/// but one, and no other heading still called by the old name.
pub fn renamed_heading(before: &str, after: &str) -> Option<(String, String)> {
    let (a, b) = (headings(before), headings(after));
    if a.len() != b.len() {
        return None;
    }
    let key = crate::links::heading_key;
    let diff: Vec<usize> = (0..a.len()).filter(|&i| a[i] != b[i]).collect();
    let [i] = diff[..] else { return None };
    let (from, to) = (&a[i], &b[i]);
    if from.is_empty() || to.is_empty() || key(from) == key(to) || b.iter().any(|t| key(t) == key(from)) {
        return None;
    }
    Some((from.clone(), to.clone()))
}

/// The base text of a new database in client folder `folder` (`dbText` in app.js), with `cols`.
pub fn db_text(folder: &str, cols: &[String]) -> String {
    let f = format!("file.inFolder({})", serde_json::to_string(folder).unwrap_or_default());
    let needs_quote = f.contains(": ") || f.contains(" #") || f.starts_with([' ', '\'', '"']) || f.ends_with(char::is_whitespace);
    let f = if needs_quote { format!("'{}'", f.replace('\'', "''")) } else { f };
    let mut s = format!("filters:\n  and:\n    - {f}\n    - file.ext == \"md\"\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n");
    for c in cols {
        s.push_str(&format!("      - {}\n", crate::bases::yaml_str(c)));
    }
    s
}

/// The headings among `lines`: (line index, level). Fenced code holds none.
fn heading_lines(lines: &[&str]) -> Vec<(usize, usize)> {
    let level = |l: &str| {
        let t = l.trim_end();
        let n = t.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&n) && (t.len() == n || t.as_bytes()[n] == b' ') { n } else { 0 }
    };
    let mut in_fence = false;
    let mut heads = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        let t = l.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            in_fence = !in_fence;
        } else if !in_fence && level(l) > 0 {
            heads.push((i, level(l)));
        }
    }
    heads
}

/// The lines of the section under the heading that says `want`, the heading's own included.
fn section(lines: &[&str], heads: &[(usize, usize)], want: &str) -> Result<std::ops::Range<usize>, String> {
    let w = want.trim_start_matches('#').trim().to_lowercase();
    let found: Vec<&(usize, usize)> = heads.iter().filter(|(i, lv)| lines[*i].trim_end()[*lv..].trim().to_lowercase() == w).collect();
    let &&(at, lv) = match found.as_slice() {
        [one] => one,
        [] => return Err(format!("There's no heading {want:?} in this page. Read it to see its headings, or leave heading out.")),
        _ => return Err(format!("Several headings say {want:?}. Use line numbers (offset) or edit_note instead.")),
    };
    Ok(at..heads.iter().find(|(i, l)| *i > at && *l <= lv).map_or(lines.len(), |(i, _)| *i))
}

/// A task in a page: `- [ ] Call Ann 📅 2026-12-30`.
#[derive(Debug, PartialEq)]
pub struct Task {
    /// 1 is the page's first line.
    pub line: usize,
    pub done: bool,
    pub text: String,
    /// Its 📅 date, else its reminder's.
    pub due: Option<String>,
}

/// The tasks of a page, outside its front matter and code.
pub fn tasks(text: &str) -> Vec<Task> {
    let skip = crate::dbprops::split_fm(text).map_or(0, |(_, body)| text[..text.len() - body.len()].lines().count());
    let mut fence = false;
    let mut out = Vec::new();
    for (i, l) in text.lines().enumerate().skip(skip) {
        let t = l.trim_start_matches([' ', '\t', '>']);
        if t.starts_with("```") || t.starts_with("~~~") {
            fence = !fence;
            continue;
        }
        let after = t.strip_prefix(['-', '*', '+']).or_else(|| t.trim_start_matches(|c: char| c.is_ascii_digit()).strip_prefix(['.', ')']).filter(|_| t.starts_with(|c: char| c.is_ascii_digit())));
        let Some(rest) = after.filter(|r| !fence && r.starts_with(' ')).map(str::trim_start) else { continue };
        let done = rest.starts_with("[x] ") || rest.starts_with("[X] ");
        if !done && !rest.starts_with("[ ] ") {
            continue;
        }
        let text = rest[4..].trim();
        let date = |mark: char| {
            let d: String = text.split_once(mark)?.1.trim_start_matches(['\u{fe0f}', ' ']).chars().take(10).collect();
            d.parse::<jiff::civil::Date>().ok().map(|_| d)
        };
        if !text.is_empty() {
            out.push(Task { line: i + 1, done, text: text.to_string(), due: date('📅').or_else(|| date('⏰')) });
        }
    }
    out
}

/// What tells whether two copies of a file are the same: its size, its SHA-256 and its invisible
/// characters, in a line of its own.
pub fn fingerprint(b: &[u8]) -> String {
    use sha2::Digest;
    let text = String::from_utf8_lossy(b);
    let mut odd: std::collections::BTreeMap<char, (usize, Vec<usize>)> = Default::default();
    for (i, l) in text.split('\n').enumerate() {
        for c in l.chars() {
            let unseen = c != ' ' && c != '\t' && (c.is_whitespace() || c.is_control()) || matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{feff}');
            if unseen {
                let e = odd.entry(c).or_default();
                e.0 += 1;
                if e.1.last() != Some(&(i + 1)) {
                    e.1.push(i + 1);
                }
            }
        }
    }
    let list: Vec<String> = odd
        .iter()
        .map(|(c, (n, at))| {
            let lines: Vec<String> = at.iter().take(20).map(usize::to_string).collect();
            format!("U+{:04X} {n}× (line {}{})", *c as u32, lines.join(", "), if at.len() > 20 { ", …" } else { "" })
        })
        .collect();
    let end = if text.ends_with('\n') { "Ends with a new line" } else { "Doesn't end with a new line" };
    format!("[The whole file: {} bytes, SHA-256 {}. {end}. Invisible characters: {}.]\n\n", b.len(), crate::auth::hex(&sha2::Sha256::digest(b)), if list.is_empty() { "none".into() } else { list.join("; ") })
}

/// Part of a text: from line `offset` (1 is the first), or the section under `heading`, at most
/// `limit` lines and about `max` bytes, with a line in front saying which part it is. All of it, as it
/// is, when it fits and nothing else was asked.
pub fn part(text: &str, offset: Option<usize>, limit: Option<usize>, heading: Option<&str>, max: usize) -> Result<String, String> {
    if offset.is_none() && limit.is_none() && heading.is_none() && text.len() <= max {
        return Ok(text.to_string());
    }
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let heads = heading_lines(&lines);
    let range = match heading {
        Some(h) => section(&lines, &heads, h)?,
        None => 0..lines.len(),
    };
    let from = range.start + offset.unwrap_or(1).max(1) - 1;
    if from >= range.end {
        return Err(format!("There are only {} lines{}.", range.len(), if heading.is_some() { " in that section" } else { "" }));
    }
    let mut to = from;
    let mut out = String::new();
    while to < range.end && limit.is_none_or(|n| to - from < n.max(1)) && out.len() + lines[to].len() <= max {
        out.push_str(lines[to]);
        to += 1;
    }
    let mut cut = "";
    if to == from {
        // one line longer than an answer
        let mut end = max.min(lines[from].len());
        while !lines[from].is_char_boundary(end) {
            end -= 1;
        }
        out.push_str(&lines[from][..end]);
        to += 1;
        cut = " This line is longer than shown.";
    }
    let more = if to < range.end { format!(" Read on with offset {}.", to - range.start + 1) } else { String::new() };
    let mut head = format!("[Lines {}-{} of {}.{cut}{more}", from + 1, to, lines.len());
    // the way around a long page, once
    if heading.is_none() && from == 0 && to < range.end && !heads.is_empty() {
        let list: Vec<String> = heads.iter().take(60).map(|(i, lv)| format!("{} ({})", lines[*i].trim_end()[*lv..].trim(), i + 1)).collect();
        head.push_str(&format!(" Headings, with their lines: {}{}.", list.join("; "), if heads.len() > 60 { "; …" } else { "" }));
    }
    Ok(format!("{head}]\n\n{out}"))
}

/// `text` added at the end of `cur`, or at the end of the section under `heading`.
/// `sep`: "blank line", "new line" or "" (a blank line, except between two list items).
pub fn append(cur: &str, text: &str, heading: Option<&str>, sep: &str) -> Result<String, String> {
    let add = text.trim_matches('\n');
    if add.trim().is_empty() {
        return Err("text is empty.".into());
    }
    let nl = if cur.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<&str> = cur.split_inclusive('\n').collect();
    let heads = heading_lines(&lines);
    let end = match heading {
        None => lines.len(),
        Some(h) => {
            section(&lines, &heads, h)?.end
        }
    };
    // insert after the section's last non-blank line
    let mut cut = end;
    while cut > 0 && lines[cut - 1].trim().is_empty() {
        cut -= 1;
    }
    let before: String = lines[..cut].concat();
    let after: String = lines[cut..].concat();
    let mut out = before.trim_end_matches(['\n', '\r']).to_string();
    let block = add.replace("\r\n", "\n").replace('\n', nl);
    if !out.is_empty() {
        out.push_str(nl);
        // a list item right after a list item: no blank line between them
        let last = out.trim_end().lines().last().unwrap_or("").trim_start();
        let is_item = |s: &str| s.starts_with("- ") || s.starts_with("* ") || s.starts_with("+ ") || s.split_once(". ").is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        if sep == "blank line" || sep.is_empty() && !(is_item(last) && is_item(block.trim_start())) {
            out.push_str(nl);
        }
    }
    out.push_str(&block);
    out.push_str(nl);
    if !after.trim().is_empty() {
        // one blank line before what follows
        out.push_str(nl);
        out.push_str(after.trim_start_matches(['\r', '\n']));
    }
    Ok(out)
}

/// `cur` with the one occurrence of `old` replaced by `new`.
pub fn replace_once(cur: &str, old: &str, new: &str) -> Result<String, String> {
    if old.is_empty() {
        return Err("old_text is empty. To add text, use append_to_note.".into());
    }
    // the model writes \n; a page saved on Windows may have \r\n
    let (old, new) = if cur.contains("\r\n") && !old.contains("\r\n") { (old.replace('\n', "\r\n"), new.replace('\n', "\r\n")) } else { (old.to_string(), new.to_string()) };
    match cur.matches(old.as_str()).count() {
        1 => Ok(cur.replacen(old.as_str(), &new, 1)),
        0 => Err("old_text isn't in the page. Read it again and copy the text exactly, including spaces and line breaks.".into()),
        n => Err(format!("old_text appears {n} times. Include more of the text around it so it's unique.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_tasks() {
        let got = tasks("---\na:\n  - [ ] no\n---\n- [ ] Call 📅 2026-12-30 ⏰ 2026-12-29 09:00\n  1. [x] Done\n> * [ ] Quoted ⏰ 2026-12-28\n```\n- [ ] code\n```\n- [ ]\n- [link](x)\n| [ ] a |\n- [ ] Odd 📅 soon\n");
        let t = |line, done, text: &str, due: Option<&str>| Task { line, done, text: text.into(), due: due.map(Into::into) };
        assert_eq!(got, [t(5, false, "Call 📅 2026-12-30 ⏰ 2026-12-29 09:00", Some("2026-12-30")), t(6, true, "Done", None), t(7, false, "Quoted ⏰ 2026-12-28", Some("2026-12-28")), t(14, false, "Odd 📅 soon", None)]);
    }

    #[test]
    fn parts_of_a_page() {
        let page = "Intro\n# One\na\n## Sub\nb\n# Two\nc\n";
        let p = |o, l, h, m| part(page, o, l, h, m);
        assert_eq!(p(None, None, None, 100).unwrap(), page);
        assert_eq!(p(None, None, Some("one"), 100).unwrap(), "[Lines 2-5 of 7.]\n\n# One\na\n## Sub\nb\n");
        assert_eq!(p(Some(3), None, Some("One"), 100).unwrap(), "[Lines 4-5 of 7.]\n\n## Sub\nb\n");
        assert_eq!(p(Some(6), Some(1), None, 100).unwrap(), "[Lines 6-6 of 7. Read on with offset 7.]\n\n# Two\n");
        assert_eq!(p(None, None, None, 14).unwrap(), "[Lines 1-3 of 7. Read on with offset 4. Headings, with their lines: One (2); Sub (4); Two (6).]\n\nIntro\n# One\na\n");
        assert_eq!(part("æøå", None, None, None, 3).unwrap(), "[Lines 1-1 of 1. This line is longer than shown.]\n\næ");
        assert!(p(Some(9), None, None, 100).is_err() && p(None, None, Some("Three"), 100).is_err());
    }

    #[test]
    fn heading_renames() {
        let page = "---\ntitle: x\n---\n# Plan\n\n## Who to call\n\n```\n# not a heading\n```\n## Budget ##\n";
        assert_eq!(renamed_heading(page, &page.replace("Who to call", "Contacts")), Some(("Who to call".into(), "Contacts".into())));
        assert_eq!(renamed_heading(page, &page.replace("## Budget ##", "## **Money**")), Some(("Budget".into(), "Money".into())));
        // not a rename: text edits, case only, a heading added, two changed, code
        assert_eq!(renamed_heading(page, &page.replace("title: x", "title: y")), None);
        assert_eq!(renamed_heading(page, &page.replace("Who to call", "who to call")), None);
        assert_eq!(renamed_heading(page, &format!("{page}## New\n")), None);
        assert_eq!(renamed_heading(page, &page.replace("Plan", "P").replace("Budget", "B")), None);
        assert_eq!(renamed_heading(page, &page.replace("# not a heading", "# changed")), None);
        // another heading still has the old name: links to it stay right
        assert_eq!(renamed_heading("## A\n## A\n", "## A\n## B\n"), None);
    }


    #[test]
    fn templates_fill_in() {
        let f = |t: &str| fill_template(t, "Dune", "2026-12-12", "09:05");
        assert_eq!(f("# {{title}}\nRead {{ date }} at {{TIME}}"), "# Dune\nRead 2026-12-12 at 09:05");
        assert_eq!(f("{{other}} {{title"), "{{other}} {{title");
        assert_eq!(f("{{}}{{title}}}"), "{{}}Dune}");
    }


    #[test]
    fn props_join_the_front_matter() {
        let p = |k: &str, v: &str| (k.to_string(), v.to_string());
        let props = [p("status", "Planned"), p("tags", "[book]")];
        assert_eq!(with_props("Text\n", &props), "---\nstatus: Planned\ntags: [book]\n---\nText\n");
        assert_eq!(with_props("---\nstatus: Done\nauthor:\n---\nText\n", &props), "---\ntags: [book]\nstatus: Done\nauthor:\n---\nText\n");
        assert_eq!(with_props("---\nstatus: x\ntags: [a]\n---\n", &props), "---\nstatus: x\ntags: [a]\n---\n");
        assert_eq!(with_props("---\r\na: 1\r\n---\r\nT", &[p("b", "2")]), "---\r\nb: 2\na: 1\r\n---\r\nT");
        // no closing line: not front matter
        assert_eq!(with_props("---\nnot closed\n", &[p("b", "2")]), "---\nb: 2\n---\n---\nnot closed\n");
        assert_eq!(with_props("T", &[]), "T");
    }


    #[test]
    fn new_databases() {
        let t = db_text("Reading/Books", &["status".into(), "read on".into(), "yes".into()]);
        assert_eq!(
            t,
            "filters:\n  and:\n    - file.inFolder(\"Reading/Books\")\n    - file.ext == \"md\"\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n      - status\n      - read on\n      - \"yes\"\n"
        );
        assert!(db_text("A: b", &[]).contains("- 'file.inFolder(\"A: b\")'"));
        // the base it makes lists the folder's pages, and needs nothing of a new one
        assert!(crate::bases::new_note_props(&t).is_empty());
    }


    #[test]
    fn appends() {
        assert_eq!(append("a\n", "b", None, "").unwrap(), "a\n\nb\n");
        assert_eq!(append("", "b", None, "").unwrap(), "b\n");
        assert_eq!(append("- x\n", "- y", None, "").unwrap(), "- x\n- y\n");
        let page = "# Top\n\n## Todo\n- a\n\n## Done\n- z\n";
        assert_eq!(append(page, "- b", Some("Todo"), "").unwrap(), "# Top\n\n## Todo\n- a\n- b\n\n## Done\n- z\n");
        assert_eq!(append(page, "- y", Some("## done"), "").unwrap(), "# Top\n\n## Todo\n- a\n\n## Done\n- z\n- y\n");
        // a subsection belongs to its section
        assert_eq!(append("## A\nx\n### A1\ny\n## B\n", "z", Some("A"), "").unwrap(), "## A\nx\n### A1\ny\n\nz\n\n## B\n");
        assert!(append(page, "x", Some("Nope"), "").is_err());
        // a # line in code isn't a heading
        assert_eq!(append("## A\n```\n# no\n```\n## B\n", "z", Some("A"), "").unwrap(), "## A\n```\n# no\n```\n\nz\n\n## B\n");
        assert_eq!(append("a\r\n", "b\nc", None, "").unwrap(), "a\r\n\r\nb\r\nc\r\n");
        assert!(append("a", "  \n", None, "").is_err());
    }


    #[test]
    fn replaces() {
        assert_eq!(replace_once("one two three", "two", "2").unwrap(), "one 2 three");
        assert!(replace_once("a a", "a", "b").unwrap_err().contains("2 times"));
        assert!(replace_once("a", "z", "b").is_err());
        assert!(replace_once("a", "", "b").is_err());
        assert_eq!(replace_once("x\r\ny\r\n", "x\ny", "q\nr").unwrap(), "q\r\nr\r\n");
    }
}
