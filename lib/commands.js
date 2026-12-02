function toggleOutputMode() {
  return lumine.workspace.toggleDockItem(require("./main").getOutputPane());
}

module.exports = {
  toggleOutputMode,
};
