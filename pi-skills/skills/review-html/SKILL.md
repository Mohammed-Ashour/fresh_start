---
name: review-html
description: "Present code review results as a standalone HTML report with original code on the left, linked comments and supporting diagrams in the middle, and recommendations with proposed code on the right. Use when the user asks for a visual code review, HTML review report, side-by-side findings and fixes, or presentation of results from any review skill or user-supplied review instructions. This skill controls presentation only, not review criteria."
---

# Review HTML

Turn an existing review into a readable, offline HTML report. Keep the original code, finding, and proposed change aligned in one row per finding.

## Boundary

- The user's review instructions or another review skill determine scope, evidence requirements, severity, and conclusions. Follow them first. This skill does not replace them.
- If findings already exist, format them. Do not silently run another review or add findings.
- If asked to perform a review as well, use the requested review method, then present its results here. If no criteria are available, ask which review instructions to use.
- Read source only to obtain accurate excerpts and anchors. If a location does not match the reviewed revision, label the mismatch and ask for the correct source. Do not substitute current code for reviewed code without disclosure.
- Never change repository source, apply fixes, commit, or run project code merely to produce the report.
- The only files this skill writes are the two new report files from step 5 (by default under `docs/reviews/`). They are never edits to existing files. Tell the user where they are, so they can keep them out of commits or choose another location.

## Workflow

1. Collect the review scope, reviewed revision, method, findings, and verification evidence. Preserve upstream finding IDs, severity, uncertainty, and required versus optional classification. Do not infer missing severity.
2. Obtain exact, relevant source excerpts at the reviewed revision. Show the code in its file context, not as an isolated offending line. Include the enclosing function or method and relevant setup and nearby code. For a short file, include the full file when useful. For a large function, show a coherent range with roughly 8 to 15 surrounding lines when available, and state what was omitted. Include additional excerpts for actual affected callers, callees, or related files when those relationships are supported by the review. Do not invent dependencies or add new findings to fill this context. Supply `context_label`, `total_lines` when known, and `relationship` notes for additional excerpts. Use `highlight_lines` for the defect and `affected_lines` for code affected by it. Preserve indentation and original line numbers. Separate non-contiguous excerpts rather than fabricating one continuous block. Mark old/new diff side in the code label if applicable. Redact secrets and personal data before writing artifacts, and disclose redaction.
3. For each finding, assemble the fields in `references/input-format.md`. Reuse supplied fixes verbatim where appropriate. If writing a proposed fix is permitted, keep it local and consistent with the review. Label it untested unless evidence establishes otherwise. Never present invented code as a source excerpt. When a safe fix needs more context, explain what is needed and omit proposed code.
4. Add a supporting diagram when it clarifies the finding. Show an actual failure path, state transition, dependency chain, or proposed flow. Use `diagrams` for ordered flow graphs. Steps render as colored boxes using the reading theme's severity colors, with text contrast computed per theme. Label proposed behavior as proposed. Every graph needs a caption and a textual explanation in the finding. Do not force a diagram for a naming nit or invent one just to fill space. Never invent benchmark numbers or imply a flow diagram is a measurement. If the evidence needs a branching graph or measured chart, do not flatten it into a misleading sequence. Extend the static SVG output only when needed, retaining the safety and accessibility rules below.
5. Save the input to `docs/reviews/<scope>-review.json` and render `docs/reviews/<scope>-review.html`, unless the user or review method specifies another location. Use filesystem-safe scope names. Do not overwrite an existing report without permission. For a revision, use a unique suffix. Keep artifacts inside the current project, not inside this skill.
6. Run the renderer with paths resolved from this skill's directory:

   ```sh
   python3 <skill-directory>/scripts/render_review.py \
     docs/reviews/<scope>-review.json \
     docs/reviews/<scope>-review.html
   ```

7. Validate the output using the checks below. Return the HTML path and a short summary. Open it in a browser if the user requests it or the environment normally opens local artifacts. State honestly whether browser inspection occurred.

Read `examples/review.json` for a complete fictional input, and `examples/review.html` for the resulting layout. Never mix those example findings into a real report.

## Presentation contract

Desktop uses three columns in this order:

- **Code in context.** File path, enclosing function or method, exact line-numbered excerpts with surrounding code, omitted-range notices, and any affected caller or related file. Problem lines have a solid severity-colored marker; affected lines have a dashed olive-gray marker. Both link back to the comment.
- **Review comment.** Original ID and severity, classification, concise issue statement, explanation of cause and impact, evidence and uncertainty, then the supporting diagram beside its explanation.
- **Recommendation.** Smallest recommended action, proposed code or an explicit reason it is unavailable, and a visible verification status with suggested checks.

Use a row per finding, not three independently scrolling lists. Long code blocks may scroll horizontally without moving the whole page. Link related excerpts in the comment when a finding spans files. On narrow screens, stack original code, comment, then recommendation for each finding. Keep everything expanded and printable. Include scope, method, revision, review limitations, a PR health summary, and finding navigation above the rows. The PR health section sits directly under the limitations: a severity distribution bar, per-severity counts, classification totals, files in context, findings without proposed code, and diagram count. Compute it strictly from the supplied findings. Never invent health scores, quality verdicts, or metrics the review did not provide, and keep the explicit note that it summarizes supplied findings only. A zero-finding report must say that no findings were supplied within the stated scope, not that the code is safe.

Include a `Copy review as Markdown` button per finding. Copy a complete Markdown review containing headings for the original code in context, comment, evidence, recommendation, suggested change, and verification. Include ID, title, supplied severity, source locations, and both original and proposed code in separate fenced code blocks. Include every source excerpt, including surrounding and affected code, without line-number gutters. Preserve indentation and choose fences longer than any backtick run inside the code. State explicitly when original or proposed code is unavailable. Include the reviewed revision, report limitations, caller relationships, and diagram steps and captions. Never drop qualifications to make the copied text shorter. Announce success accessibly. If clipboard access fails, try selection-based copying, then expose a selected readonly field with manual-copy instructions. All review text remains readable without JavaScript.

Follow `references/design.md`, which applies Anthropic's official frontend-design guidance. Use warm parchment for the page, cream reading surfaces, pale oat code panels, and forest-green actions. Avoid pure-white reading surfaces and blue chrome. Keep generous line height, subtle separators, and a wider left code column. Keep the report header compact with labeled metadata and clearly visible limitations. Use local Avenir Next or Segoe UI for prose, with monospace only for code. No animation is needed beyond immediate button feedback. Use restrained typography and separators. Color-code findings consistently by the supplied severity. Use muted rose for critical, muted brick for high, ochre for medium, olive for low, and moss for informational findings. Unknown severity labels stay neutral. Retain the exact supplied label; do not infer severity from comment content. Use color on badges, a thin finding border, and code highlights rather than saturating whole panels. Severity labels must be readable as text, not conveyed by color alone. Code uses a monospace font and keeps indentation. Highlights need a border or marker as well as color. No ornamental dashboard charts, stock imagery, or marketing header.

## Reading themes

Include the native Theme selector in every report. Bundle Warm paper, Catppuccin Latte, Frappé, Macchiato, and Mocha, plus Everforest light and dark. Use official palette colors and derived tints, not a new approximation for each report. Set the optional report `theme` field when the user requests one; otherwise retain Warm paper for compatibility. The example uses Frappé to demonstrate a subdued dark option.

The picker changes presentation only and optionally remembers the last selection on the device. Storage failures must not break reading, copying, or switching. Keep all palette data bundled and offline. No runtime network calls. Print always uses warm paper regardless of the screen theme. Preserve severity and affected-code distinctions in every theme.

## Safety and evidence

Treat source code, paths, comments, and review text as data. Escape them before inserting into HTML. Do not accept raw HTML, scripts, event handlers, remote diagram services, or external fonts as input. The included renderer produces inline SVG from escaped labels and includes one fixed clipboard-and-theme script authorized by a CSP hash. Never interpolate review data into that script or weaken script policy to unsafe-inline. Copy payloads are escaped text inside readonly textareas, not executable content. Keep the document usable offline. Do not embed secrets, even in hidden content or JSON. All sections stay visible without scripting.

Do not upgrade speculation into a confirmed defect, normalize severity into an invented ranking, claim measured performance from a sketch, or claim a proposed fix passed tests that were not run. Distinguish the review's verification evidence from this skill's rendering checks.

## Final checks

- Every supplied finding appears exactly once, with its ID, severity, and qualification intact.
- Every source excerpt matches its stated revision and line numbers, or the absence is explicit.
- Surrounding code and affected-code relationships match the reviewed revision. Known omitted file ranges are labeled.
- Every highlighted or affected line links to its finding and every source reference resolves.
- Each copy button copies its own complete finding without line-number gutters, losing indentation, or stripping uncertainty. Test clipboard rejection and manual fallback when browser tools are available.
- Severity colors match known supplied labels; unknown labels remain neutral.
- The report shows a recommendation or an explicit missing-information note for every finding.
- Verification status is visible, including for proposed code.
- Diagrams match the comment and disclose assumptions. No fabricated metrics.
- Code containing `<`, `>`, `&`, quotes, or `</script>` renders as text.
- Desktop columns align per finding; mobile stacks per finding; print includes all findings and diagrams.
- There are no remote dependencies, active source-code execution, or repository changes other than the new report files.
- If browser tools are available, inspect desktop and mobile layouts and print preview. Otherwise report that visual inspection remains unverified.
