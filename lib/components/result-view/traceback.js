const etch = require("@lumine-code/etch");
const { dom } = etch;
const fs = require("fs");
const path = require("path");
const { ansiNodes, truncateOutput } = require("../../output/ansi-utils");
const { parseTraceback } = require("../../traceback/traceback");
const { resolverForOutput } = require("../../traceback/traceback-context");
const { registerTarget } = require("../../traceback/traceback-targets");

function tracebackText(output) {
  return Array.isArray(output?.traceback) ? output.traceback.join("\n") : "";
}

function fileLink(frame, kernel, target) {
  const filename = frame.filename;
  // Kernels may return remote paths, pseudo-files, or URLs. A local absolute
  // regular file is the only default navigation target.
  if (
    (kernel && !kernel.capabilities.localSource) ||
    !filename ||
    !path.isAbsolute(filename) ||
    /[\0\r\n]/.test(filename)
  )
    return null;
  try {
    if (!fs.statSync(filename).isFile()) return null;
  } catch {
    return null;
  }
  return {
    title: "Open file at this traceback location",
    async open() {
      if (!target?.isCurrent()) return;
      const workspace = lumine.workspace;
      const window = workspace.getWindowForElement(target.element);
      if (!window) return;
      const { documentPane: pane } = workspace.resolveCommandContext(target.element);
      if (pane?.getContainer()?.getWindow() !== window) return;
      const activation = workspace.capturePaneActivation(
        window.getEditorContainer().getActivePane(),
      );
      try {
        const editor = await workspace.open(filename, {
          pane,
          searchAllPanes: "window",
          activation: {
            ...activation,
            isCurrent: () => target.isCurrent() && activation.isCurrent(),
          },
          initialLine: frame.line - 1,
          initialColumn: frame.column || 0,
        });
        if (target.isCurrent() && frame.endColumn != null && editor?.setSelectedBufferRange) {
          editor.setSelectedBufferRange(
            [
              [frame.line - 1, frame.column || 0],
              [frame.line - 1, frame.endColumn],
            ],
            { mode: "zone" },
          );
        }
      } finally {
        activation.dispose();
      }
    },
  };
}

class Traceback {
  constructor(props) {
    this.props = props;
    this.destroyed = false;
    this.generation = 0;
    this.registrations = [];
    etch.initialize(this);
    this.registerLocations();
  }
  update(props) {
    this.clearLocations();
    this.generation++;
    this.props = props;
    return etch.update(this);
  }
  destroy() {
    this.destroyed = true;
    this.generation++;
    this.clearLocations();
    return etch.destroySync(this);
  }

  clearLocations() {
    for (const registration of this.registrations) registration.dispose();
    this.registrations = [];
  }

  snapshotCurrent(snapshot) {
    if (
      this.destroyed ||
      this.generation !== snapshot.generation ||
      this.props.output !== snapshot.output ||
      this.props.kernel !== snapshot.kernel ||
      this.props.resolveTracebackFrame !== snapshot.resolver ||
      tracebackText(this.props.output) !== snapshot.text ||
      this.props.output?.ename !== snapshot.ename
    )
      return false;
    const kernel = snapshot.kernel;
    return (
      !kernel?.isDestroyed() &&
      kernel?.generation === snapshot.connectionGeneration &&
      (!kernel || kernel.connectionState === "ready") &&
      ![
        "loading",
        "recovering",
        "unresponsive",
        "restarting",
        "autorestarting",
        "shutting-down",
        "dead",
      ].includes(kernel?.executionState)
    );
  }

  resolveLocation(location, target) {
    const resolve = this.props.resolveTracebackFrame || resolverForOutput(this.props.output);
    return resolve?.(location) || fileLink(location, this.props.kernel, target);
  }

  registerLocations() {
    this.clearLocations();
    const snapshot = this.renderSnapshot;
    if (!snapshot || !this.snapshotCurrent(snapshot)) return;
    for (const { location, index } of this.renderedLocations) {
      const element = this.refs[`location-${index}`];
      if (!element) continue;
      const label = element.textContent;
      const isCurrent = () =>
        this.snapshotCurrent(snapshot) &&
        this.element.contains(element) &&
        element.textContent === label;
      this.registrations.push(
        registerTarget(
          element,
          () => (isCurrent() ? this.resolveLocation(location, { element, isCurrent }) : null),
          { isCurrent },
        ),
      );
    }
  }

  writeAfterUpdate() {
    this.registerLocations();
  }

  renderPart(part, index) {
    const link = part.location && this.resolveLocation(part.location);
    if (link) this.renderedLocations.push({ location: part.location, index });
    return dom(
      "pre",
      { className: "error-traceback traceback-frame", key: index },
      link
        ? dom(
            "span",
            {
              className: "traceback-location",
              ref: `location-${index}`,
              role: "link",
              tabIndex: 0,
            },
            ansiNodes(part.lines[0]),
          )
        : ansiNodes(part.lines[0]),
      part.lines.length > 1 ? ["\n", ...ansiNodes(part.lines.slice(1).join("\n"))] : null,
    );
  }

  render() {
    const { output } = this.props;
    const raw = tracebackText(output);
    this.renderedLocations = [];
    this.renderSnapshot = {
      generation: this.generation,
      output,
      text: raw,
      ename: output.ename,
      resolver: this.props.resolveTracebackFrame,
      kernel: this.props.kernel,
      connectionGeneration: this.props.kernel?.generation,
    };
    const { text, truncated } = truncateOutput(raw);
    const parts = text ? parseTraceback(text, output.ename) : [];
    const nodes = [];
    for (let index = 0; index < parts.length;) {
      const start = index;
      if (parts[index].library) {
        while (index < parts.length && parts[index].library) index++;
        nodes.push(
          dom(
            "details",
            {
              className: "traceback-library",
              key: start,
              onClick: (event) => event.stopPropagation(),
            },
            dom(
              "summary",
              null,
              index - start,
              " library ",
              index - start === 1 ? "frame" : "frames",
            ),
            parts.slice(start, index).map((part, offset) => this.renderPart(part, start + offset)),
          ),
        );
      } else {
        nodes.push(this.renderPart(parts[index], index));
        index++;
      }
    }
    return dom(
      "div",
      { className: "output-error structured-traceback", dataset: { hyperclickBoundary: "true" } },
      !text
        ? dom(
            "div",
            { className: "error-header" },
            dom("span", { className: "error-name" }, output.ename),
            output.evalue
              ? dom("span", { className: "error-value" }, ": ", ansiNodes(output.evalue))
              : null,
          )
        : null,
      nodes,
      truncated ? dom("div", { className: "output-truncated" }, "... traceback truncated") : null,
    );
  }
}

module.exports = Traceback;
