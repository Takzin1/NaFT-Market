/** Strict CSV with quoted fields, doubled quotes, UTF-8, LF and CRLF. Lines are physical and one-based. */
export function parseCsv(bytes) {
  const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes).replace(/\r\n/g, '\n');
  const records = [];
  let line = 1, start = 1, cells = [], field = '', quoted = false, closed = false;
  const finishField = () => { cells.push(field); field = ''; closed = false; };
  const finishRow = () => { finishField(); records.push({line: start, cells}); cells = []; };
  const invalid = () => { throw new Error('CSV_SYNTAX_LINE_' + line); };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r' || ch === '\0') invalid();
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else {
        field += ch;
        if (ch === '\n') line++;
      }
    } else if (ch === ',') finishField();
    else if (ch === '\n') { finishRow(); start = ++line; }
    else if (closed) invalid();
    else if (ch === '"') {
      if (field.length) invalid();
      quoted = true;
    } else field += ch;
  }
  if (quoted) invalid();
  if (cells.length || field.length || closed) finishRow();
  const [first, ...rows] = records;
  if (!first || first.cells.some(name => !name) || new Set(first.cells).size !== first.cells.length) throw new Error('CSV_HEADER');
  return {headers: first.cells, rows};
}
