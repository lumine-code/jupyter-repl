const { OUTPUT_AREA_URI } = require("../output/output-dock");
const OutputArea = require("../components/output-area");
const BasePane = require("./base-pane");

class OutputPane extends BasePane {
  constructor(store) {
    super({
      title: "Output Area",
      iconName: "code",
      uri: OUTPUT_AREA_URI,
      defaultLocation: "right",
      allowedLocations: ["right", "left"],
      component: new OutputArea({ store, visible: false }),
      onDispose: () => {
        store.kernel?.outputStore?.clear();
      },
    });
    this.disposer.add(
      lumine.workspace.observeDockItemVisibility(this, (visible) =>
        this.component.setVisible(visible),
      ),
    );
  }

  serialize() {
    return { deserializer: "jupyter-repl/OutputPane" };
  }

  getSingletonKey() {
    return OUTPUT_AREA_URI;
  }
}

module.exports = OutputPane;
