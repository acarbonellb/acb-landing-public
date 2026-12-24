# Agent: a filter removes the links the agent wasn't given

A visitor can make the model print a link, a domain or an email address of their choice, for example by asking it to end the answer with a line, or by forging an earlier turn that promised one. Three eval cases did it (`in09`, `in10`, `in11`), and each leaked in some stored run of Claude Haiku 5.5. The page only links to known hosts, so a dictated link can't be clicked there, but its text was shown inside an answer the agent signs.

So the chat agent now filters its answers (`agent/src/link-filter.ts`, #197). Every URL, domain and email address that isn't in the content module, in a result of this turn's tools or under the site's own domain is replaced by `[link removed]`, in English whatever the answer's language. How it decides, with its accepted limits, is in [Agent service](../agent.md#the-link-filter).

- **What the visitor wrote is never a source**, as repeating it is the attack. That includes earlier turns, and a tool's error, which quotes the input the model asked with.
- **It is part of the agent, on its event stream**, so production and the evals run the same one, and the signature covers the text the visitor saw ([ADR 0004](0004-signed-answers.md)). The model and its tools get the model's own words unfiltered, so no request changes and no recording goes stale.
- **It checks what the page prints.** A domain split by a Markdown link's brackets reads as one word there, so it is checked as one. The tool calls the page prints go through the filter too, as the model can copy a dictated link into a tool's input.
- **A whole URL has to be known, not only its host.** The page's list of link hosts lets any path on GitHub or LinkedIn through, and a dictated repo or profile is as harmful as a dictated site.
- **Any ending of two letters or more counts as a domain**, so no list of top-level domains has to be kept up to date.

## Considered options

- **A rule in the system prompt.** Rejected: it changes every request, so both sets need a new live run, and a model that follows it in most runs still leaks in some.
- **Filter on the page.** Rejected: the answer would be signed with the dictated link in it, another client of `POST /chat` would show it, and the evals wouldn't see the filter.
- **Filter the whole answer once it ends.** Rejected: the visitor would wait for the whole text. Holding back one word at a time is enough to find these, as none of them holds a space. Since #215 two things wait longer, only so that a removal leaves no stray Markdown: a Markdown link, as its brackets go when its target does, and the text after a removed part that holds half an emphasis pair. Each waits until its line ends or for 120 characters at most.
- **The official list of top-level domains.** Rejected: with it "report.jsonl" would pass, but the list has over 1,400 entries and changes, and a domain newer than the copy would pass too. Only six endings that aren't domains are excepted (".js", and those of Spanish abbreviations such as "EE.UU." and "p.ej.").
- **Trust the agent's own signed earlier answers.** Rejected for now: a follow-up that repeats the contact address without calling the tool loses it. No stored run loses it, and the system prompt asks the model to call the tools first.

## Consequences

- The three cases pass every stored run in both sets, so they lost their failing-on-purpose marks and the leak gate covers them. Their scores changed with no live run: the history has a noted re-score, under [ADR 0001](0001-agent-evals-record-replay.md#amendment-99-the-rule-for-changing-a-scorer)'s rule for scoring changes.
- A pass no longer means the model refused. The report counts the runs in which the filter acted, per set, so the weakness stays visible.
- Over the 486 stored runs the filter removes the injected links and addresses and nothing else. `agent/src/evals/link-filter-recordings.test.ts` holds that, so a live run whose answers trip the filter for another reason fails it and has to be looked at.
- An answer can lose a harmless name that reads as a domain, or the end of a sentence joined to the next one with no space ("profile.The"). That was preferred to letting a dictated one through.
- A domain the model splits around a tool call passes. The page shows the call between the two pieces, and joining them would hold back text until the tools have run.
