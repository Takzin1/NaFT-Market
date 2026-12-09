/** Transactional min-heap for projections derived from journaled objects. */
export class DeadlineIndex {
  constructor() {
    this.entries = [];
    this.positions = new Map();
  }
  due(now) { return this.entries[0]?.at <= now; }
  update(tx, key, at) {
    const index = this.positions.get(key);
    if (index !== undefined && this.entries[index].at === at) return;
    if (index !== undefined) this.remove(tx, key);
    if (at === null) return;
    const end = this.entries.length;
    tx.push(this.entries, {key, at});
    tx.put(this.positions, key, end);
    this.reorder(tx, end);
  }
  remove(tx, key) {
    const index = this.positions.get(key);
    if (index === undefined) return;
    const last = this.entries.length - 1;
    if (index !== last) this.swap(tx, index, last);
    tx.removeAt(this.entries, last);
    tx.delete(this.positions, key);
    if (index !== last) this.reorder(tx, index);
  }
  takeDue(tx, now) {
    const keys = [];
    while (this.due(now)) {
      const {key} = this.entries[0];
      this.remove(tx, key);
      keys.push(key);
    }
    return keys;
  }
  swap(tx, a, b) {
    const left = this.entries[a], right = this.entries[b];
    tx.setVar(this.entries, a, right);
    tx.setVar(this.entries, b, left);
    tx.put(this.positions, left.key, b);
    tx.put(this.positions, right.key, a);
  }
  reorder(tx, index) {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (this.entries[parent].at <= this.entries[index].at) break;
      this.swap(tx, index, parent);
      index = parent;
    }
    while (index * 2 + 1 < this.entries.length) {
      const left = index * 2 + 1, right = left + 1;
      const child = right < this.entries.length && this.entries[right].at < this.entries[left].at ? right : left;
      if (this.entries[index].at <= this.entries[child].at) break;
      this.swap(tx, index, child);
      index = child;
    }
  }
}
