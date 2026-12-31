/** Shared waiting animation and inline execution-status markers. */
const etch = require("@lumine-code/etch");
const { dom } = etch;
function renderSpinner(style, className = "inline-container spinner") {
  return dom(
    "div",
    { className: `${className} jupyter-waiting`, style: style },
    dom("div", { className: "jupyter-waiting-bar rect1" }),
    dom("div", { className: "jupyter-waiting-bar rect2" }),
    dom("div", { className: "jupyter-waiting-bar rect3" }),
    dom("div", { className: "jupyter-waiting-bar rect4" }),
    dom("div", { className: "jupyter-waiting-bar rect5" }),
  );
}

function renderStatus(status, style) {
  switch (status) {
    case "queued":
      return dom("div", { className: "inline-container icon icon-clock queued", style: style });

    case "running":
      return renderSpinner(style);

    case "ok":
      return dom("div", { className: "inline-container icon icon-check", style: style });

    case "empty":
      return dom("div", { className: "inline-container icon icon-zap", style: style });

    default:
      return dom("div", { className: "inline-container icon icon-x", style: style });
  }
}

module.exports = { renderStatus, renderSpinner };
