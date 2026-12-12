function toggleOutputMode() {
  const item = require("./main").getOutputPane();
  if (item) return lumine.workspace.toggleDockItem(item);
}

module.exports = {
  toggleOutputMode,
};
