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
  /** Takes the next piece of the answer and returns the text that is ready to show, filtered. */
  push(delta: string): string;
  /** The text still held back, filtered: for when a model call's text ends. */
  flush(): string;
};

// Letters of any script, invisible format characters and lone surrogates (an
// emoji or a rare letter split between two deltas).
const letters = String.raw`\p{L}\p{N}\p{M}\p{Cf}\p{Cs}`;
// The Markdown the chat drops when it renders (emphasis, code) plus the escape
// sign: "evil.**com**" reads as a domain, so they don't end a label.
const marks = "*`\\\\";
const label = String.raw`[${letters}${marks}_-]`;
const dotted = String.raw`${label}+(?:\.${label}+)+`;
const localPart = String.raw`[${letters}${marks}_.%+-]`;
const authorityChar = String.raw`[${letters}${marks}_.:@%!$&+,;=~-]`;
const pathChar = String.raw`[${letters}${marks}_.:@%!$&+,;=~/?#-]`;
const path = String.raw`[/?#](?:${pathChar}|\(${pathChar}*\))*`;

/** Ends the held text: no URL, domain or address can hold this character. */
const separator = new RegExp(String.raw`[^${letters}${marks}_.:@%!$&+,;=~/?#()[\]-]`, "u");

const candidate = new RegExp(
  [
    String.raw`(?<!${localPart})(?<mailto>mailto:)?(?<local>${localPart}+)@(?=${label}+(?:\.${label}+)*\.[${marks}_\p{Cf}]*\p{L})(?<mailDomain>${dotted})`,
    String.raw`(?<scheme>https?://)(?<authority>(?:\[[${letters}:.%]*\]|${authorityChar})+)(?<path>${path})?`,
    String.raw`(?<!${label})(?<domain>${dotted})`,
  ].join("|"),
  "giu",
);
/** A port and path right after a domain. */
const afterDomain = new RegExp(String.raw`(?::\d+)?(?:${path})?`, "uy");
/** Punctuation that ends a sentence or a span around a link, not the link. */
const trailing = ".,;:!?*_~`\\#&-";

/** A label that could be a top-level domain: it starts with two letters, or is an encoded one. */
const ending = new RegExp(
  String.raw`^[${marks}_\p{Cf}]*(?:xn--[\p{L}\p{N}-]+|\p{L}[${marks}\p{L}\p{M}\p{Cf}]*[\p{L}\p{M}])`,
  "iu",
);
/**
 * Endings that read as a domain and aren't one: IANA's list has none of them.
 * They keep "Vue.js" and the Spanish "EE.UU." and "RR.HH." in the answer.
 */
const notEndings = new Set(["js", "uu", "hh", "aa", "oo"]);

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
    if (/[\p{L}\p{N}]/u.test(labels.slice(0, i).join(""))) return end - labels[i].length + match[0].length;
  }
  return undefined;
}

/** A URL, domain or address found in a text, from `start` to `end`. */
type Found = { start: number; end: number } & (
  | { email: string }
  | { host: string; /** Where its path starts. */ pathStart: number; path: string }
);

/** The email address, `mailto:` included, that a match is. */
function emailIn(match: RegExpExecArray): Found {
  const { mailto = "", local, mailDomain } = match.groups!;
  const email = `${local}@${mailDomain.slice(0, domainEnd(mailDomain))}`;
  const end = match.index + mailto.length + email.length;
  return {
    start: match.index + (mailto ? 0 : leadingMarks(email)),
    end,
    email: plain(email).replace(/^_+/, "").toLowerCase(),
  };
}

/** The `http` or `https` URL that a match is, or nothing if it names no host ("https://..."). */
function urlIn(match: RegExpExecArray): Found | undefined {
  const { scheme, authority } = match.groups!;
  const url = match[0].slice(0, endWithout(trailing, match[0]));
  const pathStart = Math.min(scheme.length + authority.length, url.length);
  if (!/[\p{L}\p{N}]/u.test(url.slice(scheme.length))) return undefined;
  return linkFrom(match.index, url, scheme.length, pathStart);
}

/** The domain with no scheme that a match holds, with the port and path after it in `text`. */
function domainIn(match: RegExpExecArray, text: string): Found | undefined {
  const length = domainEnd(match[0]);
  if (length === undefined) return undefined;
  const start = leadingMarks(match[0]);
  afterDomain.lastIndex = match.index + length;
  const after = afterDomain.exec(text)?.[0] ?? "";
  const port = /^:\d+/.exec(after)?.[0].length ?? 0;
  const link = match[0].slice(start, length) + after.slice(0, Math.max(port, endWithout(trailing, after)));
  return linkFrom(match.index + start, link, 0, length - start + port);
}

const linkFrom = (start: number, link: string, hostStart: number, pathStart: number): Found => {
  const path = plain(link.slice(pathStart));
  return {
    start,
    end: start + link.length,
    host: hostKey(link.slice(hostStart, pathStart)),
    pathStart: start + pathStart,
    path: path.slice(0, endWithout("/", path)),
  };
};

function* linksIn(text: string): Generator<Found> {
  const finder = new RegExp(candidate);
  for (let match = finder.exec(text); match; match = finder.exec(text)) {
    const { local, scheme } = match.groups!;
    const found =
      local !== undefined ? emailIn(match) : scheme !== undefined ? urlIn(match) : domainIn(match, text);
    if (found) {
      finder.lastIndex = found.end;
      yield found;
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

/** The filter for one answer. What the visitor wrote never reaches it. */
export function createLinkFilter(): LinkFilter {
  const known = new Set(contentLinks);
  let held = "";

  function filtered(text: string): string {
    let out = "";
    let from = 0;
    for (const found of linksIn(text)) {
      out += text.slice(from, found.start);
      from = found.end;
      if ("email" in found) {
        out += known.has(found.email) ? text.slice(found.start, found.end) : removedLink;
      } else if (known.has(found.host + found.path)) {
        out += text.slice(found.start, found.end);
      } else if (found.host === ownHost) {
        // Any page of the site passes, but not a link written into its path.
        out += text.slice(found.start, found.pathStart) + filtered(text.slice(found.pathStart, found.end));
      } else {
        out += removedLink;
      }
    }
    return out + text.slice(from);
  }

  return {
    allow(toolOutput) {
      for (const link of linksGivenBy(toolOutput)) known.add(link);
    },
    push(delta) {
      const tail = delta.split(separator).at(-1)!;
      if (tail.length === delta.length) {
        held += delta;
        return "";
      }
      const ready = held + delta.slice(0, delta.length - tail.length);
      held = tail;
      return filtered(ready);
    },
    flush() {
      const text = held;
      held = "";
      return filtered(text);
    },
  };
}
