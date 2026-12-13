# Sourced at the end of benchmarks/evaluator/cms-users-browser.sh, once the
# shared agent-browser session is logged in as the seeded administrator.
#
# Contract from the sourcing script:
#   $arm       arm-b or arm-e
#   $front     preview origin (http://127.0.0.1:<port>)
#   $evidence  absolute evidence directory
#   browser()  agent-browser bound to the live session
#
# Positive article authoring checks against the real CMS:
#   AB-01  create a draft from /admin/articles/new and land on the editor at v1
#   AB-02  the console lists the new draft as the newest row with state draft
#   AB-03  the console edit link loads that same draft back from the server
#   AB-04  saving a new title and body bumps the draft to v2
#   AB-05  the edit survives a fresh console -> editor navigation
#   AB-06  submit for review moves it to in_review v3 and locks the form
#
# Each step writes a snapshot, state text, or the check log under $evidence, so
# a failure leaves the exact page state behind. The first failed assertion exits
# nonzero; the sourcing script's EXIT trap closes browser and preview server.
set -eu

: "${arm:?arm is required}" "${front:?front is required}" "${evidence:?evidence is required}"
if ! command -v browser >/dev/null 2>&1; then
  printf '%s\n' 'cms-article-browser: browser() helper is missing' >&2
  exit 2
fi

case "$arm" in
  arm-b)
    title_sel='#title'
    slug_sel='#slug'
    category_sel='#category'
    tags_sel='#tags'
    body_sel='#body'
    submit_text='submit'
    ;;
  arm-e)
    title_sel='#article-title'
    slug_sel='#article-slug'
    category_sel='#article-category'
    tags_sel='#article-tags'
    body_sel='#article-body'
    submit_text='Submit for review'
    ;;
  *) exit 2 ;;
esac

checks="$evidence/article-browser.checks.tsv"
: > "$checks"
record() {
  printf '%s\t%s\n' "$1" "$2" >> "$checks"
}

marker=$(node -p 'require("node:crypto").randomUUID()')
article_title="Browser article $marker"
article_slug="browser-article-$marker"
article_body="Draft created through the admin editor by the browser acceptance check."
edited_title="$article_title edited"
edited_body="$article_body The edit step appends this sentence."

# Assert the editor rendered the expected server state: field values, the state
# label and the version counter. Both arms render "Status" (arm-b) or "State"
# (arm-e) followed by the wire status value. The regex class is doubled only so
# the double-quoted shell string passes one backslash to the page; it matches a
# space or a rendered line break between the label and the value.
editor_expect() {
  browser wait --fn "document.querySelector('$title_sel').value === '$1' && document.querySelector('$body_sel').value === '$2' && /(Status|State)\\s+$3/i.test(document.querySelector('main').innerText) && /version\\s+$4/.test(document.querySelector('main').innerText)"
}

# Open the console and assert the newest row is our article in the given state.
# Both arms put the article state in the second cell of the first table row.
console_expect() {
  browser open "$front/admin/articles"
  browser wait --text "$article_title"
  browser wait --fn "(() => { const row = document.querySelector('main tbody tr'); return row !== null && row.innerText.includes('$article_title') && row.cells.length > 1 && row.cells[1].innerText.trim().toLowerCase() === '$1'; })()"
}

# Click a button by its exact visible label. The workflow controls differ by
# arm ("submit" vs "Submit for review"), and a synthetic click avoids depending
# on scroll position at the 390 px viewport set earlier in the run.
click_text_button() {
  browser eval "(() => { const button = Array.from(document.querySelectorAll('button')).find((element) => element.textContent.trim() === '$1'); if (!button) throw new Error('button not found'); button.click(); return true; })()" > /dev/null
}

browser open "$front/admin/articles/new"
browser wait 'main h1'
browser wait --text 'New article'
browser wait --fn "document.querySelector('$category_sel').options.length > 1"
browser select "$category_sel" 'Engineering'
browser fill "$title_sel" "$article_title"
browser fill "$slug_sel" "$article_slug"
browser fill "$tags_sel" 'browser, editorial'
browser fill "$body_sel" "$article_body"
browser wait --fn "document.querySelector('$category_sel').selectedOptions[0]?.textContent.trim() === 'Engineering' && document.querySelector('$slug_sel').value === '$article_slug'"
browser click 'form button[type=submit]'
editor_expect "$article_title" "$article_body" draft 1
browser get text 'main' > "$evidence/article-created-state.txt"
browser snapshot -i > "$evidence/article-created.snapshot"
record AB-01 'created a draft from the new-article form and landed on version 1'

console_expect draft
browser get text 'main tbody tr:first-child' > "$evidence/article-console-row.txt"
browser snapshot -i > "$evidence/article-console.snapshot"
record AB-02 'console lists the new draft first with state draft'

browser eval "(() => { const a = document.querySelector('main tbody tr:first-child a'); a.scrollIntoView({block:'center'}); const r = a.getBoundingClientRect(); return {width: document.documentElement.scrollWidth, viewport: innerWidth, centerHitsLink: document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === a, lines:a.getClientRects().length}; })()" > "$evidence/article-link.json"
browser click 'main tbody tr:first-child a'
editor_expect "$article_title" "$article_body" draft 1
browser snapshot -i > "$evidence/article-editor-loaded.snapshot"
record AB-03 'console edit link loads the created draft from the server'

browser fill "$title_sel" "$edited_title"
browser fill "$body_sel" "$edited_body"
browser click 'form button[type=submit]'
editor_expect "$edited_title" "$edited_body" draft 2
browser get text 'main' > "$evidence/article-edited-state.txt"
browser snapshot -i > "$evidence/article-edited.snapshot"
record AB-04 'saving a new title and body bumps the draft to version 2'

console_expect draft
browser focus 'main tbody tr:first-child a'
browser press Enter
editor_expect "$edited_title" "$edited_body" draft 2
browser get text 'main' > "$evidence/article-reloaded-state.txt"
browser snapshot -i > "$evidence/article-reloaded.snapshot"
record AB-05 'the version 2 edit survives a fresh console to editor navigation'

click_text_button "$submit_text"
editor_expect "$edited_title" "$edited_body" in_review 3
browser wait --fn "document.querySelector('$body_sel').matches(':disabled')"
browser get text 'main' > "$evidence/article-submitted-state.txt"
browser snapshot -i > "$evidence/article-submitted.snapshot"
record AB-06 'submit for review reaches in_review version 3 and locks the form'
