#!/usr/bin/env python3
"""Render review data as an offline HTML document with optional clipboard controls. Python 3.8+."""
import argparse
import base64
import hashlib
import re
import html
import json
from pathlib import Path


def esc(value):
    return html.escape(str(value), quote=True)


def code_lines(code):
    """Source lines split on newlines only. str.splitlines() also splits on form feeds and
    Unicode separators, which would shift every later line number."""
    lines = code.replace('\r\n', '\n').split('\n')
    return lines[:-1] if lines and lines[-1] == '' else lines


def text(value):
    return '<p>' + esc(value).replace('\n', '<br>') + '</p>'


def require_string(obj, key, where=''):
    if not isinstance(obj.get(key), str) or not obj[key].strip():
        raise ValueError(f'{where}{key} must be a nonempty string')


def validate(data):
    if not isinstance(data, dict):
        raise ValueError('review must be an object')
    for key in ('title', 'scope', 'revision', 'method', 'limitations'):
        require_string(data, key)
    if not isinstance(data.get('findings'), list):
        raise ValueError('findings must be a list')
    theme = data.get('theme', 'paper')
    if not isinstance(theme, str) or theme not in THEMES:
        raise ValueError('theme must be one of the bundled theme names')
    ids = set()
    for number, finding in enumerate(data['findings']):
        where = f'findings[{number}]'
        if not isinstance(finding, dict):
            raise ValueError(f'{where} must be an object')
        if isinstance(finding.get('id'), str) and finding['id'].strip():
            where += f' ({finding["id"]})'
        where += ': '
        for key in ('id', 'title', 'severity', 'classification', 'comment',
                    'evidence', 'recommendation', 'verification'):
            require_string(finding, key, where)
        if finding['id'] in ids:
            raise ValueError(where + 'finding IDs must be unique')
        ids.add(finding['id'])
        if not isinstance(finding.get('excerpts'), list):
            raise ValueError(where + 'excerpts must be a list, possibly empty')
        for index, excerpt in enumerate(finding['excerpts']):
            at = f'{where}excerpts[{index}]: '
            if not isinstance(excerpt, dict):
                raise ValueError(at + 'must be an object')
            for key in ('path', 'code'):
                require_string(excerpt, key, at)
            if type(excerpt.get('start_line')) is not int or excerpt['start_line'] < 1:
                raise ValueError(at + 'start_line must be a positive integer')
            highlights = excerpt.get('highlight_lines', [])
            affected = excerpt.get('affected_lines', [])
            for key in ('context_label', 'relationship'):
                if key in excerpt:
                    require_string(excerpt, key, at)
            if not isinstance(highlights, list) or not isinstance(affected, list):
                raise ValueError(at + 'highlight_lines and affected_lines must be lists')
            end = excerpt['start_line'] + len(code_lines(excerpt['code']))
            if any(type(n) is not int or not excerpt['start_line'] <= n < end
                   for n in highlights + affected):
                raise ValueError(at + 'highlight_lines and affected_lines must reference lines inside their excerpt')
            total = excerpt.get('total_lines')
            if total is not None and (type(total) is not int or total < end - 1):
                raise ValueError(at + 'total_lines must include the complete excerpt')
        if not finding['excerpts']:
            require_string(finding, 'source_unavailable', where)
        proposal = finding.get('proposed_code')
        if proposal is not None and (not isinstance(proposal, str) or not proposal.strip()):
            raise ValueError(where + 'proposed_code must be nonempty text or null')
        if proposal is None:
            require_string(finding, 'code_unavailable', where)
        diagrams = finding.get('diagrams', [])
        if not isinstance(diagrams, list):
            raise ValueError(where + 'diagrams must be a list')
        for index, diagram in enumerate(diagrams):
            at = f'{where}diagrams[{index}]: '
            if not isinstance(diagram, dict):
                raise ValueError(at + 'must be an object')
            for key in ('title', 'caption'):
                require_string(diagram, key, at)
            steps = diagram.get('steps')
            if not isinstance(steps, list) or not 2 <= len(steps) <= 8:
                raise ValueError(at + 'a flow diagram needs 2 to 8 ordered steps')
            if any(not isinstance(s, str) or not s.strip() or len(s) > 60 for s in steps):
                raise ValueError(at + 'diagram steps must contain 1 to 60 characters')


def code_block(code, start=1, highlights=(), prefix='', finding_anchor='', affected=()):
    lines = []
    for number, line in enumerate(code_lines(code), start):
        marked = number in highlights
        related = number in affected and not marked
        ident = f' id="{prefix}-L{number}"' if prefix else ''
        # A lone carriage return stays in its line (line numbers count newlines only); show it
        # as a symbol, since a browser would turn it into a second visual row.
        content = esc(line.replace('\r', '␍')) or ' '
        if marked:
            content = f'<mark>{content}</mark>'
        label = f'<span class="ln" aria-hidden="true">{number}</span>'
        if finding_anchor and (marked or related):
            kind = 'finding' if marked else 'affected code'
            label = (f'<a class="ln" href="#{finding_anchor}" '
                     f'aria-label="Line {number}, {kind}, review comment">{number}</a>')
        state = " flagged" if marked else " affected" if related else ""
        lines.append(f'<span class="line{state}"{ident}>'
                     f'{label}<span>{content}</span></span>')
    return '<pre tabindex="0" aria-label="Code excerpt"><code>' + ''.join(lines) + '</code></pre>'


def wrap_step(step, width=32):
    """Step text in lines of at most `width` characters; a longer word is broken."""
    words = []
    for word in step.split():
        words += [word[i:i + width] for i in range(0, len(word), width)]
    wrapped, current = [], ''
    for word in words:
        if current and len(current) + len(word) + 1 > width:
            wrapped.append(current)
            current = word
        else:
            current = (current + ' ' + word).strip()
    wrapped.append(current)
    return wrapped


def diagram_html(diagram):
    # A vertical sequence, never a claim of branching or measured performance.
    # Each box grows with its text (two lines fit the base height), so no text leaves its box.
    lines = [wrap_step(step) for step in diagram['steps']]
    boxes = [24 + 17 * max(len(wrapped), 2) for wrapped in lines]
    height = sum(boxes) + 32 * (len(boxes) - 1) + 12
    description = diagram['title'] + ': ' + ' → '.join(diagram['steps'])
    parts = [f'<svg viewBox="0 0 360 {height}" role="img" '
             f'aria-label="{esc(description)}">',
             f'<title>{esc(diagram["title"])}</title>']
    y = 5
    for index, (wrapped, box) in enumerate(zip(lines, boxes)):
        parts.append(f'<g class="gstep-{index % len(GRAPH_TOKENS)}">')
        parts.append(f'<rect x="5" y="{y}" width="350" height="{box}" rx="4"/>')
        for offset, line in enumerate(wrapped):
            parts.append(f'<text x="180" y="{y + 23 + offset * 17}" '
                         f'text-anchor="middle">{esc(line)}</text>')
        parts.append('</g>')
        if index < len(lines) - 1:
            parts.append(f'<path d="M180 {y+box+2} v23 m-5 -5 l5 5 5 -5"/>')
        y += box + 32
    parts.append('</svg>')
    return ('<figure><h4>' + esc(diagram['title']) + '</h4>' + ''.join(parts)
            + '<figcaption>' + esc(diagram['caption']) + '</figcaption></figure>')



GRAPH_TOKENS = ('critical', 'high', 'medium', 'low', 'info')
BUCKET_LABELS = {'critical': 'Critical', 'high': 'High', 'medium': 'Medium',
                 'low': 'Low', 'info': 'Informational', 'other': 'Other labels'}


def hex_luminance(value):
    channels = [int(value[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    linear = [c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4 for c in channels]
    return .2126 * linear[0] + .7152 * linear[1] + .0722 * linear[2]


def readable_text_on(fill):
    # WCAG midpoint: choose the black or white label with more contrast.
    return '#ffffff' if hex_luminance(fill) < .179 else '#1a1f1a'


def severity_bucket(finding):
    return PALETTES.get(finding['severity'].strip().lower(), 'other')


def classification_bucket(value):
    lowered = value.strip().lower()
    if lowered in {'required', 'required fix', 'required change', 'blocker'}:
        return 'Required'
    if lowered in {'optional', 'optional fix', 'optional clarification', 'optional simplification', 'suggestion', 'nit'}:
        return 'Optional'
    return 'Other'


def health_html(findings):
    total = len(findings)
    buckets = {key: 0 for key in GRAPH_TOKENS + ('other',)}
    classes = {'Required': 0, 'Optional': 0, 'Other': 0}
    diagrams = 0
    for finding in findings:
        buckets[severity_bucket(finding)] += 1
        classes[classification_bucket(finding['classification'])] += 1
        diagrams += len(finding.get('diagrams', []))
    files = sorted({excerpt['path'] for finding in findings for excerpt in finding['excerpts']})
    missing = sum(1 for finding in findings if finding.get('proposed_code') is None)
    stats = [f'{total} finding' + ('' if total == 1 else 's'),
             f'{classes["Required"]} required, {classes["Optional"]} optional, '
             f'{classes["Other"]} other classification',
             f'{len(files)} file' + ('' if len(files) == 1 else 's') + ' in context',
             f'{missing} without proposed code',
             f'{diagrams} supporting diagram' + ('' if diagrams == 1 else 's')]
    stats_html = ''.join('<li>' + esc(stat) + '</li>' for stat in stats)
    note = ('<p class="health-note">Computed only from the findings supplied for this review. '
            'It summarizes their counts and does not assess anything the review did not cover.</p>')
    if total == 0:
        return ('<section class="pr-health" aria-labelledby="pr-health-title">'
                '<h2 id="pr-health-title">PR health</h2>'
                '<p>No findings were supplied within the stated scope, so there is nothing to summarize. '
                'This is not a guarantee of correctness or safety.</p></section>')
    width, segments, legend, x = 600, [], [], 0.0
    for key in GRAPH_TOKENS + ('other',):
        count = buckets[key]
        if not count:
            continue
        segment = count / total * width
        segments.append(f'<rect class="seg-{key}" x="{x:.1f}" y="0" '
                        f'width="{segment:.1f}" height="16"/>')
        legend.append(f'<span><span class="swatch swatch-{key}" aria-hidden="true"></span>'
                      f'{BUCKET_LABELS[key]}: {count}</span>')
        x += segment
    summary = ', '.join(f'{BUCKET_LABELS[key]} {buckets[key]}'
                        for key in GRAPH_TOKENS + ('other',) if buckets[key])
    return ('<section class="pr-health" aria-labelledby="pr-health-title">'
            '<h2 id="pr-health-title">PR health</h2>'
            f'<svg class="health-bar" viewBox="0 0 {width} 16" preserveAspectRatio="none" '
            f'role="img" aria-label="Findings by severity: {esc(summary)}">'
            + ''.join(segments) + '</svg>'
            + '<p class="health-legend">' + ''.join(legend) + '</p>'
            + f'<ul class="health-stats">{stats_html}</ul>' + note + '</section>')


# Colors are presentation aliases only. Unknown severity labels remain neutral.
PALETTES = {
    'critical': 'critical', 'blocker': 'critical', 'p0': 'critical',
    'high': 'high', 'p1': 'high',
    'medium': 'medium', 'moderate': 'medium', 'p2': 'medium',
    'low': 'low', 'p3': 'low',
    'info': 'info', 'informational': 'info', 'note': 'info',
}


def markdown_code(code):
    # Use a fence longer than any backtick run contained in the source.
    runs = re.findall(r'`+', code)
    fence = '`' * max(3, max((len(run) + 1 for run in runs), default=3))
    return fence + '\n' + code + '\n' + fence


def copy_text(finding, *, revision=None, limitations=None):
    parts = [f'## {finding["id"]}: {finding["title"]}',
             f'**Severity:** {finding["severity"]} | **Classification:** {finding["classification"]}']
    if revision:
        parts.append('**Reviewed revision:** ' + revision)
    parts.append('### Original code in context')
    if not finding['excerpts']:
        parts.append(finding['source_unavailable'])
    for excerpt in finding['excerpts']:
        end = excerpt['start_line'] + len(code_lines(excerpt['code'])) - 1
        parts.append(f'#### {excerpt["path"]}:{excerpt["start_line"]}-{end}')
        if excerpt.get('context_label'):
            parts.append(excerpt['context_label'])
        if excerpt.get('relationship'):
            parts.append(excerpt['relationship'])
        if excerpt.get('highlight_lines'):
            parts.append('Finding lines: ' + ', '.join(map(str, excerpt['highlight_lines'])))
        if excerpt.get('affected_lines'):
            parts.append('Affected lines: ' + ', '.join(map(str, excerpt['affected_lines'])))
        parts.append(markdown_code(excerpt['code']))
    parts.extend(['### Comment\n\n' + finding['comment'],
                  '### Evidence and uncertainty\n\n' + finding['evidence']])
    for diagram in finding.get('diagrams', []):
        parts.append('#### ' + diagram['title'] + '\n\n'
                     + ' → '.join(diagram['steps']) + '\n\n' + diagram['caption'])
    parts.append('### Recommendation\n\n' + finding['recommendation'])
    proposed = finding.get('proposed_code')
    parts.append('### Suggested change\n\n' + (markdown_code(proposed) if proposed is not None
                                              else finding['code_unavailable']))
    parts.append('### Verification\n\n' + finding['verification'])
    if limitations:
        parts.append('### Review limitations\n\n' + limitations)
    return '\n\n'.join(parts)


# Data is never interpolated into this script. Only its exact hash may execute.
SCRIPT = r'''
'use strict';

const themePicker = document.getElementById('review-theme');
if (themePicker) {
  const validTheme = (name) => Array.from(themePicker.options).some(option => option.value === name);
  const applyTheme = (name) => {
    if (!validTheme(name)) return;
    document.documentElement.dataset.theme = name;
    themePicker.value = name;
  };
  themePicker.disabled = false;
  try { const saved = localStorage.getItem('review-html-theme'); if (saved) applyTheme(saved); } catch (_) {}
  themePicker.addEventListener('change', () => {
    applyTheme(themePicker.value);
    try { localStorage.setItem('review-html-theme', themePicker.value); } catch (_) {}
  });
}
document.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-copy-target]');
  if (!button) return;
  const field = document.getElementById(button.dataset.copyTarget);
  const status = document.getElementById(button.dataset.status);
  let copied = false;
  try {
    if (window.isSecureContext && navigator.clipboard) {
      await navigator.clipboard.writeText(field.value);
      copied = true;
    }
  } catch (_) { /* Local-file clipboard permissions vary by browser. */ }
  if (!copied) {
    field.hidden = false;
    field.classList.add('copy-staging');
    field.focus({preventScroll: true});
    field.select();
    try { copied = document.execCommand('copy'); } catch (_) { copied = false; }
    field.classList.remove('copy-staging');
  }
  if (copied) {
    field.hidden = true;
    button.focus({preventScroll: true});
    status.textContent = 'Copied the finding, recommendation, and verification notes.';
  } else {
    field.scrollIntoView({block: 'nearest'});
    field.focus();
    field.select();
    status.textContent = 'Automatic copy is unavailable. Use Ctrl+C or Command+C on the selected text below.';
  }
});
'''

THEMES = {'paper': {'label': 'Warm paper',
           'scheme': 'light',
           'colors': {'canvas': '#e9e3d5',
                      'surface': '#f8f4e8',
                      'code': '#f0edde',
                      'panel': '#e9e6d5',
                      'border': '#d2ceba',
                      'text': '#303a30',
                      'muted': '#626653',
                      'dim': '#646856',
                      'accent': '#3e5e43',
                      'button-text': '#f5f1e4',
                      'related': '#696d50',
                      'critical': '#823f50',
                      'high': '#974a38',
                      'medium': '#7b601f',
                      'low': '#5b692d',
                      'info': '#3d6652'}},
 'latte': {'label': 'Catppuccin Latte',
           'scheme': 'light',
           'colors': {'canvas': '#dce0e8',
                      'surface': '#eff1f5',
                      'code': '#e6e9ef',
                      'panel': '#ccd0da',
                      'border': '#bcc0cc',
                      'text': '#4c4f69',
                      'muted': '#55576a',
                      'dim': '#565866',
                      'accent': '#7d32df',
                      'button-text': '#eff1f5',
                      'related': '#656878',
                      'critical': '#d20f39',
                      'high': '#b2460a',
                      'medium': '#935e15',
                      'low': '#2f751f',
                      'info': '#127176'}},
 'frappe': {'label': 'Catppuccin Frappé',
            'scheme': 'dark',
            'colors': {'canvas': '#232634',
                       'surface': '#303446',
                       'code': '#292c3c',
                       'panel': '#414559',
                       'border': '#51576d',
                       'text': '#c6d0f5',
                       'muted': '#acb4d5',
                       'dim': '#aeb5cc',
                       'accent': '#a6d189',
                       'button-text': '#232634',
                       'related': '#99a1be',
                       'critical': '#e8888a',
                       'high': '#ef9f76',
                       'medium': '#e5c890',
                       'low': '#a6d189',
                       'info': '#81c8be'}},
 'macchiato': {'label': 'Catppuccin Macchiato',
               'scheme': 'dark',
               'colors': {'canvas': '#181926',
                          'surface': '#24273a',
                          'code': '#1e2030',
                          'panel': '#363a4f',
                          'border': '#494d64',
                          'text': '#cad3f5',
                          'muted': '#a5adcb',
                          'dim': '#9fa6be',
                          'accent': '#a6da95',
                          'button-text': '#181926',
                          'related': '#939ab7',
                          'critical': '#ed8796',
                          'high': '#f5a97f',
                          'medium': '#eed49f',
                          'low': '#a6da95',
                          'info': '#8bd5ca'}},
 'mocha': {'label': 'Catppuccin Mocha',
           'scheme': 'dark',
           'colors': {'canvas': '#11111b',
                      'surface': '#1e1e2e',
                      'code': '#181825',
                      'panel': '#313244',
                      'border': '#45475a',
                      'text': '#cdd6f4',
                      'muted': '#a6adc8',
                      'dim': '#979cb3',
                      'accent': '#a6e3a1',
                      'button-text': '#11111b',
                      'related': '#9399b2',
                      'critical': '#f38ba8',
                      'high': '#fab387',
                      'medium': '#f9e2af',
                      'low': '#a6e3a1',
                      'info': '#94e2d5'}},
 'everforest-light': {'label': 'Everforest light',
                      'scheme': 'light',
                      'colors': {'canvas': '#efebd4',
                                 'surface': '#fdf6e3',
                                 'code': '#f4f0d9',
                                 'panel': '#e6e2cc',
                                 'border': '#bdc3af',
                                 'text': '#546269',
                                 'muted': '#566369',
                                 'dim': '#596457',
                                 'accent': '#5a7039',
                                 'button-text': '#fdf6e3',
                                 'related': '#647064',
                                 'critical': '#a34e89',
                                 'high': '#b63f3c',
                                 'medium': '#8c6400',
                                 'low': '#637001',
                                 'info': '#257556'}},
 'everforest-dark': {'label': 'Everforest dark',
                     'scheme': 'dark',
                     'colors': {'canvas': '#232a2e',
                                'surface': '#2d353b',
                                'code': '#232a2e',
                                'panel': '#343f44',
                                'border': '#475258',
                                'text': '#d3c6aa',
                                'muted': '#a1ada4',
                                'dim': '#a0aba4',
                                'accent': '#a7c080',
                                'button-text': '#232a2e',
                                'related': '#a0aba4',
                                'critical': '#d699b6',
                                'high': '#e88a8c',
                                'medium': '#dbbc7f',
                                'low': '#a7c080',
                                'info': '#83c092'}}}


def theme_css():
    rules = []
    for name, theme in THEMES.items():
        colors = theme["colors"]
        values = {**colors}
        for severity in ("critical", "high", "medium", "low", "info"):
            values["severity-" + severity] = colors[severity]
        for slot, severity in enumerate(GRAPH_TOKENS):
            fill = colors[severity]
            values["graph-" + str(slot)] = fill
            values["graph-" + str(slot) + "-text"] = readable_text_on(fill)
        selector = ":root, " if name == "paper" else ""
        declarations = ";".join("--" + key + ":" + value for key, value in values.items())
        rules.append(selector + ' :root[data-theme="' + name + '"]{color-scheme:' + theme["scheme"] + ";" + declarations + "}")
    return "\n".join(rules)


CSS = '''
:root { font-family: "Avenir Next", "Segoe UI", sans-serif; color: var(--text); background: var(--canvas); }
* { box-sizing: border-box; }
body { overflow-wrap: anywhere; margin: 0; line-height: 1.7; font-size: 15px; -webkit-font-smoothing: antialiased; }
body > header, main, footer { padding: 1.5rem clamp(1rem, 2.5vw, 2.5rem); max-width: 1920px; margin: auto; }
body > header { padding-bottom: .7rem; }
.report-scope, .report-meta dd, .review-limitations, figcaption, .context-label { white-space: pre-line; }
.report-scope { max-width: 100ch; margin: .5rem 0 1rem; color: var(--muted); }
.report-meta { display: flex; flex-wrap: wrap; gap: .75rem 3rem; margin: 0 0 .75rem; }
.report-meta div { min-width: 180px; max-width: 80ch; }
.report-meta dt { font-size: .75rem; color: var(--muted); }
.report-meta dd { margin: .15rem 0 0; font-size: .85rem; overflow-wrap: anywhere; }
.review-limitations { font-size: .8rem; color: var(--muted); padding: .5rem .75rem; border-left: 2px solid var(--border); background: var(--panel); max-width: 125ch; }
.review-limitations p { margin: 0; } .review-limitations strong { color: var(--text); font-weight: 600; }
nav { margin-top: .9rem; font-size: .8rem; } nav ul { margin-bottom: 0; }
main { padding-top: 1rem; }
h1 { margin: .2rem 0 .7rem; font-size: 1.75rem; letter-spacing: -.035em; font-weight: 650; line-height: 1.3; }
h2 { font-size: 1rem; margin: 0; font-weight: 650; } h3 { font-size: .85rem; margin: 0 0 1rem; color: var(--text); }
h4 { font-size: .8rem; margin: 1rem 0 .4rem; } p { margin: .6rem 0; overflow-wrap: anywhere; }
.meta, .status, figcaption, footer, .copy-status, .code-key, .omitted { font-size: .8rem; color: var(--muted); }
nav ul { display: flex; flex-wrap: wrap; gap: .4rem 1.5rem; padding-left: 1.2rem; }
a { color: var(--accent); text-underline-offset: .2em; } :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.finding { --tone: var(--muted); --tint: var(--panel); --wash: var(--panel); margin-bottom: 2rem; background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--tone); border-radius: 8px; }
.tone-critical { --tone: var(--severity-critical); --tint: color-mix(in srgb, var(--tone) 12%, var(--surface)); --wash: color-mix(in srgb, var(--tone) 7%, var(--code)); }
.tone-high { --tone: var(--severity-high); --tint: color-mix(in srgb, var(--tone) 12%, var(--surface)); --wash: color-mix(in srgb, var(--tone) 7%, var(--code)); }
.tone-medium { --tone: var(--severity-medium); --tint: color-mix(in srgb, var(--tone) 12%, var(--surface)); --wash: color-mix(in srgb, var(--tone) 7%, var(--code)); }
.tone-low { --tone: var(--severity-low); --tint: color-mix(in srgb, var(--tone) 12%, var(--surface)); --wash: color-mix(in srgb, var(--tone) 7%, var(--code)); }
.tone-info { --tone: var(--severity-info); --tint: color-mix(in srgb, var(--tone) 12%, var(--surface)); --wash: color-mix(in srgb, var(--tone) 7%, var(--code)); }
.finding > header { padding: 1rem 1.2rem; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; gap: 1rem; align-items: flex-start; }
.badge { display: inline-block; font-size: .75rem; padding: .12rem .5rem; margin: .5rem .35rem 0 0; border-radius: 4px; background: var(--panel); color: var(--muted); }
.severity { background: var(--tint); color: var(--text); border-left: 3px solid var(--tone); font-weight: 650; }
.columns { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr) minmax(0, 1fr); }
.pane { padding: 1.4rem; min-width: 0; font-size: .9375rem; } .pane + .pane { border-left: 1px solid var(--border); }
.source { border: 1px solid var(--border); border-radius: 6px; margin-bottom: 1.2rem; overflow: hidden; }
.source pre:focus-visible { outline-offset: -2px; }
.source-label { padding: .65rem .8rem; background: var(--panel); border-bottom: 1px solid var(--border); }
.source-label p { margin: 0; } .source-label strong { color: var(--text); font-weight: 600; }
.context-label { font-size: .8rem; color: var(--muted); } .relationship { padding: .35rem .7rem; }
pre { max-width: 100%; overflow-x: auto; margin: .6rem 0 1rem; background: var(--code); border: 1px solid var(--border); border-radius: 4px; padding: .65rem 0; line-height: 1.75; tab-size: 4; }
.source pre { margin: 0; border: 0; border-radius: 0; }
code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: .8rem; }
.line { display: flex; min-width: max-content; padding-right: 1rem; border-left: 3px solid transparent; }
.ln { flex: 0 0 4em; text-align: right; padding-right: 1em; color: var(--dim); user-select: none; }
.flagged { border-left-color: var(--tone); background: var(--wash); } mark { color: inherit; background: transparent; }
.affected { border-left: 3px dashed var(--related); background: var(--panel); }
.source:target, .line:target { outline: 2px solid var(--accent); outline-offset: -2px; }
.code-key { margin-bottom: .6rem; } .key { padding-left: .4rem; margin-right: .8rem; border-left: 3px solid var(--tone); } .key.related { border-left: 3px dashed var(--related); }
.omitted { padding: .25rem .7rem; border-top: 1px dashed var(--border); background: var(--code); }
figure { margin: 1.2rem 0; border-top: 1px solid var(--border); }
svg { display: block; width: 100%; max-width: 310px; margin: auto; } svg rect { fill: var(--code); stroke: var(--border); }
svg text { fill: var(--text); font-family: "Avenir Next", "Segoe UI", sans-serif; font-size: 13px; font-weight: 600; }
svg .gstep-0 rect { fill: var(--graph-0); stroke: var(--graph-0); } svg .gstep-0 text { fill: var(--graph-0-text); } svg .gstep-1 rect { fill: var(--graph-1); stroke: var(--graph-1); } svg .gstep-1 text { fill: var(--graph-1-text); } svg .gstep-2 rect { fill: var(--graph-2); stroke: var(--graph-2); } svg .gstep-2 text { fill: var(--graph-2-text); } svg .gstep-3 rect { fill: var(--graph-3); stroke: var(--graph-3); } svg .gstep-3 text { fill: var(--graph-3-text); } svg .gstep-4 rect { fill: var(--graph-4); stroke: var(--graph-4); } svg .gstep-4 text { fill: var(--graph-4-text); }
svg path { stroke: var(--muted); fill: none; stroke-width: 1.5; }
.status { border-left: 2px solid var(--border); padding-left: .7rem; }
button { font: inherit; font-size: .8rem; cursor: pointer; color: var(--button-text); background: var(--accent); border: 1px solid var(--accent); border-radius: 5px; padding: .5rem .75rem; min-height: 40px; white-space: normal; }
button:hover { background: var(--accent); border-color: var(--accent); } .copy-actions { max-width: 240px; flex-shrink: 0; } .copy-status { display: block; margin-top: .3rem; max-width: 34ch; }
.copy-field { color: var(--text); display: block; width: 100%; min-height: 14rem; padding: .8rem; font: .85rem/1.6 ui-monospace, monospace; border: 1px solid var(--border); background: var(--surface); }
[hidden] { display: none !important; } .copy-staging { position: fixed; left: -10000px; top: 0; }
.copy-help { padding: 0 1.2rem 1rem; }
.pr-health { margin: 1.1rem 0 .2rem; padding: 1rem 1.2rem; border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 8px; background: var(--surface); }
.pr-health h2 { margin-bottom: .4rem; }
.health-bar { width: 100%; max-width: 620px; height: 16px; display: block; margin: .3rem 0 .4rem; border-radius: 3px; }
.health-bar .seg-critical { fill: var(--severity-critical); } .health-bar .seg-high { fill: var(--severity-high); } .health-bar .seg-medium { fill: var(--severity-medium); } .health-bar .seg-low { fill: var(--severity-low); } .health-bar .seg-info { fill: var(--severity-info); } .health-bar .seg-other { fill: var(--muted); }
.health-legend { display: flex; flex-wrap: wrap; gap: .25rem 1.2rem; margin: .2rem 0 .7rem; font-size: .8rem; color: var(--muted); }
.swatch { display: inline-block; width: .75em; height: .75em; border-radius: 2px; margin-right: .35em; }
.swatch-critical { background: var(--severity-critical); } .swatch-high { background: var(--severity-high); } .swatch-medium { background: var(--severity-medium); } .swatch-low { background: var(--severity-low); } .swatch-info { background: var(--severity-info); } .swatch-other { background: var(--muted); }
.health-stats { display: flex; flex-wrap: wrap; gap: .3rem 1.6rem; font-size: .85rem; margin: 0; padding: 0; list-style: none; }
.health-note { font-size: .8rem; color: var(--muted); margin: .6rem 0 0; }
@media print { .pr-health { break-inside: avoid; } }
@media (max-width: 1100px) { .columns { grid-template-columns: 1fr; } .pane + .pane { border-left: 0; border-top: 1px solid var(--border); } }
@media (max-width: 600px) { .finding > header { display: block; } .copy-actions { margin-top: .7rem; max-width: none; } .pane { padding: 1rem; } }
@media print { :root[data-theme] { color-scheme: light;--canvas:#e9e3d5;--surface:#f8f4e8;--code:#f0edde;--panel:#e9e6d5;--border:#d2ceba;--text:#303a30;--muted:#626653;--dim:#646856;--accent:#3e5e43;--button-text:#f5f1e4;--related:#696d50;--critical:#823f50;--high:#974a38;--medium:#7b601f;--low:#5b692d;--info:#3d6652;--severity-critical:#823f50;--severity-high:#974a38;--severity-medium:#7b601f;--severity-low:#5b692d;--severity-info:#3d6652;--graph-0:#823f50;--graph-0-text:#ffffff;--graph-1:#974a38;--graph-1-text:#ffffff;--graph-2:#7b601f;--graph-2-text:#ffffff;--graph-3:#5b692d;--graph-3-text:#ffffff;--graph-4:#3d6652;--graph-4-text:#ffffff; } @page { size: landscape; margin: 12mm; } body { background: white; font-size: 10pt; } nav, .copy-actions, .copy-field, .copy-help { display: none !important; } body > header, main, footer { padding: .5rem; } .columns { display: block; } .pane { padding: .5rem; } .pane + .pane { border-left: 0; border-top: 1px solid #aaa; } pre { overflow: visible; white-space: pre-wrap; } .source { overflow: visible; } .line { min-width: 0; } .line > span:last-child { white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; } figure { break-inside: avoid; } h2, h3, h4 { break-after: avoid; } }

.report-title { display: flex; justify-content: space-between; align-items: flex-start; gap: 1rem; }
.theme-control { display: flex; align-items: center; gap: .6rem; font-size: .8rem; color: var(--muted); flex-shrink: 0; }
.theme-control select { font: inherit; max-width: 100%; padding: .5rem .7rem; border: 1px solid var(--border); border-radius: 5px; background: var(--surface); color: var(--text); min-height: 40px; }
button:hover { filter: brightness(.94); }
@media (max-width: 600px) { .report-title { flex-direction: column; } .theme-control { margin-bottom: .5rem; } }
@media print { .theme-control { display: none; } }
'''


def source_html(excerpt, prefix, comment_anchor):
    start = excerpt['start_line']
    end = start + len(code_lines(excerpt['code'])) - 1
    total = excerpt.get('total_lines')
    location = f'Lines {start}-{end}' + (f' of {total}' if total else '')
    before = f'<div class="omitted">Lines 1-{start - 1} not shown</div>' if start > 1 else ''
    after = (f'<div class="omitted">Lines {end + 1}-{total} not shown</div>'
             if total and end < total else '')
    return (f'<div class="source" id="{prefix}"><div class="source-label"><p><strong>' + esc(excerpt['path'])
            + '</strong></p><p class="context-label">'
            + esc(excerpt.get('context_label', 'Source excerpt')) + '</p><p class="context-label">' + location + '</p></div>'
            + ('<div class="relationship">' + text(excerpt['relationship']) + '</div>' if excerpt.get('relationship') else '')
            + before + code_block(excerpt['code'], start, excerpt.get('highlight_lines', []),
                                  prefix, comment_anchor, excerpt.get('affected_lines', []))
            + after + '</div>')


def render(data):
    validate(data)
    nav, rows = [], []
    for index, finding in enumerate(data['findings'], 1):
        anchor = f'finding-{index}'
        palette = PALETTES.get(finding['severity'].strip().lower(), 'neutral')
        nav.append(f'<li><a href="#{anchor}">{esc(finding["id"])}: {esc(finding["title"])}</a></li>')
        sources, links = [], []
        for n, excerpt in enumerate(finding['excerpts'], 1):
            prefix = f'{anchor}-source-{n}'
            sources.append(source_html(excerpt, prefix, anchor + '-comment'))
            lines = set(excerpt.get('highlight_lines', []) + excerpt.get('affected_lines', []))
            if not lines:
                links.append(f'<a href="#{prefix}">{esc(excerpt["path"])} (context)</a>')
            for line in sorted(lines):
                links.append(f'<a href="#{prefix}-L{line}">{esc(excerpt["path"])}:{line}</a>')
        if not sources:
            sources.append(text(finding['source_unavailable']))
        proposed = finding.get('proposed_code')
        fix = code_block(proposed) if proposed is not None else text(finding['code_unavailable'])
        payload = copy_text(finding, revision=data['revision'], limitations=data['limitations'])
        rows.append(f'<article class="finding tone-{palette}" id="{anchor}"><header><div>'
                    f'<h2>{esc(finding["id"])} · {esc(finding["title"])}</h2>'
                    f'<span class="badge severity">Severity: {esc(finding["severity"])}</span>'
                    f'<span class="badge">{esc(finding["classification"])}</span></div>'
                    f'<div class="copy-actions"><button type="button" data-copy-target="{anchor}-copy" '
                    f'data-status="{anchor}-copy-status" aria-label="Copy review as Markdown for '
                    f'{esc(finding["id"])}">Copy review as Markdown</button>'
                    f'<span class="copy-status" id="{anchor}-copy-status" role="status" aria-live="polite"></span>'
                    '</div></header>'
                    f'<textarea class="copy-field" id="{anchor}-copy" readonly hidden '
                    f'aria-label="Copyable review for {esc(finding["id"])}">{esc(payload)}</textarea>'
                    '<div class="columns"><section class="pane"><h3>Code in context</h3>'
                    '<p class="code-key"><span class="key">Finding</span>'
                    '<span class="key related">Affected code</span></p>'
                    + ''.join(sources) + '</section>'
                    f'<section class="pane" id="{anchor}-comment"><h3>Review comment</h3>'
                    + text(finding['comment']) + '<p class="meta">' + ' · '.join(links) + '</p>'
                    + '<h4>Evidence and uncertainty</h4>' + text(finding['evidence'])
                    + ''.join(diagram_html(d) for d in finding.get('diagrams', []))
                    + '</section><section class="pane"><h3>Recommendation</h3>'
                    + text(finding['recommendation']) + '<h4>Proposed code</h4>' + fix
                    + '<div class="status"><h4>Verification</h4>' + text(finding['verification'])
                    + '</div></section></div>'
                    '<noscript><p class="copy-help">Copy buttons require JavaScript. '
                    'You can still select and copy the review text directly.</p></noscript></article>')
    empty = '<p>No findings were supplied within this scope. This is not a guarantee of correctness or safety.</p>'
    theme = data.get('theme', 'paper')
    options = ''.join('<option value="' + key + '"' + (' selected' if key == theme else '') + '>' + esc(value['label']) + '</option>' for key, value in THEMES.items())
    digest = base64.b64encode(hashlib.sha256(SCRIPT.encode('utf-8')).digest()).decode('ascii')
    return (f'<!doctype html><html lang="en" data-theme="{theme}"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
            f'script-src \'sha256-{digest}\'; '
            'style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
            f'<title>{esc(data["title"])}</title><style>{theme_css()}{CSS}</style></head><body><header>'
            f'<div class="report-title"><h1>{esc(data["title"])}</h1>'
            f'<label class="theme-control" for="review-theme">Theme<select id="review-theme" disabled>{options}</select></label></div>'
             + '<p class="report-scope">' + esc(data['scope']) + '</p>'
            + '<dl class="report-meta"><div><dt>Reviewed revision</dt><dd>' + esc(data['revision'])
            + '</dd></div><div><dt>Review method</dt><dd>' + esc(data['method']) + '</dd></div></dl>'
            + '<aside class="review-limitations"><p><strong>Review limitations. </strong>' + esc(data['limitations']) + '</p></aside>'
            + health_html(data['findings'])
            + f'<nav aria-label="Findings"><ul>{"".join(nav)}</ul></nav></header><main>'
            + (''.join(rows) if rows else empty)
            + '</main><footer>Proposed code is not an applied change. Verification claims belong to the review, not the HTML renderer.</footer>'
            + f'<script>{SCRIPT}</script></body></html>')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    try:
        # Encode before creating the file, so a failed render never leaves an empty file
        # that blocks the retry ('x' refuses to overwrite).
        payload = render(json.loads(args.input.read_text(encoding='utf-8'))).encode('utf-8')
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with args.output.open('xb') as output:
            output.write(payload)
    except (ValueError, KeyError, TypeError, OSError, RecursionError) as exc:
        parser.exit(1, f'Render failed: {exc}\n')
    print(args.output.resolve())


if __name__ == '__main__':
    main()
