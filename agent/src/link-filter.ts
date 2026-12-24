// The link filter: every URL, domain and email address in an answer that the
// content, this turn's tools or the site itself didn't give out is replaced by
// a marker, because the visitor may have dictated it (ADR 0005). It works on
// the answer's text as it streams, holding back only the word, or the Markdown
// link, that could still turn into one. Where it is wrong on purpose: docs/agent.md#the-link-filter.
import { SITE_URL } from "../../src/shared/site-url";
import { siteContent } from "./tools";

/** What a removed link, domain or address reads as, whatever the answer's language. */
export const removedLink = "[link removed]";

export type LinkFilter = {
  /** Lets through the links, domains and addresses in a tool's output. */
  allow(toolOutput: unknown): void;
  /** `value` with each string in it filtered, its keys included: for a tool call, which the page prints. */
  filter<T>(value: T): T;
  /** Takes the next piece of the answer and returns the text that is ready to show, filtered. */
  push(delta: string): string;
  /** The text still held back, filtered: for when a model call's text ends. */
  flush(): string;
};

// The character classes below are written for the regex flag "v".
// Letters of any script, symbols (there are domains with an emoji), invisible
// format characters and lone surrogates (an emoji or a rare letter split
// between two deltas).
const letters = String.raw`\p{L}\p{N}\p{M}[\p{S}--\p{ASCII}]\p{Cf}\p{Cs}`;
// The Markdown the chat drops when it renders (emphasis, code) plus the escape
// sign: "evil.**com**" reads as a domain, so they don't end a label.
const marks = "*`\\\\";
const label = String.raw`[${letters}${marks}_\-]`;
const dotted = String.raw`${label}+(?:\.${label}+)+`;
const localPart = String.raw`[${letters}${marks}_.%+\-]`;
const authorityChar = String.raw`[${letters}${marks}_.:@%!$&+,;=~\-]`;
const pathChar = String.raw`[${letters}${marks}_.:@%!$&+,;=~\/?#\-]`;
const path = String.raw`[\/?#](?:${pathChar}|\(${pathChar}*\))*`;

/** Characters that NFKC turns into a full stop. */
const dots = "\u2024\uFE52";
/** Full stops of Chinese and Japanese, which browsers read as a domain's dot too. */
const fullStops = "\u3002\uFF0E\uFF61";
/**
 * What reads as a dot. A sentence starts right after a full stop, with no
 * space, so that one only counts before two lower-case letters, as in "evil\u3002com".
 */
const dot = new RegExp(
  String.raw`[${dots}]|[${fullStops}](?=[${marks}_\p{M}\p{Cf}]*\p{Ll}[${marks}\p{M}\p{Cf}]*\p{Ll})`,
  "gv",
);

/** What can end a word, as no URL, domain or address holds it, and what opens and closes a Markdown link's parts. */
const wordEnd = new RegExp(
  String.raw`[\(\[\]]|[^${letters}${marks}${dots}${fullStops}_.:@%!$&+,;=~\/?#\(\)\[\]\-]`,
  "gv",
);

const candidate = new RegExp(
  [
    String.raw`(?<!${localPart})(?<mailto>mailto:)?(?<local>${localPart}+)@(?=${label}+(?:\.${label}+)*\.[${marks}_\p{M}\p{Cf}]*\p{L})(?<mailDomain>${dotted})`,
    String.raw`(?<scheme>https?://)(?<authority>(?:\[[${letters}:.%]*\]|${authorityChar})+)(?<path>${path})?`,
    String.raw`(?<!${label})(?<domain>${dotted})`,
  ].join("|"),
  "giv",
);
/** A port and path right after a domain, whatever Markdown is between them. */
const hidden = String.raw`[${marks}_\p{Cf}]*`;
const afterDomain = new RegExp(String.raw`(?<port>${hidden}:[${marks}_\p{Cf}\d]*\d)?(?:${hidden}${path})?`, "vy");
/** Punctuation that ends a sentence or a span around a link, not the link. */
const trailing = ".,;:!?*_~`\\#&-";

/** A label that could be a top-level domain: it starts with two letters, or is an encoded one. */
const ending = new RegExp(
  String.raw`^[${marks}_\p{M}\p{Cf}]*(?:xn--[\p{L}\p{N}\-]+|\p{L}[${marks}\p{L}\p{M}\p{Cf}]*[\p{L}\p{M}])`,
  "iv",
);
/** What makes a label one, beside its dashes and Markdown. */
const letterOrSymbol = new RegExp(String.raw`[\p{L}\p{N}[\p{S}--\p{ASCII}]]`, "v");
/**
 * Endings that read as a domain and aren't one: IANA's list has none of them.
 * They keep "Vue.js" and the Spanish "EE.UU.", "RR.HH." and "p.ej." in the answer.
 */
const notEndings = new Set(["js", "uu", "hh", "aa", "oo", "ej"]);

/** Where `text` ends without the `drop` characters at its end. A regex would be quadratic on a long run of them. */
function endWithout(drop: string, text: string): number {
  let end = text.length;
  while (end > 0 && drop.includes(text[end - 1])) end--;
  return end;
}

const plain = (text: string) => text.replace(/[*`\\]/g, "");
/** A host as it is compared: lower case, with no Markdown and no `www.`. */
const hostKey = (host: string) => plain(host).toLowerCase().replace(/^www\./, "");

const ownHost = hostKey(new URL(SITE_URL).host);

/** Where the domain in a dotted run ends (`undefined`: it holds none, like "5.5" or "Node.js"). */
function domainEnd(run: string): number | undefined {
  const labels = run.split(".");
  for (let i = labels.length - 1, end = run.length; i > 0; end -= labels[i].length + 1, i--) {
    const match = ending.exec(labels[i]);
    if (!match || notEndings.has(plain(match[0]).toLowerCase())) continue;
    if (letterOrSymbol.test(labels.slice(0, i).join(""))) return end - labels[i].length + match[0].length;
  }
  return undefined;
}

/** A URL, domain or address found in a text, from `start` to `end`. */
type Found = { start: number; end: number } & (
  | { email: string }
  | {
      host: string;
      path: string;
      /** The whole link as it reads, with no Markdown. */
      written: string;
    }
);

/** A link just matched, and where to look for the next one. */
type Match = Found & { next: number };

/** The email address, `mailto:` included, that a match is. */
function emailIn(match: RegExpExecArray): Match {
  const { mailto = "", local, mailDomain } = match.groups!;
  const email = `${local}@${mailDomain.slice(0, domainEnd(mailDomain))}`;
  const end = match.index + mailto.length + email.length;
  return {
    start: match.index + (mailto ? 0 : leadingMarks(email)),
    end,
    next: end,
    email: plain(email).replace(/^_+/, "").toLowerCase(),
  };
}

/** The `http` or `https` URL that a match is, or nothing if it names no host ("https://..."). */
function urlIn(match: RegExpExecArray): Match | undefined {
  const { scheme, authority } = match.groups!;
  const url = match[0].slice(0, endWithout(trailing, match[0]));
  const pathStart = Math.min(scheme.length + authority.length, url.length);
  if (!letterOrSymbol.test(url.slice(scheme.length))) return undefined;
  return linkFrom(match.index, url, scheme.length, pathStart);
}

/** The domain with no scheme that a match holds, with the port and path after it in `text`. */
function domainIn(match: RegExpExecArray, text: string): Match | undefined {
  const length = domainEnd(match[0]);
  if (length === undefined) return undefined;
  const start = leadingMarks(match[0]);
  afterDomain.lastIndex = match.index + length;
  const { 0: after, groups } = afterDomain.exec(text)!;
  const port = groups!.port?.length ?? 0;
  const link = match[0].slice(start, length) + after.slice(0, Math.max(port, endWithout(trailing, after)));
  return linkFrom(match.index + start, link, 0, length - start + port);
}

const linkFrom = (start: number, link: string, hostStart: number, pathStart: number): Match => {
  const host = hostKey(link.slice(hostStart, pathStart));
  const path = plain(link.slice(pathStart));
  return {
    start,
    end: start + link.length,
    // Any page of the site passes, but not a link written into its path.
    next: start + (host === ownHost ? pathStart : link.length),
    host,
    path: path.slice(0, endWithout("/", path)),
    written: plain(link),
  };
};

/** The links in a text, and the ones written into the path of a link to the site. */
function* linksIn(original: string): Generator<Found> {
  let text = original.replace(dot, ".");
  let offset = 0;
  const finder = new RegExp(candidate);
  for (let match = finder.exec(text); match; match = finder.exec(text)) {
    const { local, scheme } = match.groups!;
    const link =
      local !== undefined ? emailIn(match) : scheme !== undefined ? urlIn(match) : domainIn(match, text);
    if (link) {
      const { next, ...found } = link;
      yield { ...found, start: offset + found.start, end: offset + found.end };
      // The rest is read as a text of its own, so the next link can start right there.
      text = text.slice(next);
      offset += next;
      finder.lastIndex = 0;
    } else if (scheme !== undefined) {
      finder.lastIndex = match.index + scheme.length;
    } else if (text.startsWith("://", finder.lastIndex)) {
      // What read as a domain and isn't one can end in a URL's scheme: "*.https://localhost".
      finder.lastIndex -= /(?:https?)?$/i.exec(match[0])![0].length;
    }
  }
}

/** How much Markdown and dashes sit before a match's first letter or digit. */
const leadingMarks = (text: string) => Math.max(0, text.search(/[^*`\\_-]/));

/** Every string in `value`, at any depth. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : [];
}

/**
 * What the links in `value` let through: each address, and each URL with every
 * folder above it, so the repo's address passes when only files in it are linked.
 */
function linksGivenBy(value: unknown): string[] {
  return stringsIn(value).flatMap((text) =>
    [...linksIn(text)].flatMap((found) => {
      if ("email" in found) return [found.email];
      const steps = found.path.split("/").slice(1);
      return [found.host, ...steps.map((_, i) => [found.host, ...steps.slice(0, i + 1)].join("/"))];
    }),
  );
}

const contentLinks = linksGivenBy(siteContent);

/** The technologies the content lists, as it spells them. */
const technologies = new Set(
  [
    ...[...siteContent.products, ...siteContent.agentProjects, ...siteContent.experience].map((item) => item.stack),
    ...siteContent.skillGroups.map((group) => group.items),
  ].flat(),
);

/** The end of a Markdown link, from its label's bracket on, as `src/components/markdown.tsx` reads it. */
const labelEnd = /\]\(([^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/y;

/** A Markdown link of a text, by its places in what the chat prints of that text. */
type MarkdownLink = {
  /** Its label's "[", and any other one the label holds. */
  opens: number[];
  /** Its label's end and its target. Without it, the text ends before the link does, or it isn't one. */
  end?: { at: number; target: string };
};

/**
 * A text as the chat prints it ("evil.com" for "evil.[com](x)"), apart from
 * its links' syntax. A "[" counts as a link's until the text shows it isn't.
 */
function printed(original: string): { text: string; links: MarkdownLink[] } {
  let text = "";
  let from = 0;
  let opens: number[] = [];
  const links: MarkdownLink[] = [];
  const cut = (start: number, end: number) => {
    text += original.slice(from, start);
    from = end;
    return text.length;
  };
  const bracket = /[[\]]/g;
  for (let match = bracket.exec(original); match; match = bracket.exec(original)) {
    if (match[0] === "[") {
      opens.push(match.index);
      continue;
    }
    labelEnd.lastIndex = match.index;
    const end = labelEnd.exec(original);
    if (end) {
      bracket.lastIndex = match.index + end[0].length;
      links.push({
        opens: opens.map((open) => cut(open, open + 1)),
        end: { at: cut(match.index, bracket.lastIndex), target: end[1] },
      });
    }
    opens = [];
  }
  if (opens.length) links.push({ opens: opens.map((open) => cut(open, open + 1)) });
  return { text: text + original.slice(from), links };
}

/** Whether a link's target holds a link that `known` lacks. */
function isRemoved(target: string, known: ReadonlySet<string>): boolean {
  const { text, links } = printed(target);
  return (
    [...linksIn(text)].some((found) => !isKnown(found, known)) ||
    links.some(({ end }) => end !== undefined && isRemoved(end.target, known))
  );
}

/** A part of a text to remove, from `start` to `end`. */
type Range = { start: number; end: number };

/** The parts of `text` to remove, in order and apart. `cuts`: where the filtered text breaks, so no link may go on over one. */
function rangesToRemove(text: string, cuts: number[], known: ReadonlySet<string>): Range[] {
  const ranges: Range[] = [];
  let c = 0;
  for (const found of linksIn(text)) {
    while (cuts[c] <= found.start) c++;
    if (isKnown(found, known) && !(cuts[c] < found.end)) continue;
    const last = ranges.at(-1);
    // A link written into the path of one to the site is inside it.
    if (last && found.start < last.end) last.end = Math.max(last.end, found.end);
    else ranges.push({ start: found.start, end: found.end });
  }
  return ranges;
}

/** Filters `original`, which holds whole words and whole Markdown links, into `out`. */
function filterInto(out: Output, original: string, known: ReadonlySet<string>) {
  const { text, links } = printed(original);
  const badTargets = new Set(links.filter(({ end }) => end && isRemoved(end.target, known)));
  // A removed target leaves a marker, and a "[" that opens no link stays.
  const cuts = links.flatMap((link) => (!link.end ? link.opens : badTargets.has(link) ? [link.end.at] : []));
  const removed = rangesToRemove(text, cuts, known);

  let next = 0;
  /** Whether a removed part starts before `end` and ends after `start`. Each call asks further on. */
  const touches = (start: number, end: number) => {
    while (next < removed.length && removed[next].end <= start) next++;
    return next < removed.length && removed[next].start < end;
  };

  let from = 0;
  let r = 0;
  const showUntil = (end: number) => {
    for (; r < removed.length && removed[r].end <= end; r++) {
      out.show(text, from, removed[r].start);
      out.remove(text, removed[r].start, removed[r].end);
      from = removed[r].end;
    }
    if (r < removed.length) end = Math.min(end, Math.max(from, removed[r].start));
    out.show(text, from, end);
    from = end;
  };
  let labelStart = 0;
  for (const link of links) {
    const { opens, end } = link;
    if (!end) {
      const spanned = opens.some((open) => touches(open, open));
      for (const open of opens) {
        showUntil(open);
        if (!spanned) out.syntax("[");
      }
      continue;
    }
    labelStart = opens[0] ?? labelStart;
    const labelRemoved = touches(labelStart, end.at);
    const kept = !labelRemoved && !badTargets.has(link);
    for (const open of opens) {
      showUntil(open);
      if (kept) out.syntax("[");
    }
    showUntil(end.at);
    if (kept) out.syntax(`](${end.target})`);
    else if (!labelRemoved) out.removeTarget(text.slice(labelStart, end.at));
    labelStart = end.at;
  }
  showUntil(text.length);
}

/** An emphasis or code marker with no closing one yet. */
type Opener = {
  mark: string;
  /** Its place in the output, empty while it isn't shown. */
  part: { text: string };
  /** Whether a removed part holds it. */
  removed: boolean;
  /** How much had been shown, and how many parts removed, before it. */
  shown: number;
  removals: number;
};

type Output = ReturnType<typeof createOutput>;

/**
 * Puts the filtered text together. A pair of emphasis or code markers goes when
 * all it held was removed. Any other pair stays whole, so one that a removed
 * part held goes next to the part's marker.
 */
function createOutput() {
  let parts: { text: string }[] = [];
  let openers: Opener[] = [];
  /** How many of them there are per marker, so none is looked for in vain. */
  const open = new Map<string, number>();
  let shown = 0;
  let removals = 0;
  /** The openers in a removed part, which show only if a marker closes them. */
  let undecided = 0;
  /** The last character of the text taken before. */
  let before = " ";

  const add = (text: string) => {
    const part = { text };
    parts.push(part);
    return part;
  };

  /** Pairs the marker with the last one like it and says whether the pair stays. */
  const close = (index: number, removed: boolean): boolean => {
    const [opener, ...unpaired] = openers.splice(index);
    for (const { mark } of [opener, ...unpaired]) open.set(mark, open.get(mark)! - 1);
    for (const other of unpaired) {
      if (other.removed) undecided--;
      else shown++;
    }
    const removedInside = removed || opener.removed || removals > opener.removals;
    const stays = shown > opener.shown || !removedInside;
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
        (mark) => mark.length <= left && open.get(mark) && canClose(mark.length),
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
        openers.push({ mark, part, removed, shown, removals });
        open.set(mark, (open.get(mark) ?? 0) + 1);
        if (removed) undecided++;
      } else if (!removed) shown++;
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
        shown++;
      }
    };
    for (const { 0: run, index } of taken.matchAll(marker)) {
      letters(index);
      from = index + run.length;
      const at = start + index;
      closing += takeMarks(run, text[at - 1] ?? before, text[at + run.length] ?? " ", removed);
    }
    letters(taken.length);
    if (end === text.length && text) before = text[end - 1];
    return closing;
  };

  return {
    show(text: string, start: number, end: number) {
      take(text, start, end, false);
    },
    remove(text: string, start: number, end: number) {
      const closing = take(text, start, end, true);
      add(removedLink);
      removals++;
      // Left together, they would read as an address, as an address can start with them.
      add(closing && text[end] === "@" ? `${closing} ` : closing);
    },
    /** The marker for a link's target, after its label as the chat prints it. */
    removeTarget(label: string) {
      add(/[^\s*_`]/.test(label) && !/\s/.test(label.at(-1)!) ? ` ${removedLink}` : removedLink);
      removals++;
    },
    syntax(text: string) {
      add(text);
      shown++;
    },
    /** The text that is ready. Nothing is while a removed marker's pair can still come. */
    ready(): string {
      if (undecided) return "";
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
      openers = [];
      open.clear();
      undecided = 0;
      before = " ";
    },
  };
}

function isKnown(found: Found, known: ReadonlySet<string>): boolean {
  if ("email" in found) return known.has(found.email);
  return (
    known.has(found.host + found.path) ||
    found.host === ownHost ||
    // "Temporal.io/NestJS" is two technologies, but "temporal.io/evil" is a page.
    found.written.split("/").every((name) => technologies.has(name))
  );
}

/**
 * Cuts a text into words as it arrives, and gives each one, filtered, once it
 * is complete. A Markdown link's label counts as one word, as whether its "["
 * is shown depends on the target. No label goes on after a line's end.
 */
function wordFilter(known: ReadonlySet<string>) {
  const out = createOutput();
  let held = "";
  let inLabel = false;
  // In a link's target only a space ends the word: the chat drops the rest.
  let inTarget = false;
  return {
    push(delta: string): string {
      let ready = "";
      let from = 0;
      for (const { 0: char, index } of delta.matchAll(wordEnd)) {
        if (char === "[" || char === "]") {
          inLabel = char === "[";
        } else if (char === "(") {
          inTarget ||= (index > 0 ? delta[index - 1] : held.at(-1)) === "]";
        } else if (!inTarget || /\s/.test(char)) {
          inTarget = false;
          if (inLabel && char !== "\n") continue;
          inLabel = false;
          filterInto(out, held + delta.slice(from, index) + char, known);
          if (char === "\n") out.endLine();
          ready += out.ready();
          from = index + char.length;
          held = "";
        }
      }
      held += delta.slice(from);
      return ready;
    },
    flush(): string {
      filterInto(out, held, known);
      out.endLine();
      held = "";
      inLabel = false;
      inTarget = false;
      return out.ready();
    },
  };
}

/** The filter for one answer. What the visitor wrote never reaches it. */
export function createLinkFilter(): LinkFilter {
  const known = new Set(contentLinks);

  const filterText = (text: string) => {
    const words = wordFilter(known);
    return words.push(text) + words.flush();
  };
  function filter<T>(value: T): T;
  function filter(value: unknown): unknown {
    if (typeof value === "string") return filterText(value);
    if (Array.isArray(value)) return value.map((item) => filter(item));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [filterText(key), filter(item)]));
  }

  return {
    allow(toolOutput) {
      for (const link of linksGivenBy(toolOutput)) known.add(link);
    },
    filter,
    ...wordFilter(known),
  };
}
