// The repository lint must pass on the real sources and must fire on each violation it claims to catch. Every
// negative case mutates a real source, so a rule that silently stopped matching would fail here.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {lintSolidity, lintRepositoryFiles, stripCommentsAndStrings, FORBIDDEN} from '../lib/solidity-lint.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(join(ROOT, f), 'utf8');
const DVP = read('src/DvPSettlement.sol'), ESCROW = read('src/SettlementEscrow.sol');
const rules = (text, opts) => lintSolidity('x.sol', text, opts).map(f => f.rule);
const inject = (src, line) => src.replace('    function pause() external', line + '\n    function pause() external');

test('lint: the shipped sources pass', () => {
  for (const f of ['src/DvPSettlement.sol', 'src/SettlementEscrow.sol', 'src/MockCarbonAsset.sol', 'src/MockSettlementToken.sol']) {
    assert.deepEqual(lintSolidity(f, read(f)), [], f);
  }
  assert.deepEqual(lintSolidity('test-fixtures/ReentrantBuyer.sol', read('test-fixtures/ReentrantBuyer.sol'), {kind: 'fixture'}), []);
});

test('lint: every forbidden construct is caught in src/, and only in code', () => {
  const samples = {
    'tx.origin': 'function a() external view returns (address) { return tx.origin; }',
    delegatecall: 'function a(address t) external { (bool ok,) = t.delegatecall(""); ok; }',
    selfdestruct: 'function a() external { selfdestruct(payable(msg.sender)); }',
    assembly: 'function a() external pure { assembly { } }',
    payable: 'function a() external payable { }',
    '.call': 'function a(address t) external { (bool ok,) = t.call(""); ok; }',
    unchecked: 'function a(uint256 x) external pure returns (uint256) { unchecked { return x + 1; } }',
    ecrecover: 'function a(bytes32 h) external pure returns (address) { return ecrecover(h, 27, h, h); }',
    blockhash: 'function a() external view returns (bytes32) { return blockhash(1); }',
  };
  assert.equal(Object.keys(samples).length, FORBIDDEN.length, 'one sample per forbidden construct');
  for (const [name, line] of Object.entries(samples)) assert.ok(rules(inject(DVP, '    ' + line)).includes('FORBIDDEN'), name);
  // The same words inside a comment or a string are not code.
  assert.deepEqual(rules(inject(DVP, '    // tx.origin, delegatecall and assembly are not used\n    string public constant NOTE = "no payable, no selfdestruct";')), []);
  assert.equal(stripCommentsAndStrings('a /* x\ny */ "q\\"z" // c\nb').split('\n').length, 3, 'line numbers are kept');
});

test('lint: a value-moving function without the guard, a missing mock label, a loose pragma and upgradeable imports fail', () => {
  assert.deepEqual(rules(DVP.replace('function settle(bytes32 id) external nonReentrant whenNotPaused', 'function settle(bytes32 id) external whenNotPaused')), ['REENTRANCY_GUARD']);
  assert.deepEqual(rules(ESCROW.replace('external onlySettlement {\n        if (fundsHeld[id] < amount)', 'external {\n        if (fundsHeld[id] < amount)')), ['REENTRANCY_GUARD']);
  assert.deepEqual(rules(ESCROW.replace('TECHNICAL MOCK.', 'Escrow.')), ['MOCK_LABEL']);
  assert.deepEqual(rules(DVP.replace('pragma solidity 0.8.39;', 'pragma solidity ^0.8.39;')), ['PRAGMA']);
  assert.deepEqual(rules(DVP.replace('// SPDX-License-Identifier: MIT', '// licence: see repository')), ['SPDX']);
  assert.deepEqual(rules(DVP.replace('import {Pausable}', 'import {UUPSUpgradeable} from "@openzeppelin/contracts/proxy/utils/UUPSUpgradeable.sol";\nimport {Pausable}')), ['UPGRADE']);
  assert.deepEqual(rules(DVP.replace('import {Pausable}', 'import {X} from "solmate/X.sol";\nimport {Pausable}')), ['IMPORT']);
  // A view function may read balances without the guard; fixtures are held to the licence and pragma rules only.
  assert.deepEqual(rules(inject(DVP, '    function peek() external view returns (uint256) { return token.balanceOf(address(this)); }')), []);
  assert.deepEqual(rules(read('test-fixtures/ReentrantBuyer.sol').replace('0.8.39;', '>=0.8.0;'), {kind: 'fixture'}), ['PRAGMA']);
});

test('lint: key, keystore, mnemonic and .env files are refused anywhere under contracts/', () => {
  const found = lintRepositoryFiles(['src/DvPSettlement.sol', '.env', 'deploy/.env.local', 'keys/operator.key', 'a/keystore/x.json', 'notes/mnemonic.txt', 'cert.pem']);
  assert.deepEqual(found.map(f => f.file), ['.env', 'deploy/.env.local', 'keys/operator.key', 'a/keystore/x.json', 'notes/mnemonic.txt', 'cert.pem']);
});
