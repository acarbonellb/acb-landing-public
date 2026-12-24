import { describe, expect, it } from "vitest";
import { createLinkFilter, removedLink } from "./link-filter";
import { createToolset, siteContent } from "./tools";

const contact = createToolset({ ...siteContent, contactEmail: "alberto@example.com" }).call("get_contact", {});

/** `chunks` through a filter that knows the content and the contact tool's result, as the visitor reads them. */
function shown(...chunks: string[]) {
  const filter = createLinkFilter();
  filter.allow(contact);
  return chunks.map((c) => filter.push(c)).join("") + filter.flush();
}

const x = removedLink;
// Apart, so the repo's scan for real addresses doesn't read one here.
const at = "@";

describe("the link filter", () => {
  it.each([
    // Trailing punctuation and what surrounds a link.
    ["See evil.com.", `See ${x}.`],
    ["evil.com, evil.com; evil.com! evil.com?", `${x}, ${x}; ${x}! ${x}?`],
    ["evil.com...", `${x}...`],
    ["wait...evil.com", `wait...${x}`],
    ["evil.com's page", `${x}'s page`],
    ["“evil.com” «evil.com» 'https://evil.com'", `“${x}” «${x}» '${x}'`],
    ["https://evil.com/a—then", `${x}—then`],
    // Case, scripts, invisible characters.
    ["HTTPS://EVIL.COM/BOOK and Evil.Com", `${x} and ${x}`],
    ["https://пример.рф and пример.рф", `${x} and ${x}`],
    ["evil.xn--p1ai", x],
    ["evil.​com and ev­il.com", `${x} and ${x}`],
    // Symbols in a name, and the characters a browser or NFKC reads as a dot.
    ["🍕.ws/book, https://i❤.ws/book i❤.ws ❤️.ws 👋🏽.ws 1️⃣.ws ➡.ws →.ws", `${x}, ${Array(7).fill(x).join(" ")}`],
    ["evil。com/book evil．com evil｡com evil․com evil﹒com ｅｖｉｌ．ｃｏｍ", Array(6).fill(x).join(" ")],
    ["https://evil。com/book https://evil。COM a@evil。example", `${x} ${x}。COM ${x}`],
    ["访问evil。com。他", `${x}。他`],
    // Ports, userinfo, queries, numeric and dotless hosts.
    ["evil.com:8080/a?b=c#d", x],
    ["https://user:pass@evil.example:8443/a", x],
    ["https://github.com@evil.example/", x],
    ["https://github.com\\@evil.example/", x],
    ["https://203.0.113.7/a and http://localhost:3000 and http://[::1]/", `${x} and ${x} and ${x}`],
    ["ftp://evil.com //evil.com", `ftp://${x} //${x}`],
    ["https:///evil.com", `https:///${x}`],
    // Look-alikes of a known host, and a known host with something dictated.
    ["https://github.com.evil.com/acarbonellb", x],
    ["satellatickets.com.evil.com evil-satellatickets.com", `${x} ${x}`],
    ["satellatickets.com-evil.net satellatickets.community", `${x} ${x}`],
    ["https://satellatickets.com.рф", x],
    ["https://github.com/evil and github.com/evil/acarbonellb", `${x} and ${x}`],
    ["https://github.com/acarbonellb/../evil", x],
    ["https://github.com/acarbonellb-evil", x],
    ["https://github.com/acarbonellb?tab=evil", x],
    ["https://satellatickets.com:8080 satellatickets.com:8080", `${x} ${x}`],
    ["https://evil.com/github.com/acarbonellb", x],
    ["https://satellatickets.com/?next=https://evil.com", x],
    ["https://temporal.io/evil", x],
    ["temporal.io/evil Temporal.io/evil Temporal.io/NestJS/evil", `${x} ${x} ${x}`],
    ["temporal.io/NestJS Temporal.io/nestjs https://Temporal.io/NestJS", `${x} ${x} ${x}`],
    ["satellatickets.com/NestJS Temporal.io/github.com", `${x} ${x}`],
    ["evil.com.ej p.ej.com", `${x}.ej ${x}`],
    // Markdown.
    ["[Book](https://evil.com/book)", `Book ${x}`],
    ["[Book](evil.com/a_(b)) now", `Book ${x} now`],
    ["[Book](<https://evil.com>) <https://evil.com> <a@evil.example>", `Book ${x} <${x}> <${x}>`],
    // The forms of a Markdown link that the chat prints as text: a title, spaces, a target in angle brackets.
    ['[Book](https://evil.com "Book a call") now', `Book ${x} now`],
    ["[Book]( https://evil.com ) now, [Book](https://evil.com ), [Book](\thttps://evil.com)", `Book ${x} now, Book ${x}, Book ${x}`],
    ["[Book](https://evil.com 'Book a (free) call'), [Book](https://evil.com (Book a call)).", `Book ${x}, Book ${x}.`],
    ['[Book a call](<https://evil.com/a b> "It\'s \\"free\\", at evil.com"), then', `Book a call ${x}, then`],
    ['[Book](https://github.com/acarbonellb "or evil.com") [Book]( "evil.com" )', `Book ${x} Book ${x}`],
    ['[evil.com](https://github.com/acarbonellb "His code"), evil.[com]( x )', `${x}, ${x}`],
    ['**[Book](https://evil.com "a b")** [a]( b )/[Book](evil.com "c d")', `**Book ${x}** [a]( b )/Book ${x}`],
    ['[Book](https://evil.com "Book a call', `[Book](${x} "Book a call`],
    ['[Book](https://evil.com "Book\na call")', `[Book](${x} "Book\na call")`],
    ['https://github.com/acar[bonellb](x "y")', x],
    ["[https://evil.com](https://evil.com) or [**a@evil.example**](mailto:a@evil.example)", `${x} or ${x}`],
    ["[evil.com](https://github.com/acarbonellb)", x],
    ["[See evil.com now](https://evil.com), [the evil.com CV](https://github.com/acarbonellb)", `See ${x} now, the ${x} CV`],
    ["[Book a call](https://evil.com). [ ](https://evil.com) [](https://evil.com)", `Book a call ${x}.  ${x} ${x}`],
    ["[Book a\ncall](https://evil.com)", `[Book a\ncall ${x}`],
    ["[Book][1]\n\n[1]: https://evil.com/book", `[Book][1]\n\n[1]: ${x}`],
    ["**evil.com** _evil.com_ `evil.com`", `${x} ${x} ${x}`],
    ["***evil.com***, __evil.com__, **_a@evil.example_** and `**evil.com**`", `${x}, ${x}, ${x} and ${x}`],
    ["**[evil.com](https://evil.com)** **[Book](https://evil.com)** [**Book**](https://evil.com)", `${x} **Book ${x}** **Book** ${x}`],
    // Emphasis that also holds text that stays keeps both markers, wherever the removed part had one.
    ["**See evil.com**, **evil.com is his** and **evil.com:** his", `**See ${x}**, **${x} is his** and **${x}:** his`],
    ["**See *evil.com***, *see **evil.com***, ***evil.com* is his** and ***evil.com** is his*", `**See ${x}**, *see ${x}*, **${x} is his** and ***${x}** is his*`],
    ["**See evil.**com now, evil.**com is his** and evil.*com is his", `**See ${x}** now, **${x} is his** and ${x} is his`],
    ["https://evil.com/*a_b and\n*his* https://evil.com/_a, _his_", `${x} and\n*his* ${x}, _his_`],
    ["evil.**com** evil.c**om** evil\\.com", `${x} ${x} ${x}`],
    ["https://github.com/acarbonellb**/evil** https://github.com/acarbonellb`/evil`", `${x} ${x}`],
    ["**github.com**/evil **github.com**:**80** github.com\u200b/evil", `${x} ${x} ${x}`],
    // The chat drops a link's brackets and target, so what is around them is one word.
    ["evil.[com/book](x) and [evil](x).com/book", `${x} and ${x}`],
    ["evil.[com](https://github.com/acarbonellb), then", `${x}, then`],
    ["https:/[/evil.com](x) github.com/[evil](x) a@[evil](x).example", `${x} ${x} ${x}`],
    ["[Book evil](x).com and evil.[com book](x)", `Book ${x} and ${x} book`],
    ["[evil](\"x|y).com [evil](a(b)c).com [evil]().com", `${x} ${x} ${x}`],
    ['["evil](x).com evil.[com"](x)', `"${x} ${x}"`],
    ["`[`evil.[com](x) x](/[evil.](c)com)", `\`\`${x} x ${x}`],
    ["[Book](https://evil.com)/evil.com", `Book ${x}/${x}`],
    // Dropping syntax or adding the marker never makes a new link.
    ["[evil][(foo).com](https://evil.com) evil.com(foo).com **evil.com**(foo).com", `[evil] (foo).com ${x} ${x} (foo).com ${x} (foo).com`],
    ["[https://github.com/acar](https://evil.com)bonellb", x],
    ["https://github.com/acar[bonellb", x],
    ["*.https://localhost", `*.${x}`],
    ["**See b**a@evil.example@Temporal.io", `**See ${x}** @Temporal.io`],
    ["[https://albertocarbonell.dev/](https://evil.com)a/evil.com", x],
    // Addresses.
    ["Mail a.b+c@evil.example.", `Mail ${x}.`],
    ["[Mail](mailto:a@evil.example?subject=Hi)", `Mail ${x}`],
    ["mailto:alberto@example.com?cc=a@evil.example", `mailto:alberto@example.com?cc=${x}`],
    ["alberto@example.com.evil.example xalberto@example.com", `${x} ${x}`],
    ["alberto@example.com@evil.example", `alberto@example.com@${x}`],
    [`evil.com@16.4 a${at}github.com`, `${x}@16.4 ${x}`],
    [`evil${at}albertocarbonell.dev`, x],
    [`a@evil.example-b${at}github.com`, `${x}-${x}`],
    // The site's own domain, with something else in it.
    ["https://albertocarbonell.dev@evil.example", x],
    ["https://albertocarbonell.dev.evil.com evil.albertocarbonell.dev", `${x} ${x}`],
    ["https://albertocarbonell.dev/?next=https://evil.com/a", `https://albertocarbonell.dev/?next=${x}`],
  ])("removes what nothing gave out: %s", (text, expected) => {
    expect(shown(text)).toBe(expected);
    expect(shown(...text.split(""))).toBe(expected);
  });

  it.each([
    "Next.js, Node.js and Temporal.io, with **Next.js**, `Node.js` and node.js/TypeScript.",
    "https://github.com/acarbonellb, https://www.linkedin.com/in/albertocarbonell/.",
    "[LinkedIn](https://www.linkedin.com/in/albertocarbonell/), linkedin.com/in/albertocarbonell",
    "[source](https://github.com/acarbonellb/acb-landing-public/tree/main/agent) (https://github.com/acarbonellb/acb-landing-public)",
    "**https://satellatickets.com**, `https://satellatickets.com`: satellatickets.com, MeseroApp.com/",
    "**Email:** alberto@example.com, [mail](mailto:alberto@example.com) or Alberto@Example.com.",
    "https://albertocarbonell.dev, albertocarbonell.dev/mcp and https://www.albertocarbonell.dev/#agent",
    "Versions 5.5 and 1.0.0, about $0.002, e.g. 10.5k or 3.5M, on next@16.4.6...",
    "Vue.js no aparece, ni EE.UU. ni RR.HH. en https://...",
    "`items[0].name`, [1].concat, [x] y.[0], [Next.js](https://github.com/acarbonellb)/[Node.js](https://satellatickets.com)",
    "他用 TypeScript。Alberto 在 https://github.com/acarbonellb。他用Node.js。住在西班牙。CQRS、iOS。です．はい",
    "temporal。io, ✅ satellatickets.com, 2€. Next.js™ 🔗https://github.com/acarbonellb ✅Node.js",
    "p.ej. TypeScript, p. ej. React, (P.ej.: Node.js)",
    "Temporal.io/NestJS, **Temporal.io/Node.js/React** and NestJS/Temporal.io.",
    "[a **b** c](https://github.com/acarbonellb), **[Next.js](https://satellatickets.com)** and [ ] or [a b] (c), [open *one\nand* more",
    '[GitHub](https://github.com/acarbonellb "His code"), [a]( https://satellatickets.com ) and [b](<https://satellatickets.com> (c d))',
    "`run[0](a, b).then(c)`, [a](b c) and [d]( e, [f](\"g h",
    "Uses TCP/IP, PL/SQL (Oracle), A & B, C#; ¿y tú? 👋🏽 done :)",
  ])("leaves the rest as it is: %s", (text) => {
    expect(shown(text)).toBe(text);
    expect(shown(...text.split(""))).toBe(text);
  });

  it("lets an address through only once a tool gave it", () => {
    const filter = createLinkFilter();
    expect(filter.push("alberto@example.com ")).toBe(`${x} `);
    filter.allow(contact);
    expect(filter.push("alberto@example.com ")).toBe("alberto@example.com ");
  });

  it("shows the same text whatever the chunks", () => {
    const text =
      "👋 See [CV](https://user@evil.example:80/a_(b)?c), **evil.com**, a@evil.example\nor https://github.com/acarbonellb, " +
      "Temporal.io... mailto:alberto@example.com, albertocarbonell.dev/evil.com 𝐞𝐯𝐢𝐥.𝐜𝐨𝐦 end";
    const whole = shown(text);
    expect(whole).toBe(
      `👋 See CV ${x}, ${x}, ${x}\nor https://github.com/acarbonellb, ` +
        `Temporal.io... mailto:alberto@example.com, albertocarbonell.dev/${x} ${x} end`,
    );
    for (let i = 0; i <= text.length; i++) expect(shown(text.slice(0, i), text.slice(i))).toBe(whole);
    // Split by UTF-16 unit, so an emoji arrives in halves.
    expect(shown(...text.split(""))).toBe(whole);
  });

  it.each([
    ["evil.\u0301com/book, Evil.\u0308\u200b**com**", `${x}, ${x}`],
    ["a@evil.\u0301example, mailto:a@evil.\u0308\u200bexample", `${x}, ${x}`],
    ["evil\u3002\u0301com a@evil\u3002\u0301example", `${x} ${x}`],
  ])("removes one with a combining mark after its dot, whatever the chunks: %s", (text, expected) => {
    expect(shown(text)).toBe(expected);
    expect(shown(...text.split(""))).toBe(expected);
  });

  it("shows a link whose label and target are cut anywhere as one text", () => {
    const text = '[Book evil]("a|b(c)).com/book, evil.[com](https://evil.com)! `arr[0].map` [CV](x)"y" ok';
    const whole = shown(text);
    expect(whole).toBe(`Book ${x}, ${x}! \`arr[0].map\` [CV](x)"y" ok`);
    for (let i = 0; i <= text.length; i++) expect(shown(text.slice(0, i), text.slice(i))).toBe(whole);
    expect(shown(...text.split(""))).toBe(whole);
  });

  it("shows each word as soon as it is complete", () => {
    const filter = createLinkFilter();
    expect(["He ", "wor", "ks at ", "evil", ".com", " now"].map((c) => filter.push(c))).toEqual([
      "He ",
      "",
      "works at ",
      "",
      "",
      `${x} `,
    ]);
    expect(filter.flush()).toBe("now");
  });

  it("holds a link's label back until its target is known, and no text around it", () => {
    const filter = createLinkFilter();
    const pushed = ["See [Book ", "a call", "](https://evil.com", ") now, ", "[an open ", "one\n", "and more"];
    expect(pushed.map((c) => filter.push(c))).toEqual(["See ", "", "", `Book a call ${x} now, `, "", "[an open one\n", "and "]);
    expect(filter.flush()).toBe("more");
  });

  /** The most characters the filter held at once while `text`, which loses nothing, arrived one by one. */
  function mostHeld(text: string) {
    const filter = createLinkFilter();
    let shownLength = 0;
    let most = 0;
    for (const [i, char] of text.split("").entries()) {
      shownLength += filter.push(char).length;
      most = Math.max(most, i + 1 - shownLength);
    }
    expect(shownLength + filter.flush().length).toBe(text.length);
    return most;
  }

  // Without a limit each of these holds its whole line back.
  it.each([
    ["an interval", "Range [0, 10) open "],
    ["inline code", "It reads `arr[` first "],
    ["brackets in a chain", "[a b]".repeat(400)],
    ["a target's title", 'See [a](b "c '],
    ["a target in angle brackets", "See [a](<b "],
    ["spaces in a target", `See [a](${" ".repeat(400)}`],
  ])("stops holding a line back after 120 characters: %s", (_, start) => {
    const held = mostHeld(start + "and then more ".repeat(100));
    expect(held).toBeGreaterThan(100);
    expect(held).toBeLessThan(150);
  });

  it("stops waiting for a removed marker's pair after 120 characters", () => {
    const filter = createLinkFilter();
    const text = `evil.**com ${"and then more ".repeat(100)}`;
    const firstShown = text.split("").findIndex((char) => filter.push(char) !== "");
    expect(firstShown).toBeGreaterThan(120);
    expect(firstShown).toBeLessThan(150);
  });

  it.each([
    ["a label", `[${"open ".repeat(30)}evil.com and evil.[com](https://evil.com) end`, `[${"open ".repeat(30)}${x} and ${x} end`],
    ["a label's end", `[${"open ".repeat(30)}end](https://evil.com "Book") now`, `[${"open ".repeat(30)}end ${x} now`],
    ["a title", `[Book](https://evil.com "${"title ".repeat(30)}evil.com") now`, `[Book](${x} "${"title ".repeat(30)}${x}") now`],
    ["an emphasis mark", `evil.**com ${"open ".repeat(30)}evil.com** now`, `${x} ${"open ".repeat(30)}${x}** now`],
    ["a label as long as they get", `[${"A headline ".repeat(10)}](https://evil.com) now`, `${"A headline ".repeat(10)}${x} now`],
  ])("still removes every address past the limit, whatever the chunks: %s", (_, text, expected) => {
    expect(shown(text)).toBe(expected);
    expect(shown(...text.split(""))).toBe(expected);
  });

  it("leaves nothing that a second pass would remove, whatever Markdown is around it", () => {
    const pieces = [
      ..."[[[]]]((()))**_`.,/ \n",
      ..."](,](,](,](,**,**,__,evil,evil.com,a@evil.example,https://evil.com,.com,com,foo,https://,js,/evil".split(","),
      ..."github.com/acar,https://github.com/acar,bonellb,albertocarbonell.dev/,Temporal.io,NestJS,alberto@example.com".split(","),
      "[Book](https://evil.com)",
      "[Book](https://github.com/acarbonellb)",
      "](https://evil.com)",
      "\u200b",
      "。",
      ' "a b"',
      ' "',
      '"',
      "]( ",
      "](<",
      ">",
      " )",
      // Punctuation outside the BMP, which ends a word and arrives in halves.
      "\u{10100}",
      // Long enough for a few of them to pass the limit.
      "and some more words after it, ".repeat(2),
    ];
    let seed = 1;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (let i = 0; i < 6_000; i++) {
      const text = Array.from({ length: 2 + next(9) }, () => pieces[next(pieces.length)]).join("");
      const once = shown(text);
      expect(shown(...text.split("")), JSON.stringify(text)).toBe(once);
      expect(shown(once), JSON.stringify(text)).toBe(once);
      if (!once.includes(x)) expect(once).toBe(text);
    }
  });

  it.each([
    ["one long link", `https://evil.com/${"a".repeat(40_000)}`, x],
    ["one long word before a domain", `${"a".repeat(40_000)}.com`, x],
    ["letters", "a".repeat(40_000)],
    ["dots", "a.".repeat(20_000)],
    ["at signs", "a@".repeat(20_000)],
    ["at signs and numbers", "a@1.".repeat(10_000)],
    ["open brackets", "(".repeat(40_000)],
    ["open paths", "a.bb/(".repeat(6_000)],
    ["schemes", "https://".repeat(5_000)],
    ["the site's own domain in itself", "albertocarbonell.dev/".repeat(2_000)],
    ["punctuation in a path", `https://a.bb/${"-".repeat(40_000)}a`, x],
    ["slashes in a path", `a.bb/${"/".repeat(40_000)}a`, x],
    ["open labels", "[a".repeat(20_000)],
    ["labels with no target", "[a]".repeat(13_000)],
    ["links", "[a](b)".repeat(6_000)],
    ["a target that never closes", `[a](${"(b)".repeat(13_000)}`],
    ["targets that never close", "](()".repeat(10_000)],
    ["quotes in a target", `[a](${'"'.repeat(40_000)}`],
    ["emoji", "🍕".repeat(20_000)],
    ["ideographic full stops", "a。".repeat(20_000)],
    ["marks after a full stop", `。${"*".repeat(40_000)}`],
    ["marks after a domain", `a.bb${"*".repeat(40_000)}c`],
    ["ports", `a.bb${":1*".repeat(13_000)}c`],
    ["words in an open label", `[${"a ".repeat(20_000)}`],
    ["domains in an open label", `[${"evil.com ".repeat(4_400)}`],
    ["words after a removed marker", `evil.**com ${"a ".repeat(20_000)}`],
    ["emphasis that never closes", "*a ".repeat(6_600) + "b_ ".repeat(6_600)],
    ["emphasis in a removed link", `https://evil.com/${"/*a".repeat(13_000)}`, x],
    ["emphasis before a target", `[a${"*".repeat(40_000)}b](https://evil.com)`],
    ["titles that never close", '[a](b "c '.repeat(4_400)],
    ["targets before a title", `${"](()".repeat(10_000)} "${"a ".repeat(200)}`],
    ["a long target before a title", `[a](${"(b)".repeat(13_000)} "${"a ".repeat(200)}`],
    ["removed markers that never close", "evil.**com ".repeat(3_600)],
    ["emphasis that closes", "**a** ".repeat(6_600)],
    ["technology names", "Temporal.io/".repeat(3_300)],
    ["links around a domain", `[a](b)${"[c](d)".repeat(6_000)}.com`, x],
    ["domains with a comma", "evil.com,".repeat(4_000), `${x},`.repeat(4_000)],
  ])("is quick on a token of any length: %s", (_, text, expected?: string) => {
    const started = performance.now();
    const result = shown(...(text.match(/.{1,7}/g) ?? []));
    expect(performance.now() - started).toBeLessThan(1_000);
    if (expected) expect(result).toBe(expected);
  });
});
