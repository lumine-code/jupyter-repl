/** @jsx etch.dom */
/** Shared waiting animation and inline execution-status markers. */
const etch = require("@lumine-code/etch"); // JSX factory
function renderSpinner(style, className = "inline-container spinner") {
  return (
    <div className={`${className} jupyter-waiting`} style={style}>
      <div className="jupyter-waiting-bar rect1" />
      <div className="jupyter-waiting-bar rect2" />
      <div className="jupyter-waiting-bar rect3" />
      <div className="jupyter-waiting-bar rect4" />
      <div className="jupyter-waiting-bar rect5" />
    </div>
  );
}

function renderStatus(status, style) {
  switch (status) {
    case "queued":
      return <div className="inline-container icon icon-clock queued" style={style} />;

    case "running":
      return renderSpinner(style);

    case "ok":
      return <div className="inline-container icon icon-check" style={style} />;

    case "empty":
      return <div className="inline-container icon icon-zap" style={style} />;

    default:
      return <div className="inline-container icon icon-x" style={style} />;
  }
}

module.exports = { renderStatus, renderSpinner };
