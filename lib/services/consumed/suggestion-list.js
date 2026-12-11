const { Disposable, ServiceSelection } = require("lumine");

let suggestionLists;

function activateSuggestionList() {
  suggestionLists = new ServiceSelection();
  return suggestionLists;
}

function consumeSuggestionList(service, delivery) {
  return suggestionLists?.add(service, delivery) ?? new Disposable();
}

function cancelAutocomplete(editor) {
  if (!editor || editor.isDestroyed?.()) return;
  suggestionLists?.current?.cancel(editor);
}

module.exports = { activateSuggestionList, consumeSuggestionList, cancelAutocomplete };
