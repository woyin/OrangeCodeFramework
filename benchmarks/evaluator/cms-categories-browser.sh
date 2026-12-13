# Browser acceptance fragment: category management console (two shared arms).
#
# This file is a fragment, not a runner. The integrator sources it once the
# shared agent-browser session is logged in as an account that may manage
# categories (editor or administrator), for example right after
# cms-article-browser.sh at the end of cms-users-browser.sh.
#
# Contract from the sourcing script:
#   $arm       arm-b or arm-e
#   $front     preview origin (http://127.0.0.1:<port>)
#   $evidence  absolute evidence directory
#   browser()  agent-browser bound to the live session
#
# Positive category management checks against the real CMS console
# (/admin/categories), matching spec 01-cms-spec.md section 5 and CMS-09:
#   CB-01  create a category from the console form and see it listed
#   CB-02  rename it in place, and the renamed row replaces the old one
#   CB-03  the renamed category is offered by the new-article category select
#   CB-04  delete it and the row disappears from the console list
#
# Both arms confirm deletion through window.confirm(); the fragment accepts the
# next dialog inside the page context so the real delete path still runs. Every
# step writes a snapshot or text artifact under $evidence, so a failure leaves
# the exact page state behind. The first failed assertion exits nonzero; the
# sourcing script's EXIT trap closes browser and preview server.
set -eu

: "${arm:?arm is required}" "${front:?front is required}" "${evidence:?evidence is required}"
if ! command -v browser >/dev/null 2>&1; then
  printf '%s\n' 'cms-categories-browser: browser() helper is missing' >&2
  exit 2
fi

case "$arm" in
  arm-b)
    name_sel='#new-name'
    slug_sel='#new-slug'
    create_label='Create category'
    edit_label='Edit'
    edit_name_sel='tbody input[aria-label="Category name"]'
    edit_slug_sel='tbody input[aria-label="Category slug"]'
    row_sel='tbody tr'
    article_category_sel='#category'
    ;;
  arm-e)
    name_sel='#category-name'
    slug_sel='#category-slug'
    create_label='Create'
    edit_label='Rename'
    edit_name_sel='ul li input:first-of-type'
    edit_slug_sel='ul li input:last-of-type'
    row_sel='ul li'
    article_category_sel='#article-category'
    ;;
  *) exit 2 ;;
esac

checks="$evidence/categories-browser.checks.tsv"
: > "$checks"
record() {
  printf '%s\t%s\n' "$1" "$2" >> "$checks"
}

marker=$(node -p 'require("node:crypto").randomUUID()')
category_name="Browser category $marker"
category_slug="browser-category-$marker"
renamed_name="Renamed category $marker"
renamed_slug="renamed-category-$marker"

# Click a button by its exact visible label inside the row that shows the given
# category text. A synthetic click avoids depending on the scroll position at
# the 390 px viewport set earlier in the run.
click_row_button() {
  browser eval "(() => {
    const row = Array.from(document.querySelectorAll('$row_sel')).find((element) => element.innerText.includes('$1'));
    if (!row) throw new Error('category row not found: $1');
    const button = Array.from(row.querySelectorAll('button')).find((element) => element.textContent.trim() === '$2');
    if (!button) throw new Error('button not found: $2');
    button.click();
    return true;
  })()" > /dev/null
}

browser open "$front/admin/categories"
browser wait 'main h1'
browser wait "$name_sel"
browser wait --fn "document.querySelectorAll('$row_sel').length > 0"
browser fill "$name_sel" "$category_name"
browser fill "$slug_sel" "$category_slug"
browser eval "(() => { const button = Array.from(document.querySelectorAll('button')).find((element) => element.textContent.trim() === '$create_label'); if (!button) throw new Error('create button not found'); button.click(); return true; })()" > /dev/null
browser wait --fn "Array.from(document.querySelectorAll('$row_sel')).some((element) => element.innerText.includes('$category_name') && element.innerText.includes('$category_slug'))"
browser get text 'main' > "$evidence/categories-created-state.txt"
browser snapshot -i > "$evidence/categories-created.snapshot"
record CB-01 'created a category from the console form and the list shows its name and slug'

click_row_button "$category_name" "$edit_label"
browser wait "$edit_name_sel"
browser fill "$edit_name_sel" "$renamed_name"
browser fill "$edit_slug_sel" "$renamed_slug"
browser eval "(() => { const button = Array.from(document.querySelectorAll('button')).find((element) => element.textContent.trim() === 'Save'); if (!button) throw new Error('save button not found'); button.click(); return true; })()" > /dev/null
browser wait --fn "(() => { const rows = Array.from(document.querySelectorAll('$row_sel')); return rows.some((element) => element.innerText.includes('$renamed_name') && element.innerText.includes('$renamed_slug')) && !rows.some((element) => element.innerText.includes('$category_name')); })()"
browser get text 'main' > "$evidence/categories-renamed-state.txt"
browser snapshot -i > "$evidence/categories-renamed.snapshot"
record CB-02 'renamed the category in place and the renamed row replaced the previous one'

browser open "$front/admin/articles/new"
browser wait 'main h1'
browser wait "$article_category_sel"
browser wait --fn "Array.from(document.querySelectorAll('$article_category_sel option')).some((option) => option.textContent.trim() === '$renamed_name')"
browser snapshot -i > "$evidence/categories-article-select.snapshot"
record CB-03 'the renamed category is offered by the new-article category select'

browser open "$front/admin/categories"
browser wait --text "$renamed_name"
# Both arms confirm deletion with window.confirm(); accept it in the page so the
# console delete path and its refresh still execute.
browser eval 'window.confirm = () => true; true' > /dev/null
click_row_button "$renamed_name" 'Delete'
browser wait --fn "!Array.from(document.querySelectorAll('$row_sel')).some((element) => element.innerText.includes('$renamed_name'))"
browser get text 'main' > "$evidence/categories-deleted-state.txt"
browser snapshot -i > "$evidence/categories-deleted.snapshot"
record CB-04 'deleted the unused category and its row disappeared from the console list'
