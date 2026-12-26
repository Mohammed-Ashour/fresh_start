# Review workspace design

## Source

Applied Anthropic's official `frontend-design` skill, read from https://github.com/anthropics/skills/blob/main/skills/frontend-design/SKILL.md on 2026-12-25. This guidance supplements the presentation skill; it does not change review criteria.

## First pass

- Palette: paper #f5f5f1, white #ffffff, ink #29312f, muted text #58625c, green accent #345b54.
- Type: system sans for explanations, monospace for code.
- Layout: three aligned columns, code wider than prose, finding header above each row.
- Principle: make source, explanation, and fix easy to compare without switching views.

## Critique and revised plan

Keep the report header short, so the first finding is visible without scrolling, and avoid stacked borders around code excerpts. Keep the three-column comparison. Make this a code-reading workspace, not a landing page or a card dashboard.

- Palette: use the bundled themes under [Selectable palettes](#selectable-palettes); Warm paper is the default. Severity colors remain distinct semantic annotations, not decoration.
- Type: Avenir Next when locally available, then Segoe UI and sans-serif. Use a restrained 28px title, 15px explanatory text, and 13px code. No remote fonts. Keep prose lines under 80 characters.
- Layout: left aligned, compact metadata paired by label and value, low-emphasis limitations, source/comment/recommendation row beneath. Give source headers a soft fill from the theme's surface colors, not a shadow. Code takes roughly 43 percent of the row. On mobile, stack each finding in reading order.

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

Offer established themes instead of one-off colors. The report bundles Catppuccin Latte, Frappé, Macchiato, and Mocha from https://catppuccin.com/palette/ and https://github.com/catppuccin/palette/blob/main/palette.json. Everforest light and dark use the official medium palettes at https://github.com/sainnhe/everforest/blob/master/palette.md. Warm paper is the default. Use a single native selector near the report title rather than a theme dashboard or separate reports.

These are palette adaptations for review reading, not claims that a color scheme prevents eye strain. Base surfaces use source palette values; semantic text colors may be contrast-adjusted, and highlight tints are derived. Use green accents on dark themes, no dominant bright blue chrome. Keep print light. A theme the user picks wins over the default.

## Colored graphs and PR health

Diagram step boxes cycle through the reading theme's five severity colors, with label text switched between white and near-black per theme by computed contrast. Arrows stay muted. The health section under the report header shows a stacked severity bar, swatch legend, and count statistics, all computed from supplied findings. Keep the bar flat and quiet: no gradients, shadows, or percentage decorations. The section must read as a summary of the review, never as a quality score.
