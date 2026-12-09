/**
 * In-memory transaction boundary with an undo log.
 *
 * Records are treated as immutable values: a change replaces the record through `put`.
 * Every mutation goes through this object, so a command either commits completely or
 * `rollback()` restores every touched map and array to its previous content.
 */
export class Tx {
  constructor() { this.undo = []; this.closed = false; }
  put(map, key, value) {
    const had = map.has(key), old = map.get(key);
    this.undo.push(() => { if (had) map.set(key, old); else map.delete(key); });
    map.set(key, Object.freeze(value));
    return value;
  }
  update(map, key, patch) {
    const old = map.get(key);
    if (!old) throw new Error('INTERNAL_TX_UPDATE_MISSING:' + key);
    return this.put(map, key, Object.assign({}, old, patch));
  }
  delete(map, key) {
    if (!map.has(key)) return;
    const old = map.get(key);
    this.undo.push(() => map.set(key, old));
    map.delete(key);
  }
  push(array, value) {
    array.push(typeof value === 'object' && value !== null ? Object.freeze(value) : value);
    this.undo.push(() => array.pop());
  }
  insertAt(array, index, value) { array.splice(index, 0, value); this.undo.push(() => array.splice(index, 1)); }
  removeAt(array, index) { const [old] = array.splice(index, 1); this.undo.push(() => array.splice(index, 0, old)); return old; }
  setAdd(set, value) { if (set.has(value)) return; set.add(value); this.undo.push(() => set.delete(value)); }
  setVar(holder, key, value) { const old = holder[key]; holder[key] = value; this.undo.push(() => { holder[key] = old; }); }
  rollback() { while (this.undo.length) this.undo.pop()(); this.closed = true; }
  commit() { this.undo = []; this.closed = true; }
}
