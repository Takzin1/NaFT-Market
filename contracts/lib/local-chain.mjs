/**
 * In-process research chain model on @ethereumjs/evm.
 *
 * Every state-changing call is one block with its own number and timestamp. Callers are plain addresses passed to
 * EVM.runCall, so no transaction is signed and no private key exists anywhere. There is no network, no consensus, no
 * mempool and no gas payment. Blocks stay revertible (nested state checkpoints) so that a reorganisation can be modelled
 * by dropping the most recent blocks. This is a test harness for the research contracts, not a blockchain.
 */
import {createEVM} from '@ethereumjs/evm';
import {Address, hexToBytes, createZeroAddress} from '@ethereumjs/util';
import {readFileSync} from 'node:fs';
import {encode, decode, decodeLog, decodeRevert, signatureOf, toHex} from './abi.mjs';

const ARTIFACTS = new URL('../artifacts/', import.meta.url);
export const artifact = name => JSON.parse(readFileSync(new URL(name + '.json', ARTIFACTS), 'utf8'));
export const BOUNDARY = 'In-process EVM test harness: no network, no keys, no signatures, no value. Block numbers and times are assigned by the harness.';
/** Deterministic labelled addresses for test actors (no key corresponds to them in this repository). */
export const actor = label => '0x' + Buffer.from(label.padEnd(20, '.').slice(0, 20), 'ascii').toString('hex');

export async function createLocalChain({startTime = 1_800_000_000n, blockTime = 12n} = {}) {
  const evm = await createEVM();
  const state = evm.stateManager;
  const blocks = [];                 // {number, timestamp, logs: [decoded], call}
  const contracts = new Map();       // address -> {name, abi}
  let number = 0n, timestamp = startTime, orphaned = [];
  const abis = () => [...new Map([...contracts.values()].map(c => [c.name, c.abi])).values()];
  const header = () => ({header: {number, coinbase: createZeroAddress(), timestamp, difficulty: 0n, prevRandao: new Uint8Array(32), gasLimit: 30_000_000n,
    baseFeePerGas: undefined, slotNumber: 0n, getBlobGasPrice: () => undefined}});

  async function run({from, to, data, view = false}) {
    if (!view) { number += 1n; timestamp += blockTime; await state.checkpoint(); }
    const r = await evm.runCall({caller: new Address(hexToBytes(from)), to: to ? new Address(hexToBytes(to)) : undefined, data: hexToBytes(data), gasLimit: 15_000_000n, block: header()});
    const failed = !!r.execResult.exceptionError;
    if (view) return r;
    if (failed) { await state.revert(); number -= 1n; timestamp -= blockTime; return r; }
    blocks.push({number, timestamp, logs: (r.execResult.logs || []).map((l, i) => ({...decodeLog(abis(), l), block: number, log_index: i})), call: {from, to: to || null}});
    return r;
  }
  const chain = {
    evm, blocks, BOUNDARY,
    get head() { return number; },
    get time() { return timestamp; },
    /** Time passes in empty blocks (each is one more confirmation for earlier blocks). */
    async mine(n = 1, seconds = blockTime) {
      for (let i = 0; i < n; i++) { number += 1n; timestamp += BigInt(seconds); await state.checkpoint(); blocks.push({number, timestamp, logs: [], call: null}); }
    },
    async warp(seconds) { await chain.mine(1, BigInt(seconds)); },
    /** Drop the latest `depth` blocks and their effects (a modelled reorganisation). Returns the dropped blocks. */
    async reorg(depth) {
      if (depth < 1 || depth > blocks.length) throw new Error('REORG_DEPTH_INVALID');
      const dropped = [];
      for (let i = 0; i < depth; i++) { await state.revert(); dropped.unshift(blocks.pop()); }
      number = blocks.length ? blocks[blocks.length - 1].number : 0n;
      timestamp = blocks.length ? blocks[blocks.length - 1].timestamp : startTime;
      orphaned = orphaned.concat(dropped);
      return dropped;
    },
    get orphaned() { return orphaned.slice(); },
    async deploy(name, args = [], from) {
      const a = artifact(name), ctor = a.abi.find(x => x.type === 'constructor');
      const r = await run({from, data: a.bytecode + (ctor ? encode(ctor.inputs, args) : '')});
      if (r.execResult.exceptionError) throw new Error('DEPLOY_FAILED:' + name + ':' + JSON.stringify(decodeRevert(r.execResult.returnValue, [a.abi])));
      const address = r.createdAddress.toString();
      contracts.set(address, {name, abi: a.abi});
      return chain.at(name, address);
    },
    /** A handle for a deployed contract: send(from, fn, ...args) changes state in a new block; call(fn, ...args) reads. */
    at(name, address) {
      const a = artifact(name);
      contracts.set(address.toLowerCase(), {name, abi: a.abi});
      // Overloads (e.g. ERC1155Supply.totalSupply() and totalSupply(uint256)) are told apart by the number of arguments.
      const fn = (fnName, args) => {
        const all = a.abi.filter(x => x.type === 'function' && x.name === fnName), f = all.find(x => x.inputs.length === args.length);
        if (!f) throw new Error('NO_SUCH_FUNCTION:' + name + '.' + fnName + '/' + args.length);
        return f;
      };
      const data = (f, args) => a.methodIdentifiers[signatureOf(f)].padStart(8, '0').replace(/^/, '0x') + encode(f.inputs, args);
      return {
        name, address: address.toLowerCase(), abi: a.abi,
        async send(from, fnName, ...args) {
          const f = fn(fnName, args), r = await run({from, to: address, data: data(f, args)});
          if (r.execResult.exceptionError) return {ok: false, error: decodeRevert(r.execResult.returnValue, abis().concat([a.abi]))};
          return {ok: true, block: number, logs: blocks[blocks.length - 1].logs, result: decode(f.outputs, r.execResult.returnValue)};
        },
        async call(fnName, ...args) {
          const f = fn(fnName, args), r = await run({from: actor('reader'), to: address, data: data(f, args), view: true});
          if (r.execResult.exceptionError) throw new Error('CALL_REVERTED:' + JSON.stringify(decodeRevert(r.execResult.returnValue, [a.abi])));
          const out = decode(f.outputs, r.execResult.returnValue);
          return out.length === 1 ? out[0] : out;
        }
      };
    },
    /** Decoded events of the canonical chain from block `from` (inclusive), optionally filtered by contract and name. */
    events({fromBlock = 1n, address = null, name = null} = {}) {
      return blocks.filter(b => b.number >= fromBlock).flatMap(b => b.logs).filter(l => (!address || l.address === address.toLowerCase()) && (!name || l.event === name));
    },
    toHex
  };
  return chain;
}
