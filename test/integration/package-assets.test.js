const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// Guards for the CSON -> JSON and Less -> CSS migrations. If someone
// reintroduces a CSON keymap/menu or a Less stylesheet, these fail.
describe("jupyter-repl package assets", () => {
  const root = path.join(__dirname, "../..");

  it("provides keymaps and menus as JSON, not CSON", () => {
    assert.equal(fs.existsSync(path.join(root, "keymaps/main.json")), true);
    assert.equal(fs.existsSync(path.join(root, "menus/main.json")), true);
    assert.equal(fs.existsSync(path.join(root, "keymaps/jupyter-repl.cson")), false);
    assert.equal(fs.existsSync(path.join(root, "menus/jupyter-repl.cson")), false);
  });

  it("ships keymap and menu JSON that parse", () => {
    // The editor loads keymaps through season, which tolerates comments, so
    // JSON.parse alone is the wrong reader.
    const keymap = JSON.parse(
      fs.readFileSync(path.join(root, "keymaps/main.json"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
    );
    assert.notEqual(keymap["lumine-workspace"], undefined);
    // alt-enter belongs to intentions, whose only command it is; a more
    // specific block here took it silently in every non-dock editor.
    const editorBlock =
      keymap["lumine-workspace lumine-text-editor:not([mini]):not(lumine-dock lumine-text-editor)"];
    assert.equal(editorBlock["alt-enter"], undefined);
    // The cell-run bindings moved to the jupyter-cells package with their
    // commands; nothing here may claim them back.
    assert.equal(editorBlock["alt-shift-enter"], undefined);
    assert.equal(editorBlock["cmdorctrl-alt-shift-enter"], undefined);
    assert.equal(editorBlock["cmdorctrl-shift-enter"], undefined);
    assert.equal(editorBlock["cmdorctrl-enter"], undefined);
    assert.equal(editorBlock["shift-enter"], undefined);
    assert.equal(editorBlock["alt-j r"], "jupyter-repl:run");
    assert.equal(editorBlock["alt-j s"], "jupyter-repl:run-and-move-down");
    assert.equal(editorBlock["alt-j d"], "jupyter-repl:move-down-and-run");
    assert.equal(editorBlock["alt-j x"], "jupyter-repl:clear-results");
    assert.equal(editorBlock["cmdorctrl-shift-backspace"], undefined);
    assert.equal(editorBlock["cmdorctrl-alt-backspace"], undefined);
    assert.equal(keymap["lumine-workspace"]["alt-j k m"], "jupyter-repl:toggle-kernel-commands");

    const menu = JSON.parse(fs.readFileSync(path.join(root, "menus/main.json"), "utf8"));
    assert.equal(Array.isArray(menu.menu), true);
    // Every menu entry must use the valid `command` key, never the `commands`
    // typo that silently disabled two entries in the old CSON menu.
    assert.ok(!JSON.stringify(menu).includes('"commands"'));
    assert.ok(JSON.stringify(menu).includes('"jupyter-repl:toggle-kernel-commands"'));
    assert.ok(JSON.stringify(menu).includes('"jupyter-repl:move-down-and-run"'));
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(fs.existsSync(path.join(root, "styles/main.css")), true);
    assert.equal(fs.existsSync(path.join(root, "styles/jupyter-repl.less")), false);

    const css = fs.readFileSync(path.join(root, "styles/main.css"), "utf8");
    assert.ok(css.includes("var(--"));
    assert.ok(!css.includes('@import "ui-variables"'));
    assert.ok(!css.includes('@import "syntax-variables"'));
    // No leftover Less color functions (ignore prose in comments).
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(
      cssWithoutComments,
      /\blighten\(|\bfadein\(|\bcontrast\(|\baverage\(|\bfade\(/,
    );
  });

  it("adds select lists through the editor workspace factory", () => {
    const sources = [];
    const collect = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          collect(full);
        } else if (entry.name.endsWith(".js")) {
          sources.push(full);
        }
      }
    };
    collect(path.join(root, "lib"));

    assert.equal(
      sources.some((file) =>
        fs.readFileSync(file, "utf8").includes("lumine.workspace.addSelectList"),
      ),
      true,
    );
  });
});
