const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { grammarToLanguage, kernelSpecProvidesGrammar } = require("../../lib/utils");

// Lumine ships a dedicated IPython tree-sitter grammar for .ipy files
// (scope source.python.ipy). It is a dialect of python, so jupyter-repl must
// map it to python kernels via the builtin grammar-language alias.
describe("IPython grammar language mapping", () => {
  const ipythonGrammar = { name: "IPython", scopeName: "source.python.ipy" };
  const pythonGrammar = { name: "Python", scopeName: "source.python" };

  beforeEach(() => {
    lumine.config.set("jupyter-repl.languageMappings", "");
  });

  it("maps the IPython grammar to the python kernel language", () => {
    assert.equal(grammarToLanguage(ipythonGrammar), "python");
    assert.equal(grammarToLanguage(pythonGrammar), "python");
  });

  it("matches python kernelspecs to the IPython grammar", () => {
    const spec = { name: "python3", language: "python" };
    assert.equal(kernelSpecProvidesGrammar(spec, ipythonGrammar), true);
    assert.equal(kernelSpecProvidesGrammar(spec, pythonGrammar), true);
  });

  it("does not match unrelated kernelspecs", () => {
    const spec = { name: "ir", language: "r" };
    assert.equal(kernelSpecProvidesGrammar(spec, ipythonGrammar), false);
  });

  it("lets user languageMappings override the builtin alias", () => {
    lumine.config.set("jupyter-repl.languageMappings", JSON.stringify({ julia: "IPython" }));
    assert.equal(grammarToLanguage(ipythonGrammar), "julia");
  });
});
