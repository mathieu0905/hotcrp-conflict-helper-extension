# HotCRP External Conflict Helper

Human-in-the-loop conflict management for HotCRP.

Stop turning PC conflict checks into spreadsheet archaeology. This Chrome/Edge extension copies the exact paper-author and PC/reviewer context from a HotCRP edit page, lets you run the real conflict investigation wherever you trust it most, then imports structured evidence back into HotCRP and marks the right conflict controls for final human confirmation.

It is built for program chairs, PC chairs, authors, and research teams who want conflict handling to be fast, auditable, and hard to mess up.

## Why This Exists

HotCRP conflict lists are large. External evidence is scattered across DBLP, Google Scholar, author homepages, institutional pages, PDFs, and personal knowledge. Fully automatic conflict detection is brittle, but manually mapping evidence back to 500 reviewers is also painful.

This extension takes the boring part:

1. Read the current HotCRP paper authors and PC/reviewer controls.
2. Copy a clean context block with stable reviewer `uid`s.
3. Accept JSON produced by your own agent or manual workflow.
4. Strictly match results back to the current HotCRP page.
5. Show evidence next to each matched reviewer.
6. Let you explicitly confirm before HotCRP is modified.

## What It Does

- Copies paper authors, emails, affiliations, PC/reviewer names, affiliations, HotCRP `uid`s, and current conflict state.
- Provides an agent-friendly JSON schema for importing conflict results.
- Parses imported conflict evidence and matches reviewers by `uid` first, then strict name matching.
- Supports the HotCRP conflict categories:
  - `No Conflict`
  - `Institutional`
  - `Personal`
  - `Other`
  - `Recent Collaborator`
  - `Advisor/Advisee`
- Shows evidence popovers with title, year, venue, source, URL, paper author, and matched reviewer name.
- Writes conflict values only after you click the confirmation button.
- Never auto-saves the HotCRP form.

## What It Deliberately Does Not Do

- It does not perform web searches from the extension UI.
- It does not scrape Google Scholar or private pages.
- It does not trust author-provided conflict declarations.
- It does not silently change HotCRP state.
- It does not replace judgment. It removes the mechanical mapping work around judgment.

## Workflow

1. Open a HotCRP paper edit page with editable PC conflicts.
2. Click `Copy authors + PC info`.
3. Give the copied context to your own agent, script, or manual review workflow.
4. Paste the returned JSON into `Paste manual/agent verification result`.
5. Click `Parse and mark`.
6. Inspect evidence badges and result cards.
7. Click `Confirm high-confidence checks`.
8. Save the HotCRP form yourself.

## Import JSON

The copied context includes the schema. The core shape is:

```json
{
  "conflicts": [
    {
      "uid": "524",
      "reviewer_name": "Wei Ma",
      "conflict_category": "Recent Collaborator",
      "confidence": 0.96,
      "evidence": [
        {
          "type": "coauthor",
          "paper_author": "Zhihao Lin",
          "matched_reviewer_author": "Wei Ma 0014",
          "title": "HapRepair: Learn to Repair OpenHarmony Apps.",
          "year": 2025,
          "venue": "SIGSOFT FSE Companion",
          "source": "DBLP",
          "url": "https://dblp.org/rec/conf/sigsoft/LinZMC00H025"
        }
      ]
    }
  ]
}
```

Use `uid` whenever possible. It is the safest way to map an external finding back to the exact HotCRP PC/reviewer control.

If nothing is found:

```json
{"conflicts":[]}
```

## Installation

For local use:

1. Clone or download this repository.
2. Open `chrome://extensions` or `edge://extensions`.
3. Enable Developer Mode.
4. Click `Load unpacked`.
5. Select this repository directory.
6. Reload the HotCRP tab after updating the extension source.

The content script runs on web pages, but the panel only mounts on pages that look like HotCRP paper pages with editable conflict controls.

## Development

There is no build step. The extension is plain Manifest V3 JavaScript.

Run the lightweight checks:

```bash
node --check src/content.js
node --check src/background.js
node --check src/popup.js
node tests/content.test.js
node tests/background.test.js
```

`tests/current-page-smoke.test.js` is kept for legacy background-search experiments, but the default UI no longer exposes automatic database search.

## Privacy And Safety

The extension keeps the decision loop explicit:

- You choose what context to copy.
- You choose which external agent or workflow to trust.
- You paste back only the findings you want to import.
- You inspect evidence in-page.
- You confirm before HotCRP controls are changed.
- You still manually save the HotCRP form.

## License

MIT
