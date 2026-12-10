const { Disposable } = require("lumine");

const edges = [];

function consumeSuggestionList(service) {
  const edge = { service };
  edges.push(edge);
  return new Disposable(() => {
    const index = edges.indexOf(edge);
    if (index >= 0) edges.splice(index, 1);
  });
}

function cancelAutocomplete(editor) {
  if (!editor || editor.isDestroyed?.()) return;
  edges.at(-1)?.service.cancel(editor);
}

module.exports = { consumeSuggestionList, cancelAutocomplete };
