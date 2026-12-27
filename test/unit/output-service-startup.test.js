const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

describe("the output service bootstrap", () => {
  let main, factory, renderer, data, rendererLoads, dataLoads, factoryLoads;

  beforeEach((t) => {
    rendererLoads = 0;
    factoryLoads = 0;
    dataLoads = 0;
    const accumulator = { outputs: [] };
    data = { createOutputAccumulator: t.mock.fn(() => accumulator) };
    const accumulatorModule = { exports: {} };
    vm.runInNewContext(
      fs.readFileSync(path.join(__dirname, "../../lib/output/output-accumulator.js"), "utf8"),
      {
        module: accumulatorModule,
        require: (request) => {
          if (request !== "./output-utils") throw new Error(`Unexpected module: ${request}`);
          dataLoads++;
          return data;
        },
      },
    );
    factory = accumulatorModule.exports;
    renderer = {
      createOutputAccumulator: factory,
      renderOutput: t.mock.fn(),
      dispose: t.mock.fn(),
    };
    const mainModule = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../lib/main.js"), "utf8"), {
      module: mainModule,
      __dirname: path.resolve(__dirname, "../../lib"),
      require: (request) => {
        if (request === "lumine") return {};
        if (request === "./code-manager-state") return {};
        if (request === "./services/consumed/suggestion-list")
          return { consumeSuggestionList() {} };
        if (request === "node:path") return path;
        if (request === "./output/output-dock") return require("../../lib/output/output-dock");
        if (request === "./output/output-accumulator") {
          factoryLoads++;
          return factory;
        }
        if (request === "./output/output-service") {
          rendererLoads++;
          return { outputService: renderer };
        }
        throw new Error(`Unexpected bootstrap module: ${request}`);
      },
    });
    main = mainModule.exports;
  });

  it("keeps a cold kernel availability query independent of the runtime and session wrappers", () => {
    const service = main.provideJupyterKernel();
    assert.equal(service.peekKernelState({ item: {} }), null);
    assert.equal(rendererLoads, 0);
    assert.equal(dataLoads, 0);
  });

  it("connects the accumulator factory without loading data or renderer modules", () => {
    const service = main.provideJupyterOutput();
    assert.equal(main.provideJupyterOutput(), service);
    assert.equal("createOutputAccumulator" in service, true);
    assert.equal(factoryLoads, 0);
    assert.equal(service.createOutputAccumulator, factory);
    assert.equal(
      Object.getOwnPropertyDescriptor(service, "createOutputAccumulator").value,
      factory,
    );
    assert.equal(rendererLoads, 0);
    assert.equal(dataLoads, 0);
    assert.equal(factoryLoads, 1);

    const accumulator = service.createOutputAccumulator("initial");
    assert.deepEqual(
      data.createOutputAccumulator.mock.calls.map((call) => Array.from(call.arguments)),
      [["initial"]],
    );
    assert.deepEqual(accumulator, { outputs: [] });
    assert.equal(rendererLoads, 0);
    assert.equal(dataLoads, 1);
  });

  it("keeps the factory identity when rendering first loads the implementation", () => {
    const service = main.provideJupyterOutput();
    const captured = service.createOutputAccumulator;
    assert.equal(service.renderOutput, renderer.renderOutput);
    assert.equal(service.createOutputAccumulator, captured);
    assert.equal(captured, renderer.createOutputAccumulator);
    assert.equal(rendererLoads, 1);
    service.retire();
    service.retire();
    assert.equal(renderer.dispose.mock.callCount(), 1);
  });

  it("retires an unused facade without loading either implementation", () => {
    const service = main.provideJupyterOutput();
    service.retire();
    assert.equal(factoryLoads, 0);
    // The isolated module creates errors with its own realm's constructor.
    const retired = { name: "Error", message: /retired/ };
    assert.throws(() => service.createOutputAccumulator, retired);
    assert.throws(() => "createOutputAccumulator" in service, retired);
    assert.throws(
      () => Object.getOwnPropertyDescriptor(service, "createOutputAccumulator"),
      retired,
    );
    assert.equal(rendererLoads, 0);
    assert.equal(dataLoads, 0);
  });
});

describe("the output data bootstrap", () => {
  it("accumulates terminal text without loading JSX, Etch or ANSI rendering", () => {
    const requested = [];
    const isolatedModule = { exports: {} };
    vm.runInNewContext(
      fs.readFileSync(path.join(__dirname, "../../lib/output/output-utils.js"), "utf8"),
      {
        module: isolatedModule,
        require: (request) => {
          requested.push(request);
          if (request === "path" || request === "url") return require(request);
          if (request === "./stream-text") return require("../../lib/output/stream-text");
          throw new Error(`Unexpected output data dependency: ${request}`);
        },
      },
    );
    const accumulator = isolatedModule.exports.createOutputAccumulator();
    accumulator.append({ output_type: "stream", name: "stdout", text: "progress 0%\r" });
    accumulator.append({ output_type: "stream", name: "stdout", text: "done\n" });
    assert.deepEqual(
      Array.from(accumulator.outputs, ({ text }) => text),
      ["doneress 0%\n"],
    );
    assert.deepEqual(requested, ["path", "url", "./stream-text"]);
  });
});
