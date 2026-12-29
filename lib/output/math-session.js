// All text/latex outputs in one activation share the REPL's ordered macro
// definitions. Markdown gets a fresh document for each render in core.
let session;
let lifetime;

function getSession() {
  return (session ??= lumine.tools.math.createSession({ inlineBreaks: true }));
}

function warmMathJax() {
  return getSession().warm();
}

function renderLatexRuns(source, options) {
  return getSession().renderLatexRuns(source, options);
}

// Output components may be mounted by another package. Cancel their work
// immediately on service teardown even if the owner redraws on a later frame.
function outputLifetime() {
  return (lifetime ??= new AbortController()).signal;
}

function disposeMathJax() {
  const previous = session;
  const controller = lifetime;
  session = lifetime = null;
  controller?.abort();
  previous?.dispose();
}

module.exports = { warmMathJax, renderLatexRuns, outputLifetime, disposeMathJax };
