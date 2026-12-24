The small Markdown renderer for agent answers: paragraphs, lists, bold, italics, code and links. A Markdown link or a bare `https://` URL is a link only when its host is one the site's content links to, or the site's own; any other URL is text. An email address is a link only when it is in `contacts`.

**When to use.** Only for agent output; site copy is plain JSX.

**The consumer provides.** `text`, and `contacts`, the addresses the answer's `get_contact` results returned.

Source: `src/components/markdown.tsx`. Compiled from the repository, not hand-written.
