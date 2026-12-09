import { ObjectId, type Db } from 'mongodb';

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }

    const val = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof ObjectId) && !(cond instanceof Date)) {
      if ('$in' in cond && Array.isArray(cond.$in)) {
        const strVal = val instanceof ObjectId ? val.toString() : val;
        const ok = cond.$in.some((item: any) =>
          item instanceof ObjectId ? item.toString() === strVal : item === strVal
        );
        if (!ok) return false;
        continue;
      }
      if ('$gt' in cond || '$gte' in cond || '$lt' in cond || '$lte' in cond) {
        const cmpVal = val instanceof Date ? val.getTime() : val;
        if ('$gt' in cond) {
          const rhs = cond.$gt instanceof Date ? cond.$gt.getTime() : cond.$gt;
          if (!(cmpVal > rhs)) return false;
        }
        if ('$gte' in cond) {
          const rhs = cond.$gte instanceof Date ? cond.$gte.getTime() : cond.$gte;
          if (!(cmpVal >= rhs)) return false;
        }
        if ('$lt' in cond) {
          const rhs = cond.$lt instanceof Date ? cond.$lt.getTime() : cond.$lt;
          if (!(cmpVal < rhs)) return false;
        }
        if ('$lte' in cond) {
          const rhs = cond.$lte instanceof Date ? cond.$lte.getTime() : cond.$lte;
          if (!(cmpVal <= rhs)) return false;
        }
        continue;
      }
      if ('$regex' in cond) {
        const re =
          cond.$regex instanceof RegExp
            ? cond.$regex
            : new RegExp(String(cond.$regex), cond.$options ?? 'i');
        if (!re.test(String(val ?? ''))) return false;
        continue;
      }
    }

    if (val instanceof ObjectId && cond instanceof ObjectId) {
      if (!val.equals(cond)) return false;
    } else if (Array.isArray(val) && !(cond instanceof ObjectId)) {
      if (!val.includes(cond)) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

class InMemoryCollection {
  private docs: Array<Record<string, any>> = [];

  async insertOne(doc: Record<string, any>) {
    const _id = doc._id ?? new ObjectId();
    const stored = { ...doc, _id };
    this.docs.push(stored);
    return { acknowledged: true, insertedId: _id };
  }

  async findOne(filter: Record<string, any>) {
    return this.docs.find((d) => matchesFilter(d, filter)) ?? null;
  }

  find(filter: Record<string, any> = {}) {
    let docs = this.docs.filter((d) => matchesFilter(d, filter));
    let skipN = 0;
    let limitN: number | null = null;
    const cursor = {
      sort: (sortSpec: Record<string, 1 | -1>) => {
        docs = [...docs].sort((a, b) => {
          for (const [field, dir] of Object.entries(sortSpec)) {
            const av = a[field] instanceof Date ? a[field].getTime() : a[field];
            const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
            if (av < bv) return -1 * dir;
            if (av > bv) return 1 * dir;
          }
          return 0;
        });
        return cursor;
      },
      skip: (n: number) => {
        skipN = Math.max(0, n);
        return cursor;
      },
      limit: (n: number) => {
        limitN = Math.max(0, n);
        return cursor;
      },
      toArray: async () => {
        const sliced = docs.slice(skipN);
        return limitN !== null ? sliced.slice(0, limitN) : sliced;
      },
    };
    return cursor;
  }

  async countDocuments(filter: Record<string, any> = {}) {
    return this.docs.filter((d) => matchesFilter(d, filter)).length;
  }

  async findOneAndUpdate(
    filter: Record<string, any>,
    update: {
      $set?: Record<string, any>;
      $setOnInsert?: Record<string, any>;
      $inc?: Record<string, number>;
      $addToSet?: Record<string, any>;
      $pull?: Record<string, any>;
    },
    options?: { upsert?: boolean; returnDocument?: 'before' | 'after' }
  ) {
    let idx = this.docs.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) {
      if (!options?.upsert) return null;
      const inserted: Record<string, any> = {
        _id: new ObjectId(),
        ...filter,
        ...(update.$setOnInsert ?? {}),
        ...(update.$set ?? {}),
      };
      this.docs.push(inserted);
      return options?.returnDocument === 'after' ? inserted : null;
    }

    const before = { ...this.docs[idx] };
    const next = { ...this.docs[idx], ...(update.$set ?? {}) };
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        next[k] = (Number(next[k]) || 0) + v;
      }
    }
    if (update.$addToSet) {
      for (const [k, v] of Object.entries(update.$addToSet)) {
        const arr = Array.isArray(next[k]) ? [...next[k]] : [];
        if (!arr.includes(v)) arr.push(v);
        next[k] = arr;
      }
    }
    if (update.$pull) {
      for (const [k, v] of Object.entries(update.$pull)) {
        const arr = Array.isArray(next[k]) ? next[k] : [];
        next[k] = arr.filter((item: any) => item !== v);
      }
    }
    this.docs[idx] = next;
    return options?.returnDocument === 'before' ? before : this.docs[idx];
  }

  async updateOne(
    filter: Record<string, any>,
    update: { $set?: Record<string, any>; $inc?: Record<string, number> }
  ) {
    const idx = this.docs.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
    const next = { ...this.docs[idx], ...(update.$set ?? {}) };
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        next[k] = (Number(next[k]) || 0) + v;
      }
    }
    this.docs[idx] = next;
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async deleteOne(filter: Record<string, any>) {
    const idx = this.docs.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) return { deletedCount: 0 };
    this.docs.splice(idx, 1);
    return { deletedCount: 1 };
  }

  async createIndex() {
    return 'idx';
  }
}

export function createMockDb(): Db {
  const collections = new Map<string, InMemoryCollection>();
  return {
    collection: (name: string) => {
      if (!collections.has(name)) {
        collections.set(name, new InMemoryCollection());
      }
      return collections.get(name)!;
    },
  } as unknown as Db;
}
