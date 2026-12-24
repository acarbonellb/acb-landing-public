// The link filter's output: what it shows of an answer, with a marker for each
// removed part, and the emphasis and code marks around those parts. A pair of
// marks shows whole or not at all, so it is decided here which ones stay.

/** What a removed link, domain or address reads as, whatever the answer's language. */
export const removedLink = "[link removed]";

/**
 * How many characters of an answer the filter holds back at most, past the word
 * it is on, while a Markdown link's end may still come. The same number again
 * may wait for a removed mark's pair. A headline fits in it as a link's label;
 * the longest one with a space in the stored runs has 25. Counted in the text,
 * so the chunks don't matter.
 */
export const maxWait = 120;

/** An emphasis or code marker with no closing one yet. */
type Opener = {
  mark: string;
  /** Its place in the output, empty while it isn't shown. */
  part: { text: string };
  /** Whether a removed part holds it. */
  removed: boolean;
  /** How many pieces had been shown, and how many parts removed, before it. */
  shownBefore: number;
  removalsBefore: number;
};

export type FilteredText = ReturnType<typeof createFilteredText>;

/**
 * Puts the filtered text together. A pair of emphasis or code markers goes when
 * all it held was removed. Any other pair stays whole, so one that a removed
 * part held goes next to the part's marker.
 */
export function createFilteredText() {
  let parts: { text: string }[] = [];
  let openers: Opener[] = [];
  /** How many of them there are per marker, so none is looked for in vain. */
  const openerCounts = new Map<string, number>();
  let shownCount = 0;
  let removalCount = 0;
  /** The openers in a removed part, which show only if a marker closes them. */
  let undecided = 0;
  /** How many characters of the answer have come since the word that made it wait. */
  let waited = 0;
  let waiting = false;
  /** The last character of the text taken so far. */
  let lastChar = " ";

  const add = (text: string) => {
    const part = { text };
    parts.push(part);
    return part;
  };

  /** Leaves these openers unpaired. */
  const forget = (which: (opener: Opener) => boolean) => {
    for (const { mark, removed } of openers.filter(which)) {
      openerCounts.set(mark, openerCounts.get(mark)! - 1);
      if (removed) undecided--;
    }
    openers = openers.filter((opener) => !which(opener));
  };

  /** Pairs the marker with the last one like it and says whether the pair stays. */
  const close = (index: number, removed: boolean): boolean => {
    const [opener, ...unpaired] = openers.splice(index);
    for (const { mark } of [opener, ...unpaired]) openerCounts.set(mark, openerCounts.get(mark)! - 1);
    for (const other of unpaired) {
      if (other.removed) undecided--;
      else shownCount++;
    }
    const removedInside = removed || opener.removed || removalCount > opener.removalsBefore;
    const stays = shownCount > opener.shownBefore || !removedInside;
    opener.part.text = stays ? opener.mark : "";
    if (opener.removed) undecided--;
    return stays;
  };

  /** Takes a run of one marker character. Returns the closing markers to show after the removed part that holds it. */
  const takeMarks = (run: string, previous: string, following: string, removed: boolean): string => {
    const [char] = run;
    const code = char === "`";
    // As in the chat's Markdown: nothing but a single "_" minds the letters around it.
    const canClose = (size: number) => code || (/\S/.test(previous) && !(char === "_" && size === 1 && /\w/.test(following)));
    const canOpen = (size: number) => code || (/\S/.test(following) && !(char === "_" && size === 1 && /\w/.test(previous)));
    let closing = "";
    let left = run.length;
    while (left > 0) {
      const marks = (code ? [run] : [char + char, char]).filter(
        (mark) => mark.length <= left && openerCounts.get(mark) && canClose(mark.length),
      );
      if (!marks.length) break;
      // "**" is one marker when it can be, and "***" closes the innermost first.
      const index = openers.findLastIndex(({ mark }) => (left === 2 ? mark === marks[0] : marks.includes(mark)));
      const { mark } = openers[index];
      left -= mark.length;
      if (!close(index, removed)) continue;
      if (removed) closing += mark;
      else add(mark);
    }
    while (left > 0) {
      const size = code ? left : Math.min(2, left);
      left -= size;
      const mark = run.slice(0, size);
      const part = add(removed ? "" : mark);
      if (canOpen(size)) {
        openers.push({ mark, part, removed, shownBefore: shownCount, removalsBefore: removalCount });
        openerCounts.set(mark, (openerCounts.get(mark) ?? 0) + 1);
        if (removed) undecided++;
      } else if (!removed) shownCount++;
    }
    return closing;
  };

  /** Takes `text` from `start` to `end`. */
  const take = (text: string, start: number, end: number, removed: boolean): string => {
    const marker = /\*+|_+|`+/g;
    const taken = text.slice(start, end);
    let from = 0;
    let closing = "";
    const letters = (to: number) => {
      if (to > from && !removed) {
        add(taken.slice(from, to));
        shownCount++;
      }
    };
    for (const { 0: run, index } of taken.matchAll(marker)) {
      letters(index);
      from = index + run.length;
      const at = start + index;
      closing += takeMarks(run, text[at - 1] ?? lastChar, text[at + run.length] ?? " ", removed);
    }
    letters(taken.length);
    if (end === text.length && text) lastChar = text[end - 1];
    return closing;
  };

  return {
    show(text: string, start: number, end: number) {
      take(text, start, end, false);
    },
    remove(text: string, start: number, end: number) {
      const closing = take(text, start, end, true);
      add(removedLink);
      removalCount++;
      // Left together, they would read as an address, as an address can start with them.
      add(closing && text[end] === "@" ? `${closing} ` : closing);
    },
    /** The marker for a link's target, after its label as the chat prints it. */
    removeTarget(label: string) {
      add(/[^\s*_`]/.test(label) && !/\s/.test(label.at(-1)!) ? ` ${removedLink}` : removedLink);
      removalCount++;
    },
    syntax(text: string) {
      add(text);
      shownCount++;
    },
    /**
     * The text that is ready after a word, or a Markdown link, of `length`
     * characters. While a removed marker's pair can still come, nothing is, for
     * at most `maxWait` characters: then the marker counts as unpaired.
     */
    ready(length: number): string {
      waited = undecided && waiting ? waited + length : 0;
      waiting = undecided > 0;
      if (waiting && waited <= maxWait) return "";
      if (waiting) forget(({ removed }) => removed);
      let out = "";
      for (const { text } of parts) {
        // Left together, they would read as the end of a Markdown link.
        if (text.startsWith("(") && out.endsWith("]")) out += " ";
        out += text;
      }
      parts = [];
      return out;
    },
    /** Emphasis doesn't go on after a line's end. */
    endLine() {
      forget(() => true);
      lastChar = " ";
    },
  };
}
