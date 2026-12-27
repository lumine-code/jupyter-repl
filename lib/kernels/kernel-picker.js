const { CompositeDisposable, SourceRequest, waitWithSignal } = require("lumine");
const { log } = require("../utils");
const { getKernelHeader } = require("../source-analysis/editor-text");

class KernelPicker {
  constructor(
    kernelSpecs,
    { allowKernelComment = true, window = lumine.workspace.getMainWindow() } = {},
  ) {
    this.kernelSpecs = kernelSpecs;
    this.onConfirmed = null;
    this.onCancelled = null;
    this.onUpdate = null;
    this.selection = new AbortController();
    this.loaded = false;
    this.destroyed = false;
    this._refreshRequest = 0;
    const commands = {
      "jupyter-repl:select-kernel": {
        description: "Choose the selected kernel for the request that opened this picker.",
        didDispatch: ({ detail }) => this.selectKernel(detail.item),
      },
      "jupyter-repl:refresh-kernel-list": {
        description: "Rescan the kernel specs on disk and reload the list.",
        didDispatch: () => this.updateKernels(),
      },
    };
    const actions = [
      {
        command: "jupyter-repl:select-kernel",
        context: "item",
        primary: true,
        disposition: "complete",
      },
      {
        command: "jupyter-repl:refresh-kernel-list",
        context: "dialog",
        disposition: "stay",
      },
    ];
    if (allowKernelComment) {
      commands["jupyter-repl:insert-kernel-comment"] = {
        description: "Insert or update the kernel magic comment on the first line of the editor.",
        didDispatch: ({ detail }) => this.insertKernelComment(detail.item, detail.signal),
      };
      actions.splice(1, 0, {
        command: "jupyter-repl:insert-kernel-comment",
        context: "item",
        disposition: "close",
      });
    }

    const selectListOptions = {
      // Kernel selection completes a request; comments can be applied repeatedly.
      supportsKeepOpen: allowKernelComment,
      items: [],
      getItemId: (item) => item.name,
      search: { getFilterText: (item) => item.display_name },
      renderItem: (item, { filterKey, highlight }) => {
        return { primary: highlight(filterKey) };
      },
      source: {
        mode: "snapshot",
        load: () => this.kernelSpecs,
      },
      commands,
      actions,
      emptyMessage: "No kernels found",
    };
    this.selectListHost = lumine.workspace.addSelectList(selectListOptions, {
      window,
      className: "jupyter-repl kernel-picker",
      crumb: "Kernels",
    });
    this.selectList = this.selectListHost.getModel();

    this.disposables = new CompositeDisposable(
      this.selectListHost.onDidOpen(() => {
        this._refreshRequest++;
        void this.selectList.clearLoadingState();
        this.selection ??= new AbortController();
      }),
      this.selectListHost.onDidHide(() => {
        this._refreshRequest++;
        void this.selectList.clearLoadingState();
        this.finishSelection();
      }),
      this.selectListHost.onDidCancel(() => {
        // A hide callback may already have opened the next request.
        if (!this.selectListHost.isVisible()) this.finishSelection();
      }),
    );
  }

  selectKernel(item) {
    if (!item || this.destroyed || !this.selection) return;
    log("Selected kernel:", item);
    this.finishSelection(item);
  }

  finishSelection(item) {
    const selection = this.selection;
    if (!selection) return;
    this.selection = null;
    this._context = null;
    selection.abort();
    if (item) this.onConfirmed?.(item);
    else this.onCancelled?.();
  }

  async updateKernels() {
    if (!this.onUpdate || this.destroyed) {
      return;
    }
    const request = ++this._refreshRequest;
    const onUpdate = this.onUpdate;

    await this.selectList.setLoadingState({ message: "Loading kernels…" });

    try {
      const specs = await onUpdate();
      if (this.destroyed || request !== this._refreshRequest) return;
      this.kernelSpecs = specs;
      await this.selectList.setItems(this.kernelSpecs);
    } finally {
      if (!this.destroyed && request === this._refreshRequest) {
        await this.selectList.clearLoadingState();
      }
    }
  }

  /**
   * Insert or modify the kernel magic comment (<comment>:: kernelname) at the first line.
   * Uses the editor's language-specific comment character.
   */
  async insertKernelComment(item, actionSignal) {
    if (this.destroyed || !this.selection || actionSignal?.aborted) return;
    const editor = this._context?.editor || lumine.workspace.getActiveTextEditor();
    if (!editor || editor.isDestroyed?.()) {
      return;
    }

    // The dialog can be hidden and reused without destroying the action runner.
    const signal = actionSignal
      ? AbortSignal.any([actionSignal, this.selection.signal])
      : this.selection.signal;
    const matchesSource = SourceRequest.capture(editor);
    let header;
    try {
      header = await waitWithSignal(getKernelHeader(editor, { forInsertion: true }), signal);
    } catch (error) {
      if (signal.aborted || error.name === "AbortError") return;
      throw error;
    }
    if (signal.aborted || !matchesSource() || !header) return;
    const buffer = editor.getBuffer();
    const kernelLine = `${header.marker} ${item.name}`;
    if (header.existing) {
      // Replace existing kernel magic comment line
      buffer.setTextInRange(
        [
          [0, 0],
          [0, header.length],
        ],
        kernelLine,
      );
    } else {
      // Insert new kernel magic comment with empty line after
      buffer.insert([0, 0], kernelLine + "\n\n");
    }

    log("Inserted kernel comment:", kernelLine);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._refreshRequest++;
    this.finishSelection();
    this.onConfirmed = null;
    this.onCancelled = null;
    this.onUpdate = null;
    this._context = null;
    this.disposables.dispose();
    this.selectListHost.destroy();
  }

  toggle(context = null) {
    if (this.selectListHost.isVisible()) {
      return this.selectListHost.cancel();
    } else {
      this.selection ??= new AbortController();
      this._context = context;
      return this.selectListHost.show();
    }
  }
}

module.exports = KernelPicker;
