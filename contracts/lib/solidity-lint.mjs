/**
 * Repository rules for the research contracts that a general analyser does not know. They are checked on every build
 * in CI next to Slither. Each rule returns findings as {file, rule, line, message}; an empty list means the file passes.
 *
 * The rules are deliberately narrow and textual. They do not replace review or an analyser: they stop known-dangerous
 * constructs and missing mock labels from entering src/ unnoticed.
 */

export const PRAGMA = 'pragma solidity 0.8.39;';

/** Constructs that src/ must not contain: no ether, no raw calls, no assembly, no origin checks, no signatures. */
export const FORBIDDEN = [
  {token: /\btx\.origin\b/, message: 'tx.origin must not be used for authorisation'},
  {token: /\bdelegatecall\b/, message: 'delegatecall is not allowed (no proxies, no library hijack)'},
  {token: /\bselfdestruct\b/, message: 'selfdestruct is not allowed'},
  {token: /\bassembly\b/, message: 'inline assembly is not allowed in src/'},
  {token: /\bpayable\b/, message: 'the contracts handle no ether: payable is not allowed'},
  {token: /\.call\s*[({]/, message: 'low-level call is not allowed'},
  {token: /\bunchecked\b/, message: 'unchecked arithmetic is not allowed in src/'},
  {token: /\becrecover\b/, message: 'signature recovery is out of scope (no signatures, no replay surface)'},
  {token: /\bblock\.prevrandao\b|\bblockhash\b/, message: 'on-chain randomness is not allowed'},
];

/** Import paths that would bring upgradeability or a proxy into src/. */
const UPGRADE_IMPORT = /Upgradeable|\/proxy\//;

/** Calls that move a leg of a settlement. An external or public function that makes one must hold the guard. */
const MOVES_VALUE = /\bescrow\.(pull|release)\w*\s*\(|\.safeTransfer(From)?\s*\(|\.transfer(From)?\s*\(/;
const GUARDS = ['nonReentrant', 'onlySettlement'];

/** Removes comments and string literals, keeping line breaks so that line numbers stay right. */
export function stripCommentsAndStrings(text) {
  let out = '', i = 0;
  while (i < text.length) {
    const two = text.slice(i, i + 2);
    if (two === '//') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (two === '/*') {
      const end = text.indexOf('*/', i + 2), stop = end === -1 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop; continue;
    }
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i]; out += q; i++;
      while (i < text.length && text[i] !== q) { if (text[i] === '\\') { out += ' '; i++; } out += text[i] === '\n' ? '\n' : ' '; i++; }
      out += q; i++; continue;
    }
    out += text[i]; i++;
  }
  return out;
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** Function headers (up to the opening brace) and bodies, matched by brace depth on stripped text. */
export function functionsOf(code) {
  const out = [], re = /\bfunction\s+(\w+)\s*\(/g;
  let m;
  while ((m = re.exec(code))) {
    const open = code.indexOf('{', m.index), semi = code.indexOf(';', m.index);
    if (open === -1 || (semi !== -1 && semi < open)) continue;    // a declaration without a body (interface)
    let depth = 0, j = open;
    for (; j < code.length; j++) { if (code[j] === '{') depth++; else if (code[j] === '}' && --depth === 0) break; }
    out.push({name: m[1], line: lineOf(code, m.index), header: code.slice(m.index, open), body: code.slice(open, j + 1)});
  }
  return out;
}

/**
 * Lints one Solidity source. `kind` is 'src' (deployed research contracts: every rule) or 'fixture' (test-only
 * contracts such as an attacker: licence and pragma only, since an attacker fixture may need what src/ forbids).
 */
export function lintSolidity(file, text, {kind = 'src'} = {}) {
  const findings = [], add = (rule, line, message) => findings.push({file, rule, line, message});
  const lines = text.split('\n');
  if (!/^\/\/ SPDX-License-Identifier: \S+/.test(lines[0] || '')) add('SPDX', 1, 'line 1 must carry an SPDX licence identifier');
  const pragmas = [...text.matchAll(/pragma\s+solidity\s+[^;]*;/g)];
  if (pragmas.length !== 1 || pragmas[0][0] !== PRAGMA) add('PRAGMA', pragmas[0] ? lineOf(text, pragmas[0].index) : 1, 'the compiler version must be pinned exactly: ' + PRAGMA);
  if (kind !== 'src') return findings;

  const code = stripCommentsAndStrings(text);
  for (const {token, message} of FORBIDDEN) {
    const m = token.exec(code);
    if (m) add('FORBIDDEN', lineOf(code, m.index), message);
  }
  for (const m of text.matchAll(/^import\s+[^;]*"([^"]+)";/gm)) {
    if (UPGRADE_IMPORT.test(m[1])) add('UPGRADE', lineOf(text, m.index), 'upgradeable or proxy imports are not allowed: ' + m[1]);
    if (!m[1].startsWith('@openzeppelin/contracts/') && !m[1].startsWith('./')) add('IMPORT', lineOf(text, m.index), 'imports come from the pinned OpenZeppelin package or this directory only: ' + m[1]);
  }
  // Every contract carries the mock label in the NatSpec block right above it.
  for (const m of code.matchAll(/^(abstract\s+)?contract\s+(\w+)/gm)) {
    const doc = [];
    for (let k = lineOf(code, m.index) - 2; k >= 0 && lines[k].trim().startsWith('///'); k--) doc.unshift(lines[k]);
    if (!/TECHNICAL MOCK/.test(doc.join('\n'))) add('MOCK_LABEL', lineOf(code, m.index), 'contract ' + m[2] + ' must state TECHNICAL MOCK in its NatSpec');
  }
  for (const f of functionsOf(code)) {
    if (!/\b(external|public)\b/.test(f.header) || /\b(view|pure)\b/.test(f.header)) continue;
    if (MOVES_VALUE.test(f.body) && !GUARDS.some(g => new RegExp('\\b' + g + '\\b').test(f.header))) {
      add('REENTRANCY_GUARD', f.line, 'function ' + f.name + ' moves a settlement leg and must be nonReentrant (or onlySettlement)');
    }
  }
  return findings;
}

/** Files under contracts/ that look like secrets or network configuration, which this sandbox never holds. */
export function lintRepositoryFiles(paths) {
  const findings = [];
  for (const p of paths) {
    if (/(^|\/)\.env(\.|$)|\.(key|pem|p12|keystore)$|(^|\/)keystore(\/|$)|mnemonic/i.test(p)) {
      findings.push({file: p, rule: 'SECRET_FILE', line: 0, message: 'key, keystore, mnemonic and .env files are not allowed in contracts/'});
    }
  }
  return findings;
}
