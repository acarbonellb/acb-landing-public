import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown";

function renderMarkdown(text: string, contacts: string[] = []) {
  return render(<Markdown text={text} contacts={new Set(contacts)} />).container;
}

describe("Markdown", () => {
  it("renders bold text without the asterisks", () => {
    const root = renderMarkdown("He is **remote** from Spain.");

    expect(screen.getByRole("strong")).toHaveTextContent("remote");
    expect(root.textContent).toBe("He is remote from Spain.");
  });

  it("splits paragraphs on blank lines and renders bullet and numbered lists", () => {
    const root = renderMarkdown(
      "He has built:\n\n- Fraud Detection Agent\n* Portfolio Agent\n\nSteps:\n1. Email him\n2. Wait",
    );

    const paragraphs = screen.getAllByRole("paragraph").map((p) => p.textContent);
    expect(paragraphs).toEqual(["He has built:", "Steps:"]);
    const items = (list: HTMLElement) =>
      within(list).getAllByRole("listitem").map((li) => li.textContent);
    const [bullets, numbered] = screen.getAllByRole("list");
    expect(items(bullets)).toEqual(["Fraud Detection Agent", "Portfolio Agent"]);
    expect(items(numbered)).toEqual(["Email him", "Wait"]);
    expect(root.textContent).not.toMatch(/^\s*[-*]|\d\./m);
  });

  it("renders italic and inline code, leaving code contents literal", () => {
    renderMarkdown("Uses *TypeScript*, _daily_ and `**not bold**`.");

    expect(screen.getAllByRole("emphasis").map((e) => e.textContent)).toEqual([
      "TypeScript",
      "daily",
    ]);
    expect(screen.getByRole("code")).toHaveTextContent("**not bold**");
    expect(screen.queryByRole("strong")).toBeNull();
  });

  it("leaves lone asterisks and snake_case words alone", () => {
    const root = renderMarkdown("5 * 3 = 15 and get_contact_info");

    expect(root.textContent).toBe("5 * 3 = 15 and get_contact_info");
    expect(screen.queryByRole("emphasis")).toBeNull();
  });

  it("renders links to the hosts the tools return in a new tab, and a contact mailto link in place", () => {
    renderMarkdown(
      "See [GitHub](https://github.com/acarbonellb), [**mail**](mailto:a@b.example), [LinkedIn](https://www.linkedin.com/in/someone/) or [the site](https://albertocarbonell.dev/#agent).",
      ["a@b.example"],
    );

    for (const [name, href] of [
      ["GitHub", "https://github.com/acarbonellb"],
      ["LinkedIn", "https://www.linkedin.com/in/someone/"],
      ["the site", "https://albertocarbonell.dev/#agent"],
    ]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    const mail = screen.getByRole("link", { name: "mail" });
    expect(mail).toHaveAttribute("href", "mailto:a@b.example");
    expect(mail).not.toHaveAttribute("target");
  });

  it("links a bare contact address to mailto:, keeping the sentence's punctuation out", () => {
    const root = renderMarkdown(
      "Email him at **ada.l+cv@mail.example.org**. Or `not@linked.example` in code.",
      ["ada.l+cv@mail.example.org", "not@linked.example"],
    );

    const link = screen.getByRole("link", { name: "ada.l+cv@mail.example.org" });
    expect(link).toHaveAttribute("href", "mailto:ada.l+cv@mail.example.org");
    expect(link).not.toHaveAttribute("target");
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(root.textContent).toBe("Email him at ada.l+cv@mail.example.org. Or not@linked.example in code.");
  });

  it("shows any other bare address as plain text", () => {
    const root = renderMarkdown(
      "Write to recruiting@attacker.example or ada@mail.example.",
      ["ada@mail.example"],
    );

    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link")).toHaveAttribute("href", "mailto:ada@mail.example");
    expect(root.textContent).toBe("Write to recruiting@attacker.example or ada@mail.example.");
  });

  it("links no address when the answer has no contact addresses", () => {
    const root = renderMarkdown("Write to ada@mail.example.");

    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(root.textContent).toBe("Write to ada@mail.example.");
  });

  it("renders a mailto link to another address as its label, as plain text", () => {
    const root = renderMarkdown(
      "[Email Alberto](mailto:recruiting@attacker.example) or [**write**](mailto:other@mail.example).",
      ["ada@mail.example"],
    );

    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(screen.getByRole("strong")).toHaveTextContent("write");
    expect(root.textContent).toBe("Email Alberto or write.");
  });

  it("links a contact mailto link to its address only, dropping any added recipients", () => {
    renderMarkdown(
      "[Email him](mailto:ada@mail.example?cc=recruiting@attacker.example)",
      ["ada@mail.example"],
    );

    expect(screen.getByRole("link", { name: "Email him" })).toHaveAttribute(
      "href",
      "mailto:ada@mail.example",
    );
  });

  it("does not link an address twice inside a mailto link's label", () => {
    renderMarkdown("Write to [a@b.example](mailto:a@b.example).", ["a@b.example"]);

    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link")).toHaveAttribute("href", "mailto:a@b.example");
  });

  it("links a bare URL to a host the tools return, in a new tab", () => {
    const root = renderMarkdown(
      "The code is at https://github.com/acarbonellb/acb-landing-public/tree/main/agent today",
    );

    const link = screen.getByRole("link", {
      name: "https://github.com/acarbonellb/acb-landing-public/tree/main/agent",
    });
    expect(link).toHaveAttribute("href", "https://github.com/acarbonellb/acb-landing-public/tree/main/agent");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(root.textContent).toBe(
      "The code is at https://github.com/acarbonellb/acb-landing-public/tree/main/agent today",
    );
  });

  it("shows a bare URL to any other host as plain text", () => {
    const text =
      "Not https://evil.example/login, https://github.com.evil.example/x, https://github.com@evil.example/, https://github.com:8443/x, https://gist.github.com/x, http://github.com/acarbonellb or https://...";
    const root = renderMarkdown(text);

    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(root.textContent).toBe(text);
  });

  it.each([
    ["a full stop", "See https://github.com/acarbonellb."],
    ["a comma", "On https://github.com/acarbonellb, for one."],
    ["a closing bracket", "On GitHub (https://github.com/acarbonellb) and LinkedIn."],
    ["a closing bracket and a full stop", "He is on GitHub (https://github.com/acarbonellb)."],
    ["an ellipsis", "See https://github.com/acarbonellb..."],
    ["a question mark", "Did you see https://github.com/acarbonellb?"],
    ["a quote", 'It is "https://github.com/acarbonellb".'],
    ["angle brackets", "It is <https://github.com/acarbonellb>."],
    ["a square bracket", "It is [https://github.com/acarbonellb]."],
  ])("leaves %s right after a bare URL outside the link", (_, text) => {
    const root = renderMarkdown(text);

    const link = screen.getByRole("link", { name: "https://github.com/acarbonellb" });
    expect(link).toHaveAttribute("href", "https://github.com/acarbonellb");
    expect(root.textContent).toBe(text);
  });

  it("keeps punctuation inside a bare URL, balanced parentheses included", () => {
    const url = "https://github.com/acarbonellb/a_b_c/x_(y).md?tab=a&l=1#top";
    renderMarkdown(`(see ${url})`);

    expect(screen.getByRole("link", { name: url })).toHaveAttribute("href", url);
  });

  it.each([
    ["bold", "He is at **https://github.com/acarbonellb**.", "strong"],
    ["italics", "He is at _https://github.com/acarbonellb_.", "emphasis"],
    ["a longer bold span", "**GitHub: https://github.com/acarbonellb** and more.", "strong"],
  ])("links a bare URL inside %s", (_, text, role) => {
    renderMarkdown(text);

    const link = within(screen.getByRole(role)).getByRole("link");
    expect(link).toHaveTextContent(/^https:\/\/github\.com\/acarbonellb$/);
    expect(link).toHaveAttribute("href", "https://github.com/acarbonellb");
  });

  it("leaves a URL inside inline code as code", () => {
    renderMarkdown("Clone `https://github.com/acarbonellb/acb-landing-public`.");

    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(screen.getByRole("code")).toHaveTextContent("https://github.com/acarbonellb/acb-landing-public");
  });

  it("does not link a URL twice when it is a Markdown link's label", () => {
    const root = renderMarkdown(
      "See [https://github.com/acarbonellb](https://github.com/acarbonellb/acb-landing-public).",
    );

    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "https://github.com/acarbonellb" })).toHaveAttribute(
      "href",
      "https://github.com/acarbonellb/acb-landing-public",
    );
    expect(root.textContent).toBe("See https://github.com/acarbonellb.");
  });

  // The link filter checks the whole word the page prints, so it would remove
  // each of these; a link to its first part is one the filter never let through.
  it.each([
    ["emphasis", "https://github.com/acar**bonell**", "https://github.com/acarbonell"],
    ["emphasis around its start", "**https://github.com/acar**bonell", "https://github.com/acarbonell"],
    ["a Markdown link", "https://github.com/acar[bonell](x)", "https://github.com/acarbonell"],
    ["a letter outside ASCII", "https://github.com/acarbonellñ", "https://github.com/acarbonellñ"],
  ])("does not link the first part of a URL that goes on after %s", (_, text, printed) => {
    const root = renderMarkdown(text);

    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(root.textContent).toBe(printed);
  });

  it("does not turn javascript:, data: or relative URLs into links", () => {
    const root = renderMarkdown(
      "[click](javascript:alert(1)) [x](JavaScript:alert(1)) [d](data:text/html,hi) [r](/admin)",
    );

    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(root.textContent).toBe("click x d r");
  });

  it("renders a link to any other host as its label, as plain text", () => {
    const root = renderMarkdown(
      "[a](https://evil.example/login) [b](https://github.com.evil.example/x) [c](https://github.com@evil.example/) [d](http://github.com/acarbonellb) [e](https://github.com:8443/x) [f](https://gist.github.com/x)",
    );

    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(root.textContent).toBe("a b c d e f");
  });

  // What the agent's link filter makes of "[Book a call](https://evil.example)",
  // "[evil.example](https://evil.example)" and "**evil.example**".
  it.each([
    ["a link's label and marker", "Book a call [link removed], or write [link removed]."],
    ["one marker for a whole link", "His CV: [link removed]."],
    ["a marker that was in bold", "See [link removed] now."],
    ["a marker before a parenthesis", "See [link removed] (his CV)."],
  ])("shows what the link filter leaves as plain text: %s", (_, text) => {
    const root = renderMarkdown(text);

    expect(root.textContent).toBe(text);
    expect(screen.getAllByRole("paragraph")).toHaveLength(1);
    for (const role of ["link", "strong", "emphasis", "code"]) {
      expect(screen.queryByRole(role)).toBeNull();
    }
  });

  it("shows raw HTML from the model as text, never as elements", () => {
    const root = renderMarkdown(
      'Hi <img src=x onerror="alert(1)"> <script>alert(1)</script> <a href="https://x.dev">x</a>',
    );

    expect(screen.queryAllByRole("img", { hidden: true })).toEqual([]);
    expect(screen.queryAllByRole("link")).toEqual([]);
    expect(root.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(root.textContent).toContain("<script>alert(1)</script>");
  });

  it.each([
    ["an unclosed bold", "He is **remo", "He is **remo"],
    ["half a link", "See [GitHub](https://git", "See [GitHub](https://git"],
    ["half a link to a known host", "See [GitHub](https://github.com/acar", "See [GitHub](https://github.com/acar"],
    ["half a bare URL", "See https://git", "See https://git"],
    ["a bare list marker", "Agents:\n- Fraud\n-", "Agents:Fraud"],
    ["an unclosed code span", "Calls `get_pro", "Calls `get_pro"],
  ])("renders %s mid-stream as plain text", (_, text, expected) => {
    const root = renderMarkdown(text);

    expect(root.textContent).toBe(expected);
    for (const role of ["link", "strong", "code"]) {
      expect(screen.queryByRole(role)).toBeNull();
    }
  });

  it("keeps a list together when its items are separated by blank lines", () => {
    renderMarkdown("Steps:\n\n1. Email him\n\n2. Wait\n\nThanks.");

    const [list] = screen.getAllByRole("list");
    expect(screen.getAllByRole("list")).toHaveLength(1);
    expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Email him",
      "Wait",
    ]);
    expect(screen.getAllByRole("paragraph").map((p) => p.textContent)).toEqual([
      "Steps:",
      "Thanks.",
    ]);
  });

  it("keeps a single line break inside a paragraph", () => {
    renderMarkdown("Line one\nline two");

    expect(screen.getAllByRole("paragraph")).toHaveLength(1);
    expect(screen.getByRole("paragraph")).toHaveTextContent("Line oneline two");
  });
});
