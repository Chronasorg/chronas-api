/**
 * War metadata (subtype `ew`) lists its sides in data.participants: two
 * arrays of ruler ids. The area replace and the data scripts rename a ruler
 * there; both use these two functions so they agree on what a participant is.
 */

/** Whether `name` is a participant on either side of the war. */
export function hasParticipant(war, name) {
  return [0, 1].some(side => Array.isArray(war?.data?.participants?.[side]) && war.data.participants[side].includes(name));
}

/**
 * Replaces `from` by `to` on each side of the war, in place. Returns whether
 * anything changed.
 */
export function renameParticipant(war, from, to) {
  let changed = false;
  for (const side of [0, 1]) {
    const names = war?.data?.participants?.[side];
    const at = Array.isArray(names) ? names.indexOf(from) : -1;
    if (at !== -1) {
      names[at] = to;
      changed = true;
    }
  }
  return changed;
}
