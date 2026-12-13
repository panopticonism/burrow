// node tests/formulas.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { num, numInfo, formatNumber, pageStyle, tokenize, parseFormula, evaluate, pageTables, isFormula, hasFormulas, colName,
  shiftFormula, adjustFormula, adjustPage, evalMarkdown, FUNCTIONS, formatAs, formatCell, tableIndex, renameTable } from '../web/formulas.js'
import { parse, serialize } from '../web/md.js'
import { compute, render } from '../web/dashboard-finance.js'

const TODAY = new Date(2026, 10, 23, 12)
// one table (name '' unless given): rows of cells, header first. -> (cell A1 name) -> result
function sheet(rows, more = []) {
  const tables = [{ name: 'Main', hid: 0, rows }, ...more.map((t, i) => ({ hid: i + 1, ...t }))]
  const R = evaluate(tables, { today: TODAY })
  const at = ref => { const m = /^([A-Z]+)(\d+)$/.exec(ref); let c = 0; for (const ch of m[1]) c = c * 26 + ch.charCodeAt(0) - 64; return R.get(0, +m[2] - 1, c - 1) }
  return Object.assign(ref => at(ref).text, { res: at, R })
}
// evaluate one formula against a small fixture
const fx = (f, rows) => sheet([['A', 'B', 'C'], ...(rows || [['1', '2', '3'], ['4', '5', '6']]), [f, '', '']])(`A${(rows?.length ?? 2) + 2}`)

test('number parsing: Norwegian, plain, units, percent', () => {
  const cases = [
    ['12.345 kr', 12345], ['12.345', 12345], ['2.468,50', 2468.5], ['2.468,50 kr', 2468.5], ['6.789,5', 6789.5],
    ['9,2 %', 0.092], ['10%', 0.1], ['0,55 %', 0.0055], ['1234.5', 1234.5], ['0.02', 0.02], ['36543', 36543],
    ['1 234,5', 1234.5], ['1 234', 1234], ['12 345 kr', 12345], ['-1.717', -1717], ['−5', -5], ['- 5 kr', -5],
    ['$3', 3], ['-$3.50', -3.5], ['€ 4', 4], ['10 NOK', 10], ['kr 99', 99], ['1,234.56', 1234.56], ['1,234,567', 1234567],
    ['2,5', 2.5], ['.5', 0.5], ['1.234', 1234],
  ]
  for (const [s, n] of cases) assert.ok(Math.abs(num(s) - n) < 1e-9, `${s} -> ${num(s)}`)
  for (const s of ['', 'abc', '2023-06', '12 kr 5', 'kr', '%', '1.2.3', '1,2,3', '5x', '--5', '12 34']) assert.equal(num(s), null, s)
  assert.deepEqual(numInfo('2.468,50 kr').f, { pre: '', suf: ' kr', thou: '.', dec: ',', dp: 2, pct: false, minus: '-' })
  assert.equal(numInfo('9,2 %').f.pct, true)
})

test('formatting: the format of the first number read', () => {
  const no = { thou: '.', dec: ',', pct: ' %' }
  assert.equal(formatNumber(12345, numInfo('12.345 kr').f, no), '12.345 kr')
  assert.equal(formatNumber(1234.567, numInfo('1,0 kr').f, no), '1.234,57 kr')
  assert.equal(formatNumber(1234.5, numInfo('1234.5').f, no), '1234.5')
  assert.equal(formatNumber(2, numInfo('2.468,50').f, no), '2,00')
  assert.equal(formatNumber(-1717, numInfo('500 kr').f, no), '-1.717 kr')
  assert.equal(formatNumber(0.0475, numInfo('2,5 %').f, no), '4,75 %')
  assert.equal(formatNumber(1234567.891, null, no), '1.234.567,89')
  assert.equal(formatNumber(1234567.891, null), '1234567.89')
  assert.equal(formatNumber(3, numInfo('$1').f), '$3')
  assert.equal(formatNumber(4321, numInfo('1 111').f, no), '4 321')
  assert.equal(formatNumber(2026, { int: true }, no), '2026')
  assert.equal(formatNumber(-0.001, null, no), '0')
  // display only: the value is not rounded
  const s = sheet([['A', 'B'], ['1', '=A2/3']])
  assert.equal(s('B2'), '0.33')
  assert.equal(s.res('B2').v.n, 1 / 3)
})

test('page style detection', () => {
  assert.deepEqual(pageStyle([{ rows: [['a'], ['12.345'], ['2,5'], ['7']] }]), { thou: '.', dec: ',', pct: ' %' })
  assert.deepEqual(pageStyle([{ rows: [['a'], ['1234.5'], ['3.25'], ['10%']] }]), { thou: '', dec: '.', pct: '%' })
  assert.deepEqual(pageStyle([{ rows: [['a'], ['1,234.50']] }]), { thou: ',', dec: '.', pct: '%' })
  assert.deepEqual(pageStyle([{ rows: [['a'], ['12 345,5'], ['1 717']] }]), { thou: ' ', dec: ',', pct: ' %' })
  // a formula reading no formatted numbers uses the page's style
  const s = sheet([['A', 'B'], ['12.345 kr', '=1212*2'], ['x', '=10/4']])
  assert.equal(s('B2'), '2.424')
  assert.equal(s('B3'), '2,5')
})

test('tokenizer and parser', () => {
  const t = tokenize('=SUM(B2:$C$9, Expenses!C:C) & "a""b" >= 10%')
  assert.deepEqual(t.filter(x => x.t !== 'ws').map(x => x.t), ['eq', 'fn', 'lp', 'ref', 'sep', 'ref', 'rp', 'op', 'str', 'op', 'num', 'op'])
  const r = t.find(x => x.t === 'ref')
  assert.deepEqual([r.a, r.b], [{ ac: false, c: 1, ar: false, r: 1 }, { ac: true, c: 2, ar: true, r: 8 }])
  const x = t.filter(x => x.t === 'ref')[1]
  assert.equal(x.sheet, 'Expenses'); assert.equal(x.cols, true)
  assert.equal(tokenize("='Monthly budget'!B3").find(x => x.t === 'ref').sheet, 'Monthly budget')
  assert.equal(tokenize("='It''s'!B3").find(x => x.t === 'ref').sheet, "It's")
  assert.equal(tokenize('=LOG10(2)').find(x => x.t === 'fn').v, 'LOG10')
  assert.equal(tokenize('=sum(b2)')[1].v, 'SUM')
  assert.equal(parseFormula('=1+2*3').op, '+')
  assert.equal(parseFormula('=-2^2').a.t, 'neg') // unary minus binds tighter, as in Excel
  for (const bad of ['=', '=1+', '=(1', '=SUM(1', '="abc', '=1 2', '=SUM(1;2', '=@']) assert.throws(() => parseFormula(bad), e => e.e === '#ERROR!', bad)
  assert.doesNotThrow(() => parseFormula('=SUM(1;2)'))
  assert.equal(colName(0), 'A'); assert.equal(colName(25), 'Z'); assert.equal(colName(26), 'AA'); assert.equal(colName(701), 'ZZ')
})

test('operators', () => {
  const cases = [
    ['=1+2*3', '7'], ['=(1+2)*3', '9'], ['=2^3^2', '64'], ['=-2^2', '4'], ['=10/4', '2.5'], ['=7-10', '-3'],
    ['=10%', '10%'], ['=50%*200', '100'], ['="a"&"b"&1', 'ab1'], ['=1=1', 'TRUE'], ['=1<>1', 'FALSE'], ['=2>1', 'TRUE'],
    ['=2<=1', 'FALSE'], ['=2>=2', 'TRUE'], ['="a"="A"', 'TRUE'], ['="b">"a"', 'TRUE'], ['=1<"a"', 'TRUE'], ['=TRUE', 'TRUE'],
    ['=-A2', '-1'], ['=A2+B2*C2', '7'], ['=+5', '5'], ['=1/3', '0.33'], ['=A3&"-"&B3', '4-5'], ['=1+TRUE', '2'],
  ]
  for (const [f, want] of cases) assert.equal(fx(f), want, f)
  assert.equal(fx('=1/0'), '#DIV/0!')
  assert.equal(fx('="x"+1'), '#VALUE!')
  assert.equal(fx('=(-8)^0.5'), '#VALUE!')
})

test('functions', () => {
  const rows = [['3', 'apple', '10 kr'], ['', 'pear', '20 kr'], ['5', 'apple', ''], ['x', 'fig', '30 kr']]
  const cases = [
    ['=SUM(A2:A5)', '8'], ['=SUM(A2:A5,10,A2)', '21'], ['=SUM()', '0'], ['=AVERAGE(A2:A5)', '4'], ['=MIN(A2:A5)', '3'], ['=MAX(C2:C5)', '30 kr'],
    ['=MIN(B2:B5)', '0'], ['=COUNT(A2:C5)', '5'], ['=COUNTA(A2:A5)', '3'], ['=COUNTA(A2:C5)', '10'], ['=ROUND(2.345,2)', '2.35'], ['=ROUND(-2.5)', '-3'],
    ['=ROUND(5678,-2)', '5700'], ['=ROUNDUP(1.21,1)', '1.3'], ['=ROUNDUP(-1.21,1)', '-1.3'], ['=ROUNDDOWN(1.29,1)', '1.2'], ['=ROUNDUP(1.1*10)', '11'],
    ['=ABS(-4)', '4'], ['=IF(A2>2,"big","small")', 'big'], ['=IF(A3,"y","n")', 'n'], ['=IF(FALSE,1)', 'FALSE'], ['=IFERROR(1/0,"none")', 'none'],
    ['=IFERROR(5,0)', '5'], ['=AND(TRUE,A2>1)', 'TRUE'], ['=AND(TRUE,FALSE)', 'FALSE'], ['=OR(FALSE,A2=3)', 'TRUE'], ['=NOT(A2=3)', 'FALSE'],
    ['=SUMIF(B2:B5,"apple",C2:C5)', '10 kr'], ['=SUMIF(A2:A5,">3")', '5'], ['=SUMIF(B2:B5,"p*",C2:C5)', '20 kr'], ['=COUNTIF(B2:B5,"apple")', '2'],
    ['=COUNTIF(A2:A5,"<>")', '3'], ['=COUNTIF(A2:A5,"")', '1'], ['=COUNTIF(B2:B5,"?ig")', '1'], ['=AVERAGEIF(B2:B5,"apple",A2:A5)', '4'],
    ['=CONCAT(B2," & ",B3)', 'apple & pear'], ['=CONCAT(B2:B3)', 'applepear'], ['=LEN(B2)', '5'], ['=UPPER(B3)', 'PEAR'], ['=lower("AbC")', 'abc'],
    ['=TODAY()', '2026-11-23'], ['=YEAR(TODAY())', '2026'], ['=MONTH("2026-03-15")', '3'], ['=DAY("2026-03-15")', '15'], ['=YEAR("2024-02")', '2024'],
    ['=TODAY()-"2026-11-01"', '22'], ['=TODAY()+7', '2026-11-30'],
  ]
  for (const [f, want] of cases) assert.equal(fx(f, rows), want, f)
  for (const name of FUNCTIONS) assert.notEqual(fx(`=${name}()`), '#NAME?', name)
  assert.equal(fx('=AVERAGE(B2:B5)', rows), '#DIV/0!')
  assert.equal(fx('=AVERAGEIF(B2:B5,"kiwi",A2:A5)', rows), '#DIV/0!')
  assert.equal(fx('=FOO(1)', rows), '#NAME?')
  assert.equal(fx('=foo', rows), '#NAME?')
  assert.equal(fx('=IF(1)', rows), '#ERROR!')
  assert.equal(fx('=YEAR("soon")', rows), '#VALUE!')
  assert.equal(fx('=AND(B2)', rows), '#VALUE!')
  assert.equal(fx('=A2:A3', rows), '#VALUE!')
  assert.equal(fx('=SUM(A2:A5)+A5', rows), '#VALUE!') // "x" is not a number
})

test('lookup, conditional and date functions', () => {
  // a dated table: From (dates as text, not sorted), amount, rate; today is 2026-11-23
  const rows = [['2025-01', '36.543 kr', '12'], ['2023-01', '32.109', '10 %'], ['2027-01', '38.765', ''], ['2024-04', '', '5 %']]
  const cases = [
    // latest row on or before a date, whatever the order
    ['=MAXIFS(A2:A5,A2:A5,"<="&TODAY())', '2025-01'], ['=MAXIFS(A2:A5,A2:A5,"<=2024-12",B2:B5,"<>")', '2023-01'],
    ['=MINIFS(A2:A5,C2:C5,"<>")', '2023-01'], ['=MAXIFS(B2:B5,A2:A5,"<2025-01")', '32.109'], ['=MAXIFS(A2:A5,A2:A5,"<2000-01")', '0'],
    ['=XLOOKUP(MAXIFS(A2:A5,A2:A5,"<="&TODAY()),A2:A5,B2:B5)', '36.543 kr'], ['=XLOOKUP("1999-01",A2:A5,B2:B5,"none")', 'none'],
    ['=XLOOKUP("2099-01",A2:A5,B2:B5)', '#N/A'], ['=XLOOKUP(TODAY(),A2:A5,B2:B5,,-1)', '36.543 kr'], ['=XLOOKUP("2024-01",A2:A5,A2:A5,,1)', '2024-04'],
    ['=XLOOKUP("2025*",A2:A5,B2:B5,,2)', '36.543 kr'], ['=XLOOKUP("2024-04",A2:A5,C2:C5)', '5 %'],
    ['=SUMIFS(B2:B5,A2:A5,">=2024-01",A2:A5,"<2027-01")', '36.543 kr'], ['=COUNTIFS(A2:A5,">2024-01",C2:C5,"<>")', '2'],
    ['=AVERAGEIFS(B2:B5,B2:B5,"<>")', '35.805,67 kr'], ['=SUMIFS(B2:B5,A2:A5,DATE(2023,1,1))', '32.109'],
    // sorted lookups and positions
    ['=MATCH("2024-04",A2:A5,0)', '4'], ['=MATCH("2027*",A2:A5,0)', '3'], ['=MATCH(5,{0})', '#ERROR!'], ['=INDEX(B2:C5,2,1)', '32.109'], ['=INDEX(A2:A5,3)', '2027-01'],
    ['=INDEX(A2:A5,9)', '#REF!'], ['=ROWS(A2:C5)', '4'], ['=COLUMNS(A2:C5)', '3'],
    // text and numbers
    ['=SEARCH("år","Halvårligt")', '5'], ['=SEARCH("ÅR","årligt")', '1'], ['=SEARCH("k?art","Kvartalsvis")', '1'], ['=SEARCH("x","abc")', '#VALUE!'],
    ['=FIND("a","Banana",3)', '4'], ['=FIND("B","banana")', '#VALUE!'], ['=ISNUMBER(SEARCH("sav","Savings plan"))', 'TRUE'], ['=ISNUMBER(1/0)', 'FALSE'],
    ['=ISNUMBER(A2)', 'FALSE'], ['=ISNUMBER(B2)', 'TRUE'], ['=INT(-1.5)', '-2'], ['=INT(B2/7)', '5.220 kr'],
    // dates
    ['=DATE(2025,14,1)', '2026-02-01'], ['=DATE(2024,3,0)', '2024-02-29'], ['=EDATE("2024-01-31",1)', '2024-02-29'], ['=EDATE(DATE(2025,3,15),-3)', '2024-12-15'],
    ['=YEAR(DATE(2026,1,1))', '2026'],
    // LET names a value once
    ['=LET(x,C2,IF(x>1,x%,x))', '12 %'], ['=LET(x,C3,IF(x>1,x%,x))', '10 %'], ['=LET(a,2,b,a*3,a+b)', '8'], ['=LET(x,1,y)', '#NAME?'], ['=LET(1,2,3)', '#ERROR!'],
  ]
  for (const [f, want] of cases) assert.equal(fx(f, rows), want, f)
  // a list that is sorted: MATCH and LOOKUP find the last value on or before
  const sorted = [['2023-01', '1'], ['2024-04', '2'], ['2025-01', '3'], ['2027-01', '4']]
  for (const [f, want] of [['=MATCH(TODAY(),A2:A5)', '3'], ['=MATCH("2020-01",A2:A5)', '#N/A'], ['=LOOKUP(TODAY(),A2:A5,B2:B5)', '3'], ['=LOOKUP(2,B2:B5,A2:A5)', '2024-04'],
    ['=MATCH(2.5,B2:B5,1)', '2']]) assert.equal(fx(f, sorted), want, f)
  // criteria with a date compare dates, also ones written as text
  const s = sheet([['Date', 'X'], ['2026-01', '1'], ['2026-06-15', '2'], ['2027-01', '4'], ['=SUMIF(A2:A4,"<="&TODAY(),B2:B4)', ''], ['=COUNTIF(A2:A4,DATE(2026,1,1))', '']])
  assert.equal(s('A5'), '3')
  assert.equal(s('A6'), '1')
})

test('references: cells, ranges, whole columns, $ and other tables', () => {
  const s = sheet([['Item', 'Amount', 'More'], ['a', '100 kr', '=$B$2'], ['b', '250 kr', '=COUNTA(A:A)'], ['c', '', '=SUM(B3:B2)'], ['Total', '=SUM(B:B)', '']],
    [{ name: 'Monthly budget', rows: [['k', 'v'], ['rent', '9.876'], ['x', "=Main!B5*2"]] },
      { name: 'monthly BUDGET', hid: 1, rows: [['other'], ['1']] },
      { name: 'Twice', rows: [['a'], ['1']] }, { name: 'Twice', rows: [['a'], ['2']] }])
  assert.equal(s('B5'), '350 kr') // B:B is the column below the header, without its own cell
  assert.equal(s('C2'), '100 kr')
  assert.equal(s('C3'), '4')
  assert.equal(s('C4'), '350 kr') // a range written backwards
  assert.equal(s.R.get(1, 2, 1).text, '700 kr')
  const t = (f, ...more) => sheet([['A', 'B'], ['1', f]], more)('B2')
  const budget = { name: 'Monthly budget', rows: [['k', 'v'], ['rent', '9.876']] }
  assert.equal(t("='Monthly budget'!B2", budget), '9.876')
  assert.equal(t("='monthly BUDGET'!B2*2", budget), '19.752') // names are case-insensitive
  assert.equal(t('=Nope!A1', budget), '#REF!')
  assert.equal(t('=Twice!A2', { name: 'Twice', rows: [['a'], ['1']] }, { name: 'Twice', rows: [['a'], ['2']] }), '#REF!') // ambiguous
  // several tables under one heading: the first wins
  const R = evaluate([{ name: 'X', hid: 0, rows: [['a'], ['1']] }, { name: 'X', hid: 0, rows: [['a'], ['2']] }, { name: 'Y', hid: 1, rows: [['a'], ['=X!A2']] }])
  assert.equal(R.get(2, 1, 0).text, '1')
  assert.equal(t('=A9'), '#REF!') // outside the table
  assert.equal(t('=Z2'), '#REF!')
  assert.equal(t('=A0'), '#REF!')
  assert.equal(t('=SUM(A2:A50)'), '1') // a range past the end is fine
  assert.equal(t('=A1'), 'A') // the header row is row 1
  assert.equal(t('=#REF!+1'), '#REF!')
  // refs are reported for highlighting
  const res = sheet([['A', 'B'], ['1', '=A2+SUM(A2:A3)+Main!A:A']]).res('B2')
  assert.deepEqual(res.refs.map(r => [r.ti, r.a.c, r.a.r, r.b?.r ?? null, r.cols]), [[0, 0, 1, null, false], [0, 0, 1, 2, false], [0, 0, null, null, true]])
})

test('cell values: blanks, text, markdown, formulas reading formulas', () => {
  const s = sheet([['A', 'B'], ['', '=A2+1'], ['**12** kr', '=A3*2'], ['`7`', '=A4+1'], ['\\=5', '=A5'], ['=B2*10', '=A6+1'], ['', '=AVERAGE(A2:A3)'], ['', '=COUNT(A2:A6)']])
  assert.equal(s('B2'), '1')
  assert.equal(s('B3'), '24 kr')
  assert.equal(s('B4'), '8')
  assert.equal(s('B5'), '=5') // \= is a literal =: text
  assert.equal(s('B6'), '11')
  assert.equal(s('B7'), '12 kr') // blank skipped
  assert.equal(s('B8'), '3')
  assert.equal(isFormula('=1'), true); assert.equal(isFormula('\\=1'), false); assert.equal(isFormula('`=1`'), false)
})

test('cycles', () => {
  const s = sheet([['A', 'B'], ['=B2', '=A2'], ['=A3', '=B2+1'], ['1', '=SUM(B:B)']])
  assert.equal(s('A2'), '#CYCLE!')
  assert.equal(s('B2'), '#CYCLE!')
  assert.equal(s('A3'), '#CYCLE!')
  assert.equal(s('B3'), '#CYCLE!')
  assert.match(s.res('A3').why, /depends on itself/)
  // the whole column skips the formula's own cell: no cycle
  assert.equal(sheet([['A'], ['1'], ['2'], ['=SUM(A:A)']])('A4'), '3')
  // a formula that never resolves throws nothing
  assert.doesNotThrow(() => evaluate([{ name: '', hid: 0, rows: [['a'], ['=Q99999999'], ['="'], ['=((('], ['=1+'], ['=SUM(,,)']] }]).get(0, 1, 0))
})

test('percent results only where they make sense', () => {
  const s = sheet([['A', 'B', 'C'], ['9,2 %', '1.250 kr', '=A2+A3'], ['2,5 %', '', '=AVERAGE(A2:A3)'], ['', '', '=B2*A2'], ['', '', '=A2*100'], ['', '', '=MAX(A2:A3)'], ['', '', '=A2/A3'], ['', '', '=-A2'], ['', '', '=ROUND(A2,2)']])
  assert.equal(s('C2'), '11,7 %')
  assert.equal(s('C3'), '5,85 %')
  assert.equal(s('C4'), '115 kr')
  assert.equal(s('C5'), '9,2')
  assert.equal(s('C6'), '9,2 %')
  assert.equal(s('C7'), '3,68')
  assert.equal(s('C8'), '-9,2 %')
  assert.equal(s('C9'), '9 %')
  // kr / kr is a ratio, kr / number stays kr, a unit wins over a plain first number
  const k = sheet([['A', 'B'], ['100 kr', '=A2/A3'], ['50 kr', '=A2/4'], ['2', '=A4*A2'], ['21,90 kr', '=A4*A5']])
  assert.equal(k('B2'), '2'); assert.equal(k('B3'), '25 kr'); assert.equal(k('B4'), '200 kr'); assert.equal(k('B5'), '43,80 kr')
})

test('fill-down shifts relative references', () => {
  assert.equal(shiftFormula('=B2*C2', 1, 0), '=B3*C3')
  assert.equal(shiftFormula('=$B$2*C$2+$D2', 1, 1), '=$B$2*D$2+$D3')
  assert.equal(shiftFormula('=SUM(B2:B5)', 1, 0), '=SUM(B3:B6)')
  assert.equal(shiftFormula('=SUM(C:C)', 1, 1), '=SUM(D:D)')
  assert.equal(shiftFormula("='Monthly budget'!B2+X!$A$1", 2, 0), "='Monthly budget'!B4+X!$A$1")
  assert.equal(shiftFormula('="B2"&B2', 1, 0), '="B2"&B3') // text in quotes is not a reference
  assert.equal(shiftFormula('=A1', -1, 0), '=#REF!')
  assert.equal(shiftFormula('plain', 1, 0), 'plain')
})

test('reference updates on insert, delete and move', () => {
  const ins = at => i => i < at ? i : i + 1, del = d => i => i < d ? i : i === d ? -1 : i - 1
  // insert row at index 3 (between rows 3 and 4)
  assert.equal(adjustFormula('=B3+B4+$B$5', 'row', ins(3)), '=B3+B5+$B$6')
  assert.equal(adjustFormula('=SUM(B2:B6)', 'row', ins(3)), '=SUM(B2:B7)')
  // a total right under its range grows when a row is inserted at the range's end
  assert.equal(adjustFormula('=SUM(B2:B5)', 'row', ins(5), { insert: 5, self: 6 }), '=SUM(B2:B6)')
  assert.equal(adjustFormula('=SUM(B2:B5)', 'row', ins(5), { insert: 5, self: 3 }), '=SUM(B2:B5)')
  // delete row index 2 (row 3)
  assert.equal(adjustFormula('=B3+B4', 'row', del(2)), '=#REF!+B3')
  assert.equal(adjustFormula('=SUM(B2:B6)', 'row', del(2)), '=SUM(B2:B5)')
  assert.equal(adjustFormula('=SUM(B3:B6)', 'row', del(2)), '=SUM(B3:B5)')
  assert.equal(adjustFormula('=SUM(B3:B3)', 'row', del(2)), '=SUM(#REF!)')
  assert.equal(adjustFormula('=SUM(C:C)', 'row', del(2)), '=SUM(C:C)')
  // columns: insert after B, delete C, swap B and C
  assert.equal(adjustFormula('=A2+B2+C2+SUM(C:D)', 'col', ins(2)), '=A2+B2+D2+SUM(D:E)')
  assert.equal(adjustFormula('=A2+C2+SUM(B2:D2)+SUM(C:C)', 'col', del(2)), '=A2+#REF!+SUM(B2:C2)+SUM(#REF!)')
  const swap = i => i === 1 ? 2 : i === 2 ? 1 : i
  assert.equal(adjustFormula('=B2*C2+$B$3+SUM(B2:B9)+SUM(B2:C9)', 'col', swap), '=C2*B2+$C$3+SUM(C2:C9)+SUM(B2:C9)')
  // only the changed table: other tables' refs are left alone (unless they name it)
  assert.equal(adjustFormula('=Other!B4+B4', 'row', ins(3)), '=Other!B4+B5')
  assert.equal(adjustFormula('=Other!B4+B4', 'row', ins(3), { target: s => s === 'Other' }), '=Other!B5+B4')
  // whole page
  const bs = parse('# Shop\n\n| a | b |\n| - | - |\n| 1 | =A2*2 |\n| 2 | =A3*2 |\n| t | =SUM(B2:B3) |\n\n# Other\n\n| x |\n| - |\n| =Shop!B4 |\n| =shop!A3 |\n')
  const ts = pageTables(bs)
  ts[0].rows.splice(2, 1)
  adjustPage(ts, 0, 'row', del(2))
  assert.deepEqual(ts[0].rows.map(r => r[1]), ['b', '=A2*2', '=SUM(B2:B2)'])
  assert.deepEqual(ts[1].rows.map(r => r[0]), ['x', '=Shop!B3', '=#REF!'])
})

test('pageTables: names from the nearest heading above', () => {
  const bs = parse('Intro\n\n| a |\n| - |\n| 1 |\n\n## **Monthly** budget\n\ntext\n\n| b |\n| - |\n| 2 |\n\n| c |\n| - |\n| 3 |\n')
  const ts = pageTables(bs)
  assert.deepEqual(ts.map(t => [t.name, t.rows[1][0]]), [['', '1'], ['Monthly budget', '2'], ['Monthly budget', '3']])
  assert.equal(ts[1].hid, ts[2].hid)
  assert.equal(hasFormulas(ts), false)
})

test('evalMarkdown: formula cells become their results, nothing else changes', () => {
  const md = 'x\n\n## T\n\n| a | b |\n| --- | ---: |\n| 1.111 kr | =A2*2 |\n| plain | text |\n\n```\n| =1 |\n```\n'
  const out = evalMarkdown(md, '2026-11-23')
  assert.equal(out, md.replace('=A2*2', '2.222 kr'))
  const none = 'no formulas | here\n\n| a |\n| - |\n| 1 |\n'
  assert.equal(evalMarkdown(none), none)
})

// A Data table whose cell is a formula gives the dashboard exactly what the same table with the
// literal number gives: the formula's formatted value, read by compute() as the number it shows.
test('finance dashboard: a formula total counts as the literal number', () => {
  const T = (head, ...rows) => [head, head.map(() => '---'), ...rows].map(r => '| ' + r.join(' | ') + ' |').join('\n')
  const literal = ['# Finance', '', '```dashboard finance', '```', '', '## Data',
    '', '### Accounts', '', T(['Account', 'Return / year', 'Monthly deposit'], ['Checking', '0', 'budget'], ['Pension', '6 %', 'auto'], ['Stocks', '8', '1.234']),
    '', '### Balances', '', T(['Date', 'Checking', 'Pension', 'Stocks'],
      ['2025-03', '3.456', '123.456', '23.456'], ['2025-12', '4.321', '134.567', '34.567'], ['2026-09', '5.432', '145.678', '45.678']),
    '', '### Salary', '', T(['From', 'Gross / month', 'Employer pension %', 'Own pension %'], ['2025-01', '32.109', '9 %', '4 %'], ['2027-01', '34.321 kr', '', '']),
    '', '### Expenses', '', T(['Expense', 'Amount', 'Frequency', 'Type'], ['Rent', '7.654', 'Monthly', ''], ['Savings plan', '1.919', '', 'Saving']),
    '', '### Pay', '', T(['Setting', 'Value'], ['AM-bidrag', '9 %'], ['A-skat', '35 %'], ['Canteen (per month)', '420']), '',
  ].join('\n')
  const swap = (md, from, to) => {
    assert.ok(md.includes(from), from)
    return md.replace(from, to)
  }
  const variants = [
    // Pay: canteen as the sum of a breakdown table (outside the Data section)
    swap(literal, '| Canteen (per month) | 420 |', '| Canteen (per month) | =SUM(Canteen!B2:B3) |') + '\n## Canteen\n\n| Item | Cost |\n| --- | --- |\n| Lunch | 375 |\n| Coffee | 45 |\n',
    // Expenses: an amount as a sum, Salary: a gross with a unit, Balances: a total of two parts
    swap(swap(swap(literal, '| Rent | 7.654 |', '| Rent | =7000+654 |'),
      '| 2027-01 | 34.321 kr |', '| 2027-01 | =SUM(Balances!B2:B2)*0+34321 |'),
      '| 2025-12 | 4.321 |', '| 2025-12 | =SUM(Balances!B2:B2)+865 |'),
  ]
  const run = md => render(compute(evalMarkdown(md, '2026-11-23'), '2026-11-23'))
  const want = render(compute(literal, '2026-11-23'))
  assert.ok(want.length > 999)
  for (const v of variants) {
    assert.notEqual(v, literal)
    assert.equal(run(v), want)
  }
  // without evaluation the formula would be read as text: proof the test can fail
  assert.notEqual(render(compute(variants[1], '2026-11-23')), want)
  // the local demo page (notes/ isn't in the repo): its formula tables outside the Data section change nothing
  const demoUrl = new URL('../notes/Getting started/Dashboard demo.md', import.meta.url)
  if (!fs.existsSync(demoUrl)) return
  const demo = fs.readFileSync(demoUrl, 'utf8')
  const demoData = demo.slice(0, demo.indexOf('\n## Totals') + 1)
  assert.ok(demoData.length > 1)
  assert.equal(run(demo), render(compute(demoData, '2026-11-23')))
})

// the local demo notes aren't in the repo: this runs only where they exist
const FORMULAS_DEMO = new URL('../notes/Getting started/Formulas.md', import.meta.url)
test('demo note: every formula evaluates and the file round-trips', { skip: !fs.existsSync(FORMULAS_DEMO) }, () => {
  const md = fs.readFileSync(FORMULAS_DEMO, 'utf8')
  assert.equal(serialize(parse(md)), md)
  const ts = pageTables(parse(md)), R = evaluate(ts, { today: TODAY })
  const texts = []
  ts.forEach((t, ti) => t.rows.forEach((row, r) => row.forEach((c, k) => { if (isFormula(c)) texts.push(R.get(ti, r, k)) })))
  const errs = texts.filter(x => x.err)
  assert.deepEqual(errs.map(e => e.err), ['#DIV/0!', '#REF!', '#NAME?']) // the deliberate ones
  assert.ok(texts.length > 20)
})

test('column formats: display', () => {
  const no = { thou: '.', dec: ',', pct: ' %' }, sp = { thou: ' ', dec: ',', pct: ' %' }, en = { thou: ',', dec: '.', pct: '%' }
  const cases = [
    [36543, 'kr:0', no, '36.543 kr'], [36543.5, 'kr:0', no, '36.544 kr'], [242.4, 'kr:0', no, '242 kr'], [-1234, 'kr:0', no, '-1.234 kr'],
    [0.3402, '%:1', no, '34,0 %'], [0.34, '%', no, '34 %'], [0.125, '%:0', en, '13%'], [36543.5, 'num:1', no, '36.543,5'], [36543.5, 'num', sp, '36 543,5'],
    [21.9, 'kr', no, '21,90 kr'], [21, 'kr', no, '21 kr'], [1234.5, '$', en, '$1,234.50'], [-1234.5, '$:0', en, '-$1,234'], [-400.5, 'kr:0', no, '-400 kr'], [400.5, 'kr:0', no, '401 kr'], [20.249, '%:1', no, '2024,9 %'], [1234.5, '€:2:suf', no, '1.234,50 €'],
    [1234.5, 'NOK:0', no, '1.235 NOK'], [1234.5, 'NOK:0:pre', no, 'NOK 1.235'], [2.675, 'num:2', en, '2.68'], [-0.3, 'kr:0', no, '0 kr'], [1.5, 'num:4', no, '1,5000'],
    [1e6, 'num', { thou: '', dec: '.', pct: '%' }, '1,000,000'],
  ]
  for (const [n, f, page, want] of cases) assert.equal(formatAs(n, f, page), want, `${n} ${f}`)
  // literal cells: read as numbers (a unit of their own is replaced), text and dates untouched
  assert.equal(formatCell('34 %', null, '%:1', no), '34,0 %')
  assert.equal(formatCell('0,34', null, '%', no), '34 %')
  assert.equal(formatCell('$5', null, 'kr:0', no), '5 kr')
  assert.equal(formatCell('**36 543 kr**', null, 'kr:0', no), '36.543 kr')
  for (const raw of ['abc', '2025-06', '', '–']) assert.equal(formatCell(raw, null, 'kr', no), null, raw)
  assert.equal(formatCell('5', null, null, no), null)
  assert.equal(formatCell('5', null, 'bogus:9', no), null)
  // formula results: numbers in the format, values unrounded; text, dates and errors as usual
  const R = evaluate([{ name: '', hid: 0, rows: [['a', 'b'], ['0,34', '=A2*1'], ['x', '=TODAY()'], ['y', '="t"'], ['z', '=1/0'], ['w', '=A2*100000']] }], { today: TODAY })
  assert.equal(formatCell('=A2*1', R.get(0, 1, 1), '%:1', no), '34,0 %')
  assert.equal(R.get(0, 1, 1).v.n, 0.34)
  for (const r of [2, 3, 4]) assert.equal(formatCell(R.get(0, r, 1) && ['=TODAY()', '="t"', '=1/0'][r - 2], R.get(0, r, 1), 'kr', no), null)
  assert.equal(formatCell('=A2*100000', R.get(0, 5, 1), 'kr:0', no), '34.000 kr')
})

test('a cell starting with a highlight is not a formula', async () => {
  const { isFormula } = await import('../web/formulas.js')
  assert.equal(isFormula('==Checked twice=='), false)
  assert.equal(isFormula('=A1+1'), true)
  assert.equal(isFormula('='), true)
})

test('a cell that is just a checkbox is TRUE or FALSE', () => {
  const md = '| Task | Done |\n| - | - |\n| Milk | [x] |\n| Bread | [ ] |\n| Eggs | [X] |\n| Note | [x] see list |\n| Done | =COUNTIF(B2:B5, TRUE) |\n| Open | =COUNTIF(B2:B5, FALSE) |\n| First | =IF(B2, "yes", "no") |\n'
  const rows = parse(evalMarkdown(md, '2026-11-23')).find(b => b.type === 'table').rows
  assert.deepEqual(rows.slice(5).map(r => r[1]), ['2', '1', 'yes'])
})

test('tables by their own names: SUM across tables, renaming follows', () => {
  const md = 'Intro\n\n<!-- burrow:name Groceries -->\n| Item | Cost |\n| - | - |\n| Milk | 20 |\n| Bread | 35 |\n\n| What | Sum |\n| - | - |\n| Total | =SUM(Groceries!B2:B3) |\n| Twice | =groceries!B2*2 |\n| Nope | =Nothing!B2 |\n'
  const total = m => parse(evalMarkdown(m, '2026-11-23')).filter(b => b.type === 'table')[1].rows.slice(1).map(r => r[1])
  assert.deepEqual(total(md), ['55', '40', '#REF!'])
  // an own name wins over the heading above
  assert.deepEqual(total('## Groceries\n\n' + md.replace('burrow:name Groceries', 'burrow:name Food').replace(/Groceries!/g, 'Food!').replace('groceries!', 'Food!')), ['55', '40', '#REF!'])
  // two tables with one own name are ambiguous
  assert.equal(total(md.replace('| What | Sum |', '<!-- burrow:name Groceries -->\n| What | Sum |'))[0], '#REF!')
  // renaming rewrites references to it, quoting names that need it
  const bs = parse(md), ts = pageTables(bs)
  renameTable(ts, 0, 'Weekly shop')
  assert.deepEqual(ts[1].rows.slice(1).map(r => r[1]), ["=SUM('Weekly shop'!B2:B3)", "='Weekly shop'!B2*2", '=Nothing!B2'])
  // a table without a name of its own or a heading can't be named in a reference
  assert.deepEqual(tableIndex(pageTables(parse('| a |\n| - |\n| 1 |\n')))('Table1'), -1)
})
