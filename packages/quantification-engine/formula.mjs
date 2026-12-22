/**
 * Declarative formula language for methodology packs. Pure: no clock, no I/O, no floating point.
 *
 * An expression is JSON data, never code:
 *   {"const": "1.5"}                      exact decimal or fraction text
 *   {"input": "area_ha"}                  a declared activity input (or a derived one, e.g. monitoring_days)
 *   {"param": "ef_baseline"}              a pack parameter (must have a value; CONFIG_REQUIRED values stop the pack)
 *   {"ref": "baseline_emissions"}         another formula of the same pack
 *   {"op": "add" | "mul" | "min" | "max", "args": [e1, e2, ...]}
 *   {"op": "sub" | "div", "args": [a, b]}
 *   {"op": "max0", "args": [e]}           max(e, 0)
 * Unknown operators and keys are refused when the pack is loaded, so an expression either evaluates
 * exactly or the pack does not load. Limits on depth and size bound the work of one evaluation.
 */
import {fail} from '../shared/errors.mjs';
import {hashObject} from '../shared/canonical.mjs';
import {parseRational, add, sub, mul, div, min, max, ZERO, toFraction} from '../shared/rational.mjs';

export const OPERATORS = Object.freeze({add: [2, 16], mul: [2, 16], min: [2, 16], max: [2, 16], sub: [2, 2], div: [2, 2], max0: [1, 1]});
const LEAF_KEYS = ['const', 'input', 'param', 'ref'];
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_DEPTH = 24, MAX_NODES = 256;

/** Structural check. Returns the names the expression reads: {inputs, params, refs}. */
export function analyseExpression(expr, where = 'formula') {
  const deps = {inputs: new Set(), params: new Set(), refs: new Set()};
  let nodes = 0;
  (function walk(e, depth) {
    if (++nodes > MAX_NODES) fail('FORMULA_TOO_LARGE:' + where, 400);
    if (depth > MAX_DEPTH) fail('FORMULA_TOO_DEEP:' + where, 400);
    if (!e || typeof e !== 'object' || Array.isArray(e)) fail('FORMULA_NODE_INVALID:' + where, 400);
    const keys = Object.keys(e);
    if (keys.length === 1 && LEAF_KEYS.includes(keys[0])) {
      const k = keys[0], v = e[k];
      if (k === 'const') { parseRational(v, 'FORMULA_CONST_INVALID:' + where); return; }
      if (typeof v !== 'string' || !NAME.test(v)) fail('FORMULA_NAME_INVALID:' + where, 400);
      deps[k === 'input' ? 'inputs' : k === 'param' ? 'params' : 'refs'].add(v);
      return;
    }
    if (keys.length !== 2 || !keys.includes('op') || !keys.includes('args')) fail('FORMULA_NODE_INVALID:' + where, 400);
    const arity = OPERATORS[e.op];
    if (!arity || !Object.hasOwn(OPERATORS, e.op)) fail('FORMULA_OPERATOR_UNSUPPORTED:' + where + ':' + String(e.op).slice(0, 20), 400);
    if (!Array.isArray(e.args) || e.args.length < arity[0] || e.args.length > arity[1]) fail('FORMULA_ARITY:' + where + ':' + e.op, 400);
    for (const a of e.args) walk(a, depth + 1);
  })(expr, 0);
  return {inputs: [...deps.inputs].sort(), params: [...deps.params].sort(), refs: [...deps.refs].sort()};
}

/** Evaluate an analysed expression. `env` supplies exact rationals: input(name), param(name), ref(name). */
export function evaluateExpression(expr, env) {
  if ('const' in expr) return parseRational(expr.const);
  if ('input' in expr) return env.input(expr.input);
  if ('param' in expr) return env.param(expr.param);
  if ('ref' in expr) return env.ref(expr.ref);
  const v = expr.args.map(a => evaluateExpression(a, env));
  switch (expr.op) {
    case 'add': return v.reduce(add);
    case 'mul': return v.reduce(mul);
    case 'min': return v.reduce(min);
    case 'max': return v.reduce(max);
    case 'sub': return sub(v[0], v[1]);
    case 'div': return div(v[0], v[1]);
    case 'max0': return max(v[0], ZERO);
    default: return fail('FORMULA_OPERATOR_UNSUPPORTED', 400);
  }
}

/** Topological order of a pack's formulas by `ref`. A cycle or an unknown ref refuses the pack. */
export function formulaOrder(formulas) {
  const names = Object.keys(formulas).sort(), deps = new Map(), order = [], state = new Map();
  for (const n of names) {
    if (!NAME.test(n)) fail('FORMULA_NAME_INVALID:' + n, 400);
    deps.set(n, analyseExpression(formulas[n], n));
  }
  const visit = (n, path) => {
    if (state.get(n) === 2) return;
    if (state.get(n) === 1) fail('FORMULA_CYCLE:' + path.concat(n).join('>'), 400);
    if (!deps.has(n)) fail('FORMULA_REF_UNKNOWN:' + n, 400);
    state.set(n, 1);
    for (const r of deps.get(n).refs) visit(r, path.concat(n));
    state.set(n, 2); order.push(n);
  };
  for (const n of names) visit(n, []);
  return {order, deps};
}
// Packs are deep-frozen, so the hash of a frozen expression can be cached on the object itself.
const expressionHashes = new WeakMap();
export function expressionHash(expr) {
  if (!expr || typeof expr !== 'object' || !Object.isFrozen(expr)) return hashObject(expr);
  let h = expressionHashes.get(expr);
  if (h === undefined) { h = hashObject(expr); expressionHashes.set(expr, h); }
  return h;
}
export {toFraction};
