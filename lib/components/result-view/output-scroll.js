// Keep following a growing result until the user scrolls back to read it.
class OutputScroll {
  constructor() {
    this.element = null;
    this.reset();
  }

  reset(following = true) {
    this.following = following;
    this.followedTop = null;
    this.pendingScrollTop = null;
  }

  onScroll = () => {
    const { scrollTop, clientHeight } = this.element;
    if (!clientHeight) return this.reset(this.following);
    const commandedScroll = scrollTop === this.pendingScrollTop;
    this.pendingScrollTop = null;
    // Scroll events are queued. An image or widget can grow after our write
    // but before its event, leaving the commanded offset short of the new
    // bottom. That is still following, rather than the user scrolling back.
    if (commandedScroll) return;
    // scrollTop can be fractional while the height metrics are rounded.
    this.following = this.element.scrollHeight - clientHeight - scrollTop <= 1;
    this.followedTop = this.following ? scrollTop : null;
  };

  attach(element) {
    if (element === this.element) return;
    this.destroy();
    this.element = element;
    element?.addEventListener("scroll", this.onScroll, { passive: true });
  }

  // A page switch can evict the row the reader just scrolled to. Check the
  // old port before replacing its rows, even if its scroll event is queued.
  isFollowingPage() {
    if (this.following && this.followedTop > 1 && this.element.scrollTop < this.followedTop - 1)
      this.onScroll();
    return this.following;
  }

  scrollToBottom(scrollHeight, clientHeight) {
    // A hidden port can temporarily report zero geometry and lose its offset.
    if (!clientHeight) return this.reset(this.following);
    if (
      !this.element ||
      !this.following ||
      lumine.config.get("jupyter-repl.autoScroll") === false
    ) {
      return;
    }
    const previous = this.element.scrollTop;
    const target = Math.max(0, scrollHeight - clientHeight);
    // Native scrolling can move the port before its event arrives. Appending
    // content only moves the bottom, while a shrink can clamp both positions.
    if (this.followedTop != null && previous < this.followedTop - 1 && target - previous > 1) {
      this.reset(false);
      return;
    }
    this.followedTop = previous;
    if (previous !== this.pendingScrollTop) this.pendingScrollTop = null;
    // An equal-position write queues no event, so it must not leave a marker
    // that could consume an unrelated scroll later. Keep any previous marker
    // until its already-queued event arrives.
    if (target === previous) return;
    this.element.scrollTop = target;
    const actual = this.element.scrollTop;
    this.followedTop = actual;
    // The browser may clamp the write; only an effective change has an event.
    // Several writes can share one event, which reads their latest offset.
    if (actual !== previous) this.pendingScrollTop = actual;
  }

  destroy() {
    this.element?.removeEventListener("scroll", this.onScroll);
    this.element = null;
    this.reset();
  }
}

module.exports = OutputScroll;
