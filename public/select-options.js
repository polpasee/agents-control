// The empty "—" option plus one per value, as <option> markup; `esc` escapes text for HTML.
export const optionsHtml = (values, esc) => ['<option value="">—</option>', ...values.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`)].join('');

// Drops the temporary option of the previous task, then adds one for a stored value outside the list
// (an old alias) so Save keeps it. `makeOption(v)` builds a plain option element; the mark is `data-temp`.
export function keepStoredOption(select, v, makeOption) {
  select.querySelectorAll('option[data-temp]').forEach((o) => o.remove());
  if (v && ![...select.options].some((o) => o.value === v)) {
    const o = makeOption(v);
    o.dataset.temp = '';
    select.add(o);
  }
}
