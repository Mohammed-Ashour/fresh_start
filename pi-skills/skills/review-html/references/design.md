# Review workspace design

## Source

Applied Anthropic's official `frontend-design` skill, read from https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md on 2026-12-25. This guidance supplements the presentation skill; it does not change review criteria.

## First pass

- Palette: paper #f5f5f1, white #ffffff, ink #29312f, muted text #58625c, green accent #345b54.
- Type: system sans for explanations, monospace for code.
- Layout: three aligned columns, code wider than prose, finding header above each row.
- Principle: make source, explanation, and fix easy to compare without switching views.

## Critique and revised plan

The warm background and green accent were comfortable but generic. The report header consumed too much space before the first finding, and stacked borders made code excerpts feel boxed in. Keep the three-column comparison because the user explicitly requested it. Make this a code-reading workspace, not a landing page or a card dashboard.

- Palette: canvas #edf1f6, reading surface #ffffff, code surface #f6f8fc, ink #253249, secondary text #54647a, action blue #365e96. Severity colors remain distinct semantic annotations, not decoration.
- Type: Avenir Next when locally available, then Segoe UI and sans-serif. Use a restrained 28px title, 15px explanatory text, and 13px code. No remote fonts. Keep prose lines under 80 characters.
- Layout: left aligned, compact metadata paired by label and value, low-emphasis limitations, source/comment/recommendation row beneath. Give source headers a soft blue-gray fill, not a shadow. Code takes roughly 43 percent of the row. On mobile, stack each finding in reading order.

```text
Title
Scope
Revision                   Review method
Limitations
Finding links

Finding title and severity                     Copy comment + recommendation
Source in file context     Comment              Recommendation
                           Supporting diagram  Proposed code
                                               Verification
```

- Principles: code is the dominant visual content. Color marks an issue or action, never an entire reading pane. Limit borders to separating source, reasoning, and fix. Copy feedback is the only changing visual state. No motion, hero section, gradient, decorative metric, or imagery.

## Implementation critique checklist

- Can the first finding be reached without a large introductory block?
- Are line numbers readable but quieter than source text?
- Can the reader distinguish defect markers from affected-code markers without color?
- Does the copy button read as an action without competing with the finding title?
- Are explanatory text and diagrams comfortably spaced, with no cramped labels?
- Are the same relationships clear on mobile?

## Current theme, user revision

The user rejected the white-and-blue result. This preference overrides the earlier cool palette above.

Use warm paper with forest accents. Canvas #e9e3d5, cream reading surface #f8f4e8, oat code surface #f0edde, dark olive ink #303a30, secondary olive-gray #626653, and forest action #3e5e43. Buttons use cream text on forest green. Source labels and graphs use parchment and sage, not blue. No pure-white reading panels. Preserve the existing type scale, spacing, compact metadata, and three-column layout.

Severity uses burgundy for critical, brick for high, ochre for medium, olive for low, and moss for informational. Unknown labels remain neutral. Affected-code markers use dashed olive-gray lines, keeping them distinct from solid severity markers without relying on color.

## Selectable palettes

The user requested established comfortable themes rather than repeated one-off color edits. The report now bundles Catppuccin Latte, Frappé, Macchiato, and Mocha from https://catppuccin.com/palette/ and https://github.com/catppuccin/palette/blob/main/palette.json. Everforest light and dark use the official medium palettes at https://github.com/sainnhe/everforest/blob/master/palette.md. Original Warm paper remains available. Use a single native selector near the report title rather than a theme dashboard or separate reports.

These are palette adaptations for review reading, not claims that a color scheme prevents eye strain. Base surfaces use source palette values; semantic text colors may be contrast-adjusted, and highlight tints are derived. Use green accents on dark themes, no dominant bright blue chrome. Keep print light. The user's chosen theme takes precedence over previous fixed-theme instructions.

## Colored graphs and PR health, latest revision

Diagram step boxes now cycle through the reading theme's five severity colors, with label text switched between white and near-black per theme by computed contrast. Arrows stay muted. The health section under the report header shows a stacked severity bar, swatch legend, and count statistics, all computed from supplied findings. Keep the bar flat and quiet: no gradients, shadows, or percentage decorations. The section must read as a summary of the review, never as a quality score.
