// The startup deserializer can run before activation or before the pane is
// attached. Keep its instance until the workspace takes it or it is retired.
const OUTPUT_AREA_URI = "lumine://jupyter-repl/output-area";
let outputPane = null;
let retiring = false;

function getOutputPane(create) {
  if (retiring) return;
  if (outputPane && !outputPane.isDestroyed()) return outputPane;
  const item = lumine.workspace.getPaneItemForURI(OUTPUT_AREA_URI) ?? create();
  outputPane = item;
  item.onDidDestroy(() => {
    if (outputPane === item) outputPane = null;
  });
  return item;
}

function destroyOutputPanes() {
  if (retiring) return;
  retiring = true;
  try {
    const items = lumine.workspace.getPaneItemsForURI(OUTPUT_AREA_URI);
    if (outputPane && !items.includes(outputPane)) items.push(outputPane);
    outputPane = null;
    for (const item of items) item.destroy();
  } finally {
    retiring = false;
  }
}

function isOutputAreaVisible() {
  const workspace = lumine.workspace;
  const item = workspace.getPaneItemForURI(OUTPUT_AREA_URI);
  return Boolean(
    item &&
    workspace.paneForItem(item)?.getActiveItem() === item &&
    workspace.paneContainerForItem(item)?.isContentVisible?.(),
  );
}

module.exports = { OUTPUT_AREA_URI, getOutputPane, destroyOutputPanes, isOutputAreaVisible };
