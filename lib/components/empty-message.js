/** What a panel shows when there is nothing to display in it yet. */
const etch = require("@lumine-code/etch");
const { dom } = etch;
function renderEmptyMessage() {
  return dom(
    "background-tips",
    null,
    dom(
      "ul",
      { className: "centered background-message" },
      dom("li", null, "No output to display"),
    ),
  );
}

module.exports = { renderEmptyMessage };
