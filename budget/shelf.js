export class BriefShelf {
  #entries = new Map();
  #capacity;
  #now;
  #evicted = 0;
  #expired = 0;
  #claims = 0;

  constructor({ capacity, now }) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) {
      throw new RangeError('Invalid shelf capacity');
    }
    this.#capacity = capacity;
    this.#now = now;
  }

  #find(selection) {
    const entry = this.#entries.get(selection.key);
    if (!entry) {
      return null;
    }
    if (entry.expires <= this.#now() || entry.brief.revision !== selection.revision) {
      this.#entries.delete(selection.key);
      this.#expired++;
      return null;
    }
    return entry;
  }

  put(selection, brief, receipt) {
    if (brief.key !== selection.key || brief.revision !== selection.revision) {
      throw new Error('Cannot retain a different selection');
    }
    const at = this.#now();
    this.sweep();
    this.#entries.delete(selection.key);
    if (this.#entries.size >= this.#capacity) {
      const first = this.#entries.keys().next().value;
      this.#entries.delete(first);
      this.#evicted++;
    }
    this.#entries.set(selection.key, {
      brief,
      receipt,
      stored: at,
      expires: at + selection.ttlMs,
      uses: 0,
      lastUsed: null,
      claim: null,
      claimedAt: null,
    });
  }

  has(selection) {
    return Boolean(this.#find(selection));
  }

  /**
   * Low-level repeated consumption primitive. The navigation flow does not use
   * this anymore: an open reserves a body with claim() and only commit()s it
   * once the navigation is actually presented. Kept for direct shelf callers.
   */
  consume(selection) {
    const entry = this.#find(selection);
    if (!entry) {
      return null;
    }
    entry.uses++;
    entry.lastUsed = this.#now();
    return {
      brief: entry.brief,
      receipt: entry.receipt,
      ageMs: entry.lastUsed - entry.stored,
      ordinal: entry.uses,
    };
  }

  /**
   * Reserve the single retained body for one open attempt. The reservation is
   * tentative: while the attempt has not presented yet the body stays
   * available to the navigation that replaces it. release() returns the claim
   * to the pool; commit() spends the body exactly once, at presentation.
   */
  claim(selection, token = null) {
    const entry = this.#find(selection);
    if (!entry) {
      return null;
    }
    const claim = {
      id: ++this.#claims,
      key: selection.key,
      revision: selection.revision,
      receipt: entry.receipt,
      token,
    };
    entry.claim = claim;
    entry.claimedAt = this.#now();
    return {
      claim,
      brief: entry.brief,
      receipt: entry.receipt,
      ageMs: entry.claimedAt - entry.stored,
    };
  }

  /**
   * Fulfill a claimed retained body. The body backs exactly one presented
   * navigation, so the entry is removed. A stale or already released claim is
   * a no-op (the entry may have been discarded or replaced in the meantime).
   */
  commit(claim) {
    if (!claim) {
      return null;
    }
    const entry = this.#entries.get(claim.key);
    if (!entry || entry.claim?.id !== claim.id) {
      return null;
    }
    const usedAt = this.#now();
    entry.uses++;
    entry.lastUsed = usedAt;
    const record = {
      brief: entry.brief,
      receipt: entry.receipt,
      ageMs: entry.lastUsed - entry.stored,
      ordinal: entry.uses,
    };
    this.#entries.delete(claim.key);
    return record;
  }

  /** Return a tentative claim without spending the retained body. */
  release(claim) {
    if (!claim) {
      return false;
    }
    const entry = this.#entries.get(claim.key);
    if (!entry || entry.claim?.id !== claim.id) {
      return false;
    }
    entry.claim = null;
    entry.claimedAt = null;
    return true;
  }

  sweep() {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (entry.expires <= now) {
        this.#entries.delete(key);
        this.#expired++;
      }
    }
  }

  discard(key) {
    return this.#entries.delete(key);
  }

  snapshot() {
    this.sweep();
    const entries = [];
    let bytes = 0;
    for (const [key, entry] of this.#entries) {
      bytes += entry.brief.bytes;
      entries.push({
        key,
        revision: entry.brief.revision,
        bytes: entry.brief.bytes,
        receipt: entry.receipt,
        uses: entry.uses,
        claimed: Boolean(entry.claim),
        claimToken: entry.claim?.token ?? null,
        stored: entry.stored,
        expires: entry.expires,
        lastUsed: entry.lastUsed,
      });
    }
    return {
      capacity: this.#capacity,
      evicted: this.#evicted,
      expired: this.#expired,
      bytes,
      entries,
    };
  }
}
