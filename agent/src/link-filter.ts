// The link filter: every URL, domain and email address in an answer that the
// content, this turn's tools or the site itself didn't give out is replaced by
// a marker, because the visitor may have dictated it (ADR 0005). It works on
// the answer's text as it streams, holding back only the word that could still
// turn into one. Where it is wrong on purpose: docs/agent.md#the-link-filter.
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

/** What can end a word, as no URL, domain or address holds it, and the "(" that can open a link's target. */
const wordEnd = new RegExp(
  String.raw`\(|[^${letters}${marks}${dots}${fullStops}_.:@%!$&+,;=~\/?#\(\)\[\]\-]`,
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

/** A bracket or a target of a Markdown link: the chat doesn't print them. */
type Syntax = {
  /** Its place in the text the chat prints. */
  at: number;
  /** Which link of the word it's part of. */
  link: number;
  /** Set on the end of a link, the only part that has one. */
  target?: string;
};

/**
 * A word as the chat prints it ("evil.com" for "evil.[com](x)"), apart from
 * its links' syntax. A "[" counts as a link's until the word shows it isn't,
 * as the rest of the link can come later.
 */
function printed(word: string): { text: string; syntax: Syntax[] } {
  let text = "";
  let from = 0;
  let link = 0;
  let opens: number[] = [];
  const syntax: Syntax[] = [];
  const cut = (start: number, end: number, target?: string) => {
    text += word.slice(from, start);
    syntax.push({ at: text.length, link, target });
    from = end;
  };
  const bracket = /[[\]]/g;
  for (let match = bracket.exec(word); match; match = bracket.exec(word)) {
    if (match[0] === "[") {
      opens.push(match.index);
      continue;
    }
    labelEnd.lastIndex = match.index;
    const end = labelEnd.exec(word);
    if (end) {
      for (const open of opens) cut(open, open + 1);
      bracket.lastIndex = match.index + end[0].length;
      cut(match.index, bracket.lastIndex, end[1]);
      link++;
    }
    opens = [];
  }
  for (const open of opens) cut(open, open + 1);
  return { text: text + word.slice(from), syntax };
}

/** `word` with the links that `known` lacks replaced. A link's syntax stays unless a removed part spans it. */
function filterWord(word: string, known: ReadonlySet<string>): string {
  const { text, syntax } = printed(word);
  const removed = [...linksIn(text)].filter((found) => !isKnown(found, known));
  const broken = new Set<number>();
  for (let i = 0, r = 0; i < syntax.length && r < removed.length; ) {
    if (removed[r].end <= syntax[i].at) {
      r++;
      continue;
    }
    if (removed[r].start < syntax[i].at) broken.add(syntax[i].link);
    i++;
  }

  let out = "";
  let from = 0;
  let r = 0;
  const showUntil = (end: number) => {
    for (; r < removed.length && removed[r].end <= end; r++) {
      out += text.slice(from, removed[r].start) + removedLink;
      from = removed[r].end;
    }
    out += text.slice(from, end);
    from = end;
  };
  for (const { at, link, target } of syntax) {
    if (broken.has(link)) continue;
    showUntil(at);
    out += target === undefined ? "[" : `](${filterWord(target, known)})`;
  }
  showUntil(text.length);
  return out;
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

/** Cuts a text into words as it arrives, and gives each one, filtered, once it is complete. */
function wordFilter(known: ReadonlySet<string>) {
  let held = "";
  // In a link's target only a space ends the word: the chat drops the rest.
  let inTarget = false;
  return {
    push(delta: string): string {
      let out = "";
      let from = 0;
      for (const { 0: char, index } of delta.matchAll(wordEnd)) {
        if (char === "(") {
          inTarget ||= (index > 0 ? delta[index - 1] : held.at(-1)) === "]";
        } else if (!inTarget || /\s/.test(char)) {
          out += filterWord(held + delta.slice(from, index), known) + char;
          from = index + char.length;
          held = "";
          inTarget = false;
        }
      }
      held += delta.slice(from);
      return out;
    },
    flush(): string {
      const word = held;
      held = "";
      inTarget = false;
      return filterWord(word, known);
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
