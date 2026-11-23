//! `burrow migrate`: one-off, opt-in changes to the notes folder.
//!
//! Runs offline against the folder (no server needed), so it works inside the
//! `FROM scratch` Docker image:
//!
//!   burrow migrate                          list migrations
//!   burrow migrate <name> [--dir <notes>]   dry run: show what would change
//!   burrow migrate <name> --apply           change files, backing up originals
//!
//! Originals go to `<notes>/.burrow/migrations/<unix time>-<name>/<path>`.
//! Every migration is idempotent: running it again changes nothing.

use std::{
    env, fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::notes::atomic_write;

struct Migration {
    name: &'static str,
    about: &'static str,
    /// Returns the new file content, or None when the file needs no change.
    apply: fn(&str) -> Option<String>,
}

const MIGRATIONS: &[Migration] = &[
    Migration {
        name: "dashboard-block",
        about: "Replace an earlier app's `<!-- finance-dashboard -->` marker (and any generated dashboard \
                saved in the file) with a live ```dashboard finance block.",
        apply: dashboard_block,
    },
    Migration {
        name: "finance-formulas",
        about: "Turn the finance dashboard's Monthly budget and ASK deposits sections into formula tables \
                after the ```dashboard finance block, and add -budget -ask to the block.",
        apply: finance_formulas,
    },
];

const FIN_MARKER: &str = "<!-- finance-dashboard -->";
const FIN_START: &str = "<!-- finance-dashboard:start";
const FIN_END: &str = "<!-- finance-dashboard:end -->";

fn dashboard_block(text: &str) -> Option<String> {
    if !text.contains("finance-dashboard") {
        return None;
    }
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    // A dashboard the plugin generated but never stripped: collapse it back to the marker.
    let mut t = text.to_string();
    while let Some(s) = t.find(FIN_START) {
        let Some(e) = t[s..].find(FIN_END) else { break };
        t.replace_range(s..s + e + FIN_END.len(), FIN_MARKER);
    }
    // Replace each marker line with the fenced block, keeping its indentation.
    let mut out = String::with_capacity(t.len() + 32);
    for line in t.split_inclusive('\n') {
        let body = line.trim_end_matches(['\n', '\r']);
        if body.trim() == FIN_MARKER {
            let indent = &body[..body.len() - body.trim_start().len()];
            let end = &line[body.len()..];
            out.push_str(&format!("{indent}```dashboard finance{eol}{indent}```{end}"));
        } else {
            out.push_str(line);
        }
    }
    (out != text).then_some(out)
}

// ---------------------------------------------------------------- finance-formulas
//
// The dashboard's Monthly budget and ASK deposits sections become ordinary page tables whose
// formulas (web/formulas.js) read the Data tables by heading, and the dashboard block gets
// `-budget -ask` so it stops generating them. The text is fixed: table shapes (expense rows,
// ASK years) and column letters come from the Data tables, every number is a formula.

/// The page's tables the way the dashboard reads them (`_sections` / `_table` in
/// web/dashboard-finance.js): heading text -> rows of cells, header first. A later heading with
/// the same text replaces an earlier one; fenced code is skipped.
struct Page {
    tables: Vec<(String, Vec<Vec<String>>)>,
    /// every heading's text, lowercased: formula references need a name used once
    headings: Vec<String>,
}

fn heading_text(line: &str) -> Option<&str> {
    let hashes = line.len() - line.trim_start_matches('#').len();
    let rest = &line[hashes..];
    ((1..=6).contains(&hashes) && rest.starts_with(char::is_whitespace)).then(|| rest.trim())
}

fn read_page(text: &str) -> Page {
    let mut tables: Vec<(String, Vec<String>)> = Vec::new();
    let mut headings = Vec::new();
    let (mut cur, mut fenced) = (None::<usize>, false);
    for line in text.split('\n') {
        let t = line.trim();
        if t.starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            continue;
        }
        if let Some(h) = heading_text(line) {
            headings.push(h.to_lowercase());
            tables.retain(|(n, _)| n != h);
            tables.push((h.to_string(), Vec::new()));
            cur = Some(tables.len() - 1);
            continue;
        }
        if let (Some(i), true) = (cur, t.starts_with('|')) {
            tables[i].1.push(t.to_string());
        }
    }
    let sep = |c: &str| {
        let d = c.strip_prefix(':').unwrap_or(c);
        let d = d.strip_suffix(':').unwrap_or(d);
        !d.is_empty() && d.chars().all(|ch| ch == '-')
    };
    let tables = tables
        .into_iter()
        .map(|(name, lines)| {
            let rows = lines
                .iter()
                .map(|l| {
                    let l = l.strip_prefix('|').unwrap_or(l);
                    let l = l.strip_suffix('|').unwrap_or(l);
                    l.split('|').map(|c| c.trim().to_string()).collect::<Vec<_>>()
                })
                .filter(|r| !r.iter().all(|c| sep(c)))
                .collect();
            (name, rows)
        })
        .collect();
    Page { tables, headings }
}

/// A Data table the formulas can reference: its heading is used once on the page.
struct Tbl<'a> {
    sheet: String,
    rows: &'a [Vec<String>],
}

impl Tbl<'_> {
    /// `Sheet!C:C` for the column with this header
    fn col(&self, header: &str) -> Option<String> {
        let i = self.rows.first()?.iter().position(|h| h == header)?;
        let c = col_name(i);
        Some(format!("{}!{c}:{c}", self.sheet))
    }
    fn letter(&self, header: &str) -> Option<String> {
        self.rows.first()?.iter().position(|h| h == header).map(col_name)
    }
    fn cell(&self, header: &str, row: usize) -> Option<String> {
        Some(format!("{}!{}{}", self.sheet, self.letter(header)?, row))
    }
    fn data(&self) -> &[Vec<String>] {
        self.rows.get(1..).unwrap_or(&[])
    }
    fn get<'b>(&'b self, row: &'b [String], header: &str) -> &'b str {
        let i = self.rows[0].iter().position(|h| h == header);
        i.and_then(|i| row.get(i)).map_or("", String::as_str)
    }
}

fn col_name(mut i: usize) -> String {
    let mut s = Vec::new();
    i += 1;
    while i > 0 {
        let m = (i - 1) % 26;
        s.push(b'A' + m as u8);
        i = (i - m - 1) / 26;
    }
    s.reverse();
    String::from_utf8(s).unwrap()
}

/// How a formula names a table: `Salary`, or `'ASK deposits'` when the name has spaces.
fn sheet_name(name: &str) -> String {
    let mut ch = name.chars();
    let plain = ch.next().is_some_and(|c| c.is_alphabetic() || c == '_')
        && ch.all(|c| c.is_alphanumeric() || c == '_' || c == '.');
    if plain { name.to_string() } else { format!("'{}'", name.replace('\'', "''")) }
}

#[derive(PartialEq)]
enum Use {
    Absent,
    Ok,
    /// the heading appears more than once: a formula can't tell which one is meant
    Ambiguous,
}

fn table<'a>(page: &'a Page, name: &str) -> (Use, Option<Tbl<'a>>) {
    let n = page.headings.iter().filter(|h| **h == name.to_lowercase()).count();
    match page.tables.iter().find(|(h, _)| h == name) {
        Some(_) if n > 1 => (Use::Ambiguous, None),
        Some((_, rows)) if !rows.is_empty() => (Use::Ok, Some(Tbl { sheet: sheet_name(name), rows })),
        _ => (Use::Absent, None),
    }
}

const BUDGET_HEADINGS: &[&str] =
    &["Monthly budget", "Budget assumptions", "Budget inputs", "Payslip", "Budget expenses", "Available to save"];
const ASK_HEADING: &str = "ASK room";

/// JavaScript's Number() for a Year cell, then the dashboard's `truthy` and `int()`.
fn year_of(cell: &str) -> Option<i64> {
    let t = cell.trim();
    let n: f64 = if t.is_empty() { 0.0 } else { t.parse().ok()? };
    (n != 0.0 && n.is_finite()).then_some(n.trunc() as i64)
}

fn row(cells: &[&str]) -> String {
    format!("| {} |", cells.join(" | "))
}

fn table_md(head: &[&str], rows: &[Vec<String>]) -> Vec<String> {
    let mut out = vec![row(head), row(&vec!["---"; head.len()])];
    for r in rows {
        out.push(row(&r.iter().map(String::as_str).collect::<Vec<_>>()));
    }
    out
}

/// A table with column number formats (web/md.js): `<!-- burrow:format B=kr:0 C=%:1 -->` right
/// above it. Amounts show like the dashboard's `fmt()` (whole kroner, `48.000 kr`), rates like its
/// `pct()` (one decimal, `34,0 %`); only the display changes, the values stay exact.
fn with_format(spec: &str, table: Vec<String>) -> Vec<String> {
    let mut out = vec![format!("<!-- burrow:format {spec} -->")];
    out.extend(table);
    out
}

/// A Pay setting looked up by the label in column A of row `r`.
fn pay(pay: &Option<(String, String)>, r: usize, rate: bool) -> String {
    match pay {
        Some((k, v)) if rate => format!("=LET(x,XLOOKUP(A{r},{k},{v},0),IF(x>1,x%,x))"),
        Some((k, v)) => format!("=XLOOKUP(A{r},{k},{v},0)"),
        None if rate => "0 %".into(),
        None => "0".into(),
    }
}

fn budget_md(page: &Page) -> Option<Vec<String>> {
    let (su, salary) = table(page, "Salary");
    let (eu, expenses) = table(page, "Expenses");
    let (salary, expenses) = (salary?, expenses?);
    let (s_from, s_gross) = (salary.col("From")?, salary.col("Gross / month")?);
    expenses.letter("Expense")?;
    expenses.letter("Amount")?;
    let (pu, pay_t) = table(page, "Pay");
    let (fu, pf_t) = table(page, "Personfradrag");
    if [su, eu, pu, fu].contains(&Use::Ambiguous) {
        return None;
    }
    let pay_cols = pay_t.as_ref().and_then(|p| Some((p.col("Setting")?, p.col("Value")?)));
    let s = |x: &str| x.to_string();

    let mut out = vec![
        s("## Monthly budget"),
        s(""),
        s("Formulas that read the Data tables below: the Salary row in effect this month, Pay, \
           Personfradrag and Expenses. Click a number to see its formula or change it. As in the \
           dashboard, a rate above 1 without a % sign is a percentage (12 is 12 %). When you add an \
           expense, also add a row at the end of Budget expenses (+ Row in its last expense row \
           fills the formulas down)."),
        s(""),
        s("### Budget assumptions"),
        s(""),
    ];
    out.extend(table_md(
        &["Assumption", "Value"],
        &[
            vec![s("Employer pension % until a Salary row sets one"), s("10 %")],
            vec![s("Own pension % until a Salary row sets one"), s("5 %")],
        ],
    ));

    // the Salary row in effect: the latest From on or before the budget month with a gross;
    // a blank pension % takes the latest earlier row's, else the assumption
    let pension = |header: &str, default: &str| match salary.col(header) {
        Some(c) => format!(
            "=LET(x,XLOOKUP(MAXIFS({s_from},{s_from},\"<=\"&B3,{s_gross},\"<>\",{c},\"<>\"),{s_from},{c},{default}),IF(x>1,x%,x))"
        ),
        None => format!("={default}"),
    };
    // none started yet: the dashboard takes the row in effect at the latest Balances date
    let (bu, bal_t) = table(page, "Balances");
    if bu == Use::Ambiguous {
        return None;
    }
    let from = format!("MAXIFS({s_from},{s_from},\"<=\"&B2,{s_gross},\"<>\")");
    let from = match bal_t.as_ref().and_then(|b| b.col("Date")) {
        Some(d) => format!(
            "=LET(d,{from},IF(d=0,MAXIFS({s_from},{s_from},\"<=\"&MAXIFS({d},{d},\"<>\"),{s_gross},\"<>\"),d))"
        ),
        None => format!("={from}"),
    };
    let pf = match pf_t.as_ref().and_then(|p| Some((p.col("From")?, p.col("Per month")?))) {
        Some((f, v)) => format!(
            "=XLOOKUP(MAXIFS({f},{f},\"<=\"&B2,{v},\"<>\"),{f},{v},XLOOKUP(MINIFS({f},{v},\"<>\"),{f},{v},0))"
        ),
        None => s("0"),
    };
    out.extend([s(""), s("### Budget inputs"), s("")]);
    out.extend(table_md(
        &["Input", "Value"],
        &[
            vec![s("Budget month"), s("=TODAY()")],
            vec![s("Salary from"), from],
            vec![s("Gross / month"), format!("=XLOOKUP(B3,{s_from},{s_gross})")],
            vec![s("Employer pension %"), pension("Employer pension %", "'Budget assumptions'!B2")],
            vec![s("Own pension %"), pension("Own pension %", "'Budget assumptions'!B3")],
            vec![s("Personfradrag"), pf],
            vec![s("Taxable benefits (phone, insurance)"), pay(&pay_cols, 8, false)],
        ],
    ));

    // like a payslip; Amount is signed, so Net is the column's sum
    let neg = |f: String| f.strip_prefix('=').map_or(format!("-{f}"), |x| format!("=-{x}"));
    out.extend([s(""), s("### Payslip"), s("")]);
    out.extend(with_format("B=%:1 C=kr:0 D=kr:0", table_md(
        &["Line", "Rate", "Of", "Amount"],
        &[
            vec![s("Gross salary"), s(""), s(""), s("='Budget inputs'!B4")],
            vec![s("Own pension"), s("='Budget inputs'!B6"), s("=D2"), s("=-B3*C3")],
            vec![s("Bededagskompensation"), pay(&pay_cols, 4, true), s("=D2*(1+'Budget inputs'!B5)"), s("=B4*C4")],
            vec![s("ATP (employee, per month)"), s(""), s(""), neg(pay(&pay_cols, 5, false))],
            vec![s("AM-bidrag"), pay(&pay_cols, 6, true), s("=D2+'Budget inputs'!B8+D4+D3+D5"), s("=-INT(B6*C6)")],
            vec![s("A-skat"), pay(&pay_cols, 7, true), s("=MAX(0,C6+D6-'Budget inputs'!B7)"), s("=-INT(B7*C7)")],
            vec![s("Canteen (per month)"), s(""), s(""), neg(pay(&pay_cols, 8, false))],
            vec![s("Staff association (per month)"), s(""), s(""), neg(pay(&pay_cols, 9, false))],
            vec![s("**Net to your account**"), s(""), s(""), s("=SUM(D2:D9)")],
        ],
    )));

    // one row per Expenses row (fill down for new ones), then the totals
    let found = |word: &str, cell: &str| format!("ISNUMBER(SEARCH(\"{word}\",{cell}))");
    let any = |words: &[&str], cell: &str| {
        format!("OR({})", words.iter().map(|w| found(w, cell)).collect::<Vec<_>>().join(","))
    };
    let n = expenses.data().len();
    let mut rows = Vec::new();
    for i in 0..n {
        let r = i + 2;
        let c = format!("C{r}");
        rows.push(vec![
            format!("={}", expenses.cell("Expense", r)?),
            format!("={}", expenses.cell("Amount", r)?),
            match expenses.cell("Frequency", r) {
                Some(f) => format!("=IF({f}=\"\",\"Monthly\",{f})"),
                None => s("Monthly"),
            },
            format!(
                "=IF({},3,IF({},6,IF({},12,1)))",
                any(&["kvart", "quart"], &c),
                any(&["halv", "semi"], &c),
                any(&["år", "year", "annual"], &c)
            ),
            format!("=IFERROR(B{r}/D{r},\"–\")"),
            format!("=IFERROR((E{r}/Payslip!$D$10*100)%,\"–\")"),
            match expenses.cell("Type", r) {
                Some(t) => format!("=IF({},\"yes\",\"no\")", any(&["sav", "spar"], &t)),
                None => s("no"),
            },
        ]);
    }
    let (te, ts) = (n + 2, n + 3);
    rows.push(vec![
        s("**Total expenses**"), s(""), s(""), s(""),
        s("=SUMIF(G:G,\"no\",E:E)"), format!("=IFERROR((E{te}/Payslip!$D$10*100)%,\"–\")"), s(""),
    ]);
    rows.push(vec![
        s("**Total savings**"), s(""), s(""), s(""),
        s("=SUMIF(G:G,\"yes\",E:E)"), format!("=IFERROR((E{ts}/Payslip!$D$10*100)%,\"–\")"), s(""),
    ]);
    out.extend([s(""), s("### Budget expenses"), s("")]);
    out.extend(with_format(
        "B=kr:0 E=kr:0 F=%:1",
        table_md(&["Expense", "Amount", "Frequency", "Months", "Per month", "% of net", "Saving"], &rows),
    ));

    // the account the dashboard's projection pays the unallocated money into
    let into = table(page, "Accounts").1.and_then(|a| {
        a.data().iter().find(|r| !a.get(r, "Account").is_empty() && a.get(r, "Monthly deposit").to_lowercase().contains("budget"))
            .map(|r| a.get(r, "Account").replace('|', "\\|"))
    });
    let mut rows = vec![
        vec![s("Net to your account"), s("=Payslip!D10")],
        vec![s("− Expenses"), format!("=-'Budget expenses'!E{te}")],
        vec![s("**= Available to save**"), s("=B2+B3")],
        vec![s("of which already saved"), format!("='Budget expenses'!E{ts}")],
        vec![into.as_ref().map_or(s("**Still unallocated**"), |a| format!("**Still unallocated → {a}**")), s("=B4-B5")],
        vec![s("Available to save per year"), s("=B4*12")],
        vec![s("Already saved per year"), s("=B5*12")],
    ];
    if let Some(a) = &into {
        rows.push(vec![format!("Into {a} each month in the projection"), s("=MAX(0,B6)")]);
    }
    out.extend([s(""), s("### Available to save"), s("")]);
    out.extend(with_format("B=kr:0", table_md(&["Per month", "Amount"], &rows)));
    Some(out)
}

fn ask_md(page: &Page) -> Option<Vec<String>> {
    let (au, ask) = table(page, "ASK deposits");
    let ask = ask?;
    ask.letter("Year")?;
    let mut years: Vec<i64> = ask.data().iter().filter_map(|r| year_of(ask.get(r, "Year"))).collect();
    years.sort();
    if years.is_empty() {
        return None;
    }
    let (bu, bal) = table(page, "Balances");
    let (cu, acc) = table(page, "Accounts");
    if [au, bu, cu].contains(&Use::Ambiguous) {
        return None;
    }
    let year_col = ask.col("Year")?;
    // Net deposited and Limit as written; "–" for a blank cell, like the dashboard
    let look = |header: &str, r: usize| match ask.col(header) {
        Some(c) => format!("=LET(x,XLOOKUP(A{r},{year_col},{c},\"\"),IF(x=\"\",\"–\",x))"),
        None => "–".to_string(),
    };
    // the ASK account: the first account whose monthly deposit says ASK, by its Balances column
    let ask_name = acc.as_ref().and_then(|a| {
        a.data().iter().find(|r| !a.get(r, "Account").is_empty() && a.get(r, "Monthly deposit").to_lowercase().contains("ask"))
            .map(|r| a.get(r, "Account").to_string())
    });
    let value_cols = bal.as_ref().zip(ask_name).and_then(|(b, n)| Some((b.col("Date")?, b.col(&n)?)));
    let rows: Vec<Vec<String>> = years
        .iter()
        .enumerate()
        .map(|(i, y)| {
            let r = i + 2;
            vec![
                y.to_string(),
                look("Deposited", r),
                look("Limit", r),
                match &value_cols {
                    Some((d, v)) => format!(
                        "=XLOOKUP(MAXIFS({d},{d},\">=\"&DATE(A{r},1,1),{d},\"<=\"&DATE(A{r},12,31),{v},\"<>\"),{d},{v},\"–\")"
                    ),
                    None => "–".to_string(),
                },
                format!("=IF(OR(C{r}=\"–\",D{r}=\"–\"),\"–\",MAX(0,C{r}-D{r}))"),
            ]
        })
        .collect();
    let mut out = vec![
        format!("## {ASK_HEADING}"),
        String::new(),
        "Room left = limit − the ASK account's latest recorded value that year. Returns count towards \
         the limit, so once the account is worth more than the limit you can't deposit more until the \
         limit rises above the value. For a new year, add a row: type the year and fill the formulas down."
            .to_string(),
        String::new(),
    ];
    out.extend(with_format(
        "B=kr:0 C=kr:0 D=kr:0 E=kr:0",
        table_md(&["Year", "Net deposited", "Limit", "ASK value (latest record)", "Room left"], &rows),
    ));
    Some(out)
}

fn finance_formulas(text: &str) -> Option<String> {
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    // every ```dashboard finance block: (opening line, closing line, has -budget, has -ask)
    let mut blocks = Vec::new();
    let mut inside: Option<(usize, usize, bool)> = None; // (opening line, fence length, is finance)
    for (i, line) in lines.iter().enumerate() {
        let t = line.trim();
        let ticks = t.len() - t.trim_start_matches('`').len();
        match inside {
            None if ticks >= 3 => {
                let mut w = t[ticks..].split_whitespace();
                inside = Some((i, ticks, w.next() == Some("dashboard") && w.next() == Some("finance")));
            }
            Some((o, f, fin)) if ticks >= f && t.len() == ticks => {
                if fin {
                    let flags: Vec<String> = lines[o].split_whitespace().skip(2).map(str::to_lowercase).collect();
                    blocks.push((o, i, flags.iter().any(|x| x == "-budget"), flags.iter().any(|x| x == "-ask")));
                }
                inside = None;
            }
            _ => {}
        }
    }
    let &(_, close, has_budget, has_ask) = blocks.first()?;
    let page = read_page(text);
    let free = |names: &[&str]| names.iter().all(|n| !page.headings.contains(&n.to_lowercase()));
    let budget = (!has_budget && free(BUDGET_HEADINGS)).then(|| budget_md(&page)).flatten();
    let ask = (!has_ask && free(&[ASK_HEADING])).then(|| ask_md(&page)).flatten();
    if budget.is_none() && ask.is_none() {
        return None;
    }
    let add: String = [(budget.is_some(), " -budget"), (ask.is_some(), " -ask")]
        .iter()
        .filter(|(on, _)| *on)
        .map(|(_, f)| *f)
        .collect();
    let first = lines[blocks[0].0];
    let indent = &first[..first.len() - first.trim_start().len()];
    let mut out = String::with_capacity(text.len() * 2);
    for (i, line) in lines.iter().enumerate() {
        if blocks.iter().any(|b| b.0 == i) {
            let body = line.trim_end_matches(['\n', '\r']);
            out.push_str(body.trim_end());
            out.push_str(&add);
            out.push_str(&line[body.trim_end().len()..]);
        } else {
            out.push_str(line);
        }
        if i == close {
            if !line.ends_with('\n') {
                out.push_str(eol);
            }
            let parts: Vec<String> = [budget.as_ref(), ask.as_ref()]
                .into_iter()
                .flatten()
                .map(|p| {
                    p.iter()
                        .map(|l| if l.is_empty() { String::new() } else { format!("{indent}{l}") })
                        .collect::<Vec<_>>()
                        .join(eol)
                })
                .collect();
            out.push_str(eol);
            out.push_str(&parts.join(&format!("{eol}{eol}")));
            let rest = lines[i + 1..].concat();
            if line.ends_with('\n') {
                out.push_str(eol);
                if !rest.is_empty() && !rest.trim_start_matches([' ', '\t']).starts_with(['\n', '\r']) {
                    out.push_str(eol);
                }
            }
        }
    }
    Some(out)
}

fn notes_dir(arg: Option<&str>) -> PathBuf {
    let d = arg
        .map(str::to_string)
        .or_else(|| env::var("BURROW_NOTES_DIR").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "./notes".into());
    PathBuf::from(d)
}

/// Every visible `.md` file under `root` (dot-entries and symlinks skipped), sorted.
fn markdown_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name();
            if name.to_string_lossy().starts_with('.') {
                continue;
            }
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push(e.path());
            } else if ft.is_file() && name.to_string_lossy().ends_with(".md") {
                out.push(e.path());
            }
        }
    }
    out.sort();
    out
}

/// Changed lines only, for the dry-run report.
fn show_changes(old: &str, new: &str) {
    let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
    let pre = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let suf = a[pre..].iter().rev().zip(b[pre..].iter().rev()).take_while(|(x, y)| x == y).count();
    for l in &a[pre..a.len() - suf] {
        println!("    - {l}");
    }
    for l in &b[pre..b.len() - suf] {
        println!("    + {l}");
    }
}

fn usage() -> i32 {
    println!("usage: burrow migrate <name> [--apply] [--dir <notes folder>]\n\nmigrations:");
    for m in MIGRATIONS {
        println!("  {:<18} {}", m.name, m.about);
    }
    println!("\nWithout --apply nothing is written. The folder defaults to $BURROW_NOTES_DIR, then ./notes.");
    0
}

/// Entry point for `burrow migrate …`; `args` excludes the program name and "migrate".
pub fn run(args: &[String]) -> i32 {
    let mut name = None;
    let mut apply = false;
    let mut dir = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--apply" => apply = true,
            "--dir" => dir = it.next().map(String::as_str),
            "-h" | "--help" | "list" => return usage(),
            s if s.starts_with('-') => {
                eprintln!("unknown option {s}");
                return 2;
            }
            s => name = Some(s),
        }
    }
    let Some(name) = name else { return usage() };
    let Some(m) = MIGRATIONS.iter().find(|m| m.name == name) else {
        eprintln!("no migration called {name:?}; run `burrow migrate` to list them");
        return 2;
    };
    let root = notes_dir(dir);
    if !root.is_dir() {
        eprintln!("notes folder {} not found", root.display());
        return 2;
    }
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let backup = root.join(".burrow/migrations").join(format!("{stamp}-{}", m.name));
    let files = markdown_files(&root);
    let mut changed = 0;
    for path in &files {
        let Ok(old) = fs::read_to_string(path) else { continue };
        let Some(new) = (m.apply)(&old) else { continue };
        changed += 1;
        let rel = path.strip_prefix(&root).unwrap_or(path);
        println!("{} {}", if apply { "changed" } else { "would change" }, rel.display());
        show_changes(&old, &new);
        if apply {
            let saved = backup.join(rel);
            let res = saved
                .parent()
                .map_or(Ok(()), fs::create_dir_all)
                .and_then(|_| fs::write(&saved, &old))
                .and_then(|_| atomic_write(path, new.as_bytes()));
            if let Err(e) = res {
                eprintln!("  failed: {e} (file left unchanged)");
                return 1;
            }
        }
    }
    println!(
        "\n{} of {} notes {}.{}",
        changed,
        files.len(),
        if apply { "changed" } else { "would change" },
        match (apply, changed) {
            (_, 0) => " Nothing to do.".to_string(),
            (true, _) => format!(" Originals saved in {}", backup.display()),
            (false, _) => format!(" Run again with --apply to write: burrow migrate {} --apply", m.name),
        }
    );
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_becomes_block_and_is_idempotent() {
        let src = "# Money\n\n<!-- finance-dashboard -->\n\n## Data\n";
        let out = dashboard_block(src).unwrap();
        assert_eq!(out, "# Money\n\n```dashboard finance\n```\n\n## Data\n");
        assert_eq!(dashboard_block(&out), None);
    }

    #[test]
    fn keeps_crlf_indent_and_missing_final_newline() {
        assert_eq!(dashboard_block("a\r\n  <!-- finance-dashboard -->").unwrap(), "a\r\n  ```dashboard finance\r\n  ```");
    }

    #[test]
    fn collapses_a_saved_generated_dashboard() {
        let src = "x\n<!-- finance-dashboard:start (generated) -->\n\n| a |\n\n<!-- finance-dashboard:end -->\ny\n";
        assert_eq!(dashboard_block(src).unwrap(), "x\n```dashboard finance\n```\ny\n");
    }

    // tests/finance-formulas.test.mjs evaluates the migrated fixture's formulas against the
    // dashboard; this keeps the fixture equal to what the migration writes. After changing the
    // generator, regenerate it: copy the input to an empty folder, run
    // `burrow migrate finance-formulas --dir <folder> --apply` and copy the result back.
    const FIN_IN: &str = include_str!("../tests/fixtures/finance-formulas.md");
    const FIN_OUT: &str = include_str!("../tests/fixtures/finance-formulas.migrated.md");

    #[test]
    fn finance_formulas_matches_fixture_and_is_idempotent() {
        assert_eq!(finance_formulas(FIN_IN).as_deref(), Some(FIN_OUT));
        assert_eq!(finance_formulas(FIN_OUT), None);
    }

    const MINI: &str = "# M\n\n```dashboard finance\n```\n\n## Data\n\n### Salary\n\n| From | Gross / month |\n| --- | --- |\n\
                        | 2025-01 | 40.000 |\n\n### Expenses\n\n| Expense | Amount |\n| --- | --- |\n| Rent | 9.000 |\n\n\
                        ### ASK deposits\n\n| Year | Deposited | Limit |\n| --- | --- | --- |\n| 2026 | 1 | 2 |\n| 2025 | 3 | 4 |\n";

    #[test]
    fn finance_formulas_layout() {
        let out = finance_formulas(MINI).unwrap();
        assert!(out.starts_with("# M\n\n```dashboard finance -budget -ask\n```\n\n## Monthly budget\n\n"));
        assert!(out.ends_with("| 2026 | 1 | 2 |\n| 2025 | 3 | 4 |\n"));
        // inserted before ## Data, with a blank line
        assert!(out.contains("|\n\n## Data\n"));
        // one expense row, totals below it; columns the Data tables don't have become literals
        assert!(out.contains("| =Expenses!A2 | =Expenses!B2 | Monthly | "));
        assert!(out.contains("| no |\n| **Total expenses** |"));
        assert!(out.contains("| Employer pension % | ='Budget assumptions'!B2 |"));
        assert!(out.contains("| Personfradrag | 0 |"));
        assert!(out.contains("| Bededagskompensation | 0 % |"));
        // ASK years sorted; no Balances or ASK account: no value
        let ask = &out[out.find("## ASK room").unwrap()..];
        assert!(ask.find("| 2025 |").unwrap() < ask.find("| 2026 |").unwrap());
        assert!(ask.contains("| – | =IF(OR(C2=\"–\",D2=\"–\"),\"–\",MAX(0,C2-D2)) |"));
        // column formats right above the tables: amounts in whole kroner, rates with one decimal
        assert!(out.contains("### Payslip\n\n<!-- burrow:format B=%:1 C=kr:0 D=kr:0 -->\n| Line | Rate | Of | Amount |\n"));
        assert!(out.contains("### Budget expenses\n\n<!-- burrow:format B=kr:0 E=kr:0 F=%:1 -->\n| Expense |"));
        assert!(out.contains("### Available to save\n\n<!-- burrow:format B=kr:0 -->\n| Per month | Amount |"));
        assert!(out.contains("<!-- burrow:format B=kr:0 C=kr:0 D=kr:0 E=kr:0 -->\n| Year | Net deposited |"));
        assert!(out.contains("### Budget inputs\n\n| Input | Value |"));
        // no Balances table: the salary row is the one in effect this month, without a fallback
        assert!(out.contains("| Salary from | =MAXIFS(Salary!A:A,Salary!A:A,\"<=\"&B2,Salary!B:B,\"<>\") |"));
        assert_eq!(finance_formulas(&out), None);
    }

    #[test]
    fn finance_formulas_keeps_crlf_and_missing_final_newline() {
        let src = MINI.trim_end().replace('\n', "\r\n");
        let out = finance_formulas(&src).unwrap();
        assert!(!out.replace("\r\n", "").contains('\n'));
        assert!(out.ends_with("| 2025 | 3 | 4 |"));
        assert_eq!(finance_formulas(&out), None);
        // the block as the last thing in the file
        let out = finance_formulas(&MINI.replace("```dashboard finance\n```\n", "").replace("# M\n", "# M\n```dashboard finance\n```")).unwrap();
        assert!(out.contains("```dashboard finance -budget -ask\n```\n\n## Monthly budget"));
    }

    #[test]
    fn finance_formulas_respects_flags_and_missing_tables() {
        // -budget already there: only the ASK table
        let out = finance_formulas(&MINI.replace("finance\n", "finance -budget\n")).unwrap();
        assert!(out.contains("```dashboard finance -budget -ask\n```\n\n## ASK room\n"));
        assert!(!out.contains("## Monthly budget"));
        assert_eq!(finance_formulas(&MINI.replace("finance\n", "finance -ASK -budget\n")), None);
        // no ASK deposits table: budget only, and the block keeps showing ASK
        let no_ask = &MINI[..MINI.find("\n### ASK deposits").unwrap() + 1];
        let out = finance_formulas(no_ask).unwrap();
        assert!(out.contains("```dashboard finance -budget\n") && !out.contains("## ASK room"));
        assert_eq!(finance_formulas(&out), None);
        // no Expenses table: no budget
        let out = finance_formulas(&MINI.replace("### Expenses", "### Spending")).unwrap();
        assert!(out.contains("```dashboard finance -ask\n") && !out.contains("## Monthly budget"));
        // a heading the tables would clash with, or a Data heading used twice: that part is left alone
        assert!(!finance_formulas(&format!("{MINI}\n## Payslip\n")).unwrap().contains("## Monthly budget"));
        assert!(finance_formulas(&format!("{MINI}\n## ASK room\n")).unwrap().contains("```dashboard finance -budget\n"));
        assert!(!finance_formulas(&format!("{MINI}\n### Salary\n")).unwrap().contains("## Monthly budget"));
        // no dashboard block, or another dashboard, or one inside another code block
        assert_eq!(finance_formulas(&MINI.replace("```dashboard finance", "```text")), None);
        assert_eq!(finance_formulas(&MINI.replace("```dashboard finance\n```", "````md\n```dashboard finance\n```\n````")), None);
    }

    #[test]
    fn finance_formulas_keeps_indentation() {
        let src = MINI.replace("```dashboard finance\n```", "  ```dashboard finance\n  ```");
        let out = finance_formulas(&src).unwrap();
        assert!(out.contains("  ```dashboard finance -budget -ask\n  ```\n\n  ## Monthly budget\n\n  Formulas"));
    }

    #[test]
    fn untouched_without_marker() {
        assert_eq!(dashboard_block("finance-dashboard is mentioned in text\n"), None);
        assert_eq!(dashboard_block("plain\n"), None);
    }
}
