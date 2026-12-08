export function phase3Forms(h, act) {
  const input = (name, value = '', attrs = {}) => h('input', {type: 'text', name, value, required: true, ...attrs});
  const label = (text, control) => h('label', {class: 'field'}, text, control);
  const select = (name, options, selected) => h('select', {name},
    options.map(option => {
      const [value, text] = Array.isArray(option) ? option : [option, option];
      return h('option', {value, selected: value === selected}, text);
    }));
  function form(fields, caption, action, message) {
    const button = h('button', {type: 'submit', class: fields.length ? null : 'secondary'}, caption);
    return h('form', {class: 'toolbar phase3-form', onsubmit: event => {
      event.preventDefault();
      act(button, action, message);
    }}, fields, button);
  }
  return {input, label, select, form};
}
