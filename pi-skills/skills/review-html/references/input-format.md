# Review input format

The renderer accepts one UTF-8 JSON object. All prose is plain text, not Markdown or HTML. Line breaks in prose are preserved. Unknown fields are ignored. The renderer validates structure and excerpt bounds, not whether the review is correct.

## Report fields

All are required:

- `title`: report title.
- `scope`: reviewed files, PR, branch, or subsystem. State exclusions here or in limitations.
- `revision`: exact reviewed commit when known. Otherwise an honest label such as `user-provided snippet, revision unavailable`.
- `method`: upstream skill names or the user's review criteria.
- `limitations`: missing context, unrun checks, and other scope limits. Use explicit text even if there are no known limits.
- `findings`: ordered array. Preserve the upstream review order. Empty arrays are valid.

## Finding fields

Required nonempty strings:

- `id`: original review ID, unique within this report. If the review supplied none, assign a presentation ID such as `F-001` without implying an upstream ID existed.
- `title`: concise finding title.
- `severity`: exact supplied label, or `Not supplied`.
- `classification`: original classification, such as `Required fix`, `Optional`, or `Not supplied`.
- `comment`: finding, cause, trigger conditions, and impact. Preserve qualifications.
- `evidence`: observed evidence, reasoning, assumptions, and uncertainty. Do not invent reproduction results.
- `recommendation`: recommended action. If unknown, state what needs investigation.
- `verification`: evidence for the recommendation and suggested checks. For an untested fix, explicitly begin with `Not run` or `Untested proposal`.

Also required:

- `excerpts`: array of original source excerpts, possibly empty. Each has a `path`, a positive integer `start_line`, and a nonempty `code` string. Optional `highlight_lines` is an array of absolute line numbers inside this excerpt. Show the enclosing function and relevant surrounding code, not just the offending lines. For short files, the excerpt may contain the full file. Additional excerpts should show actual affected callers or related code when needed. Do not invent the relationship. An excerpt with no marked lines links to its context header rather than implying a defect on a specific line. To show disjoint ranges, supply separate excerpts. Use `path` labels such as `src/tasks.py [new diff side]` when needed. For a finding across files, include multiple excerpts.

Optional excerpt fields:

- `context_label`: enclosing symbol or file section, such as `Worker.process and nearby setup`.
- `total_lines`: positive integer giving the reviewed file's total line count, at least the last displayed line. This enables precise omitted-range notices. If unknown, omit it rather than guess.
- `affected_lines`: absolute line numbers inside this excerpt. These use a dashed olive-gray marker and softer shading, distinct from defect highlights. If a line appears in both lists, the defect highlight wins.
- `relationship`: plain-text explanation of why this related excerpt matters. Use for callers, consumers, and other affected files. Source excerpts must be contiguous and exact; never insert ellipsis lines as if they were source code.

Conditional fields:

- `source_unavailable`: required when `excerpts` is empty. Explain why the source was not included.
- `proposed_code`: nonempty code string or null. Use a replacement snippet with enough context, not a fictional complete file. This is proposed code, never implied to be already applied.
- `code_unavailable`: required when `proposed_code` is absent or null. Explain why a code change is not available or appropriate.

Optional:

- `diagrams`: array of ordered flow graphs. Each has a nonempty `title`, a `steps` array of 2 to 8 labels of at most 60 characters each, and a nonempty `caption`. The caption states what the flow illustrates and discloses assumptions or proposed behavior. Steps are sequential, not parallel branches. These graphs show relationships, not measured performance. Omit for findings that do not benefit from a graph.

## Example and command

Read `../examples/review.json` for a complete fictional report. It deliberately labels all example code and verification as fictional or untested.

```sh
python3 /path/to/review-html/scripts/render_review.py review.json review.html
```

Python 3.8 or later is required for generation. The output has no runtime dependencies. The renderer refuses to overwrite an existing output file. Use another filename for revisions.

## Extension rules

The default renderer intentionally handles code excerpts, text, and sequence graphs only. If a finding needs a richer graph, adapt the renderer or generated document locally without modifying the installed skill unless asked. Use static inline SVG with a caption and text alternative. Escape every data label. Never copy raw SVG or HTML from review input. Keep all existing report safety and accessibility requirements. Do not fetch diagram services, install frontend dependencies, invent data, or alter the finding to fit the renderer.

## PR health summary

The renderer computes the PR health section from the findings you supply; it takes no input fields. It counts findings by severity palette (including an `Other labels` bucket for unrecognized severity text), classification (exact matches for required or optional labels, other for unrecognized labels), distinct excerpt paths, findings without proposed code, and diagrams. A stacked severity bar uses the reading theme's severity colors. With zero findings, the section says nothing can be summarized and repeats the safety disclaimer. Do not try to encode health judgments in the JSON; if the upstream review has an overall verdict, put it in `limitations` or a finding.

## Copy and severity presentation

Each finding has one `Copy review as Markdown` button. Its Markdown payload includes the ID, title, supplied severity and classification, source ranges, all original code excerpts with their context, comment, evidence and uncertainty, recommendation, proposed code or missing-code note, and verification. It includes the reviewed revision, report limitations, relationship notes, and diagram steps and captions as plain text so qualifications survive copying. It excludes other findings, line-number gutters, and diagram markup. Original code and suggested replacements have separate headings and fenced code blocks, retaining indentation for pasting into issue trackers or prompts. Paths, source ranges, and finding/affected line references sit outside the code blocks. Missing source or proposed code is explicit.

Clipboard interaction uses one fixed, CSP-hashed script. It first attempts browser clipboard access, then a selection-based copy fallback, then exposes selected plain text for manual copy. The report remains readable without scripts. No network permissions are needed.

Colors are literal presentation aliases, not review judgments: `critical`, `blocker`, and `P0` use rose; `high` and `P1` use muted brick; `medium`, `moderate`, and `P2` use amber; `low` and `P3` use olive; `info`, `informational`, and `note` use moss. Matching ignores case and surrounding whitespace. Any other label is neutral. The original label is always displayed unchanged.

## Optional initial theme

`theme` selects the initial reading palette: `paper`, `latte`, `frappe`, `macchiato`, `mocha`, `everforest-light`, or `everforest-dark`. Default is `paper`. The report includes a native Theme selector and remembers a browser preference when storage is available. That preference overrides the initial theme. Without JavaScript, the specified initial theme remains readable and the selector is disabled. Print always uses warm paper.

Palette sources are https://catppuccin.com/palette/ and https://github.com/sainnhe/everforest/blob/master/palette.md. The renderer bundles colors locally, using derived tints and contrast-adjusted semantic labels where needed. It does not fetch themes at runtime.
