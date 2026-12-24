// What browsers from 2018 lack and Netfish (or a library in it) uses. Put into the page itself,
// so it runs before anything else.
(function () {
  if (typeof globalThis === 'undefined') window.globalThis = window;
  function add(on, name, value) {
    if (!on[name]) Object.defineProperty(on, name, { value: value, writable: true, configurable: true });
  }
  add(Object, 'fromEntries', function (entries) {
    var out = {};
    Array.from(entries).forEach(function (e) { out[e[0]] = e[1]; });
    return out;
  });
  add(Object, 'hasOwn', function (o, key) { return Object.prototype.hasOwnProperty.call(o, key); });
  add(Promise, 'allSettled', function (all) {
    return Promise.all(Array.from(all).map(function (p) {
      return Promise.resolve(p).then(
        function (value) { return { status: 'fulfilled', value: value }; },
        function (reason) { return { status: 'rejected', reason: reason }; }
      );
    }));
  });
  add(window, 'queueMicrotask', function (fn) {
    Promise.resolve().then(fn).catch(function (e) { setTimeout(function () { throw e; }); });
  });
  function at(n) {
    n = Math.trunc(n) || 0;
    return this[n < 0 ? this.length + n : n];
  }
  add(Array.prototype, 'at', at);
  add(String.prototype, 'at', at);
  add(Array.prototype, 'findLastIndex', function (test, self) {
    for (var i = this.length - 1; i >= 0; i--) if (test.call(self, this[i], i, this)) return i;
    return -1;
  });
  add(Array.prototype, 'findLast', function (test, self) { return this[this.findLastIndex(test, self)]; });
  add(Array.prototype, 'toSorted', function (by) { return this.slice().sort(by); });
  add(Array.prototype, 'toReversed', function () { return this.slice().reverse(); });
  add(String.prototype, 'matchAll', function (regex) {
    var copy = new RegExp(regex.source, regex.flags);
    var found = [];
    for (var m = copy.exec(this); m; m = copy.exec(this)) {
      found.push(m);
      if (m[0] === '') copy.lastIndex++;
    }
    return found[Symbol.iterator]();
  });
  add(String.prototype, 'replaceAll', function (what, by) {
    if (what instanceof RegExp) return this.replace(what, by);
    return this.split(what).join(typeof by === 'function' ? by(what) : by);
  });
  add(Element.prototype, 'replaceChildren', function () {
    while (this.firstChild) this.removeChild(this.firstChild);
    this.append.apply(this, arguments);
  });
})();

// Text straight inside a flex box ("▶ Play") had its space from the box's gap. Its neighbours are
// marked, so css.ts can space them out with margins.
(function () {
  function mark(text) {
    if (!text.data.trim()) return;
    var before = text.previousSibling;
    var after = text.nextSibling;
    while (before && before.nodeType === 3) before = before.previousSibling;
    while (after && after.nodeType === 3) after = after.nextSibling;
    if (before && before.nodeType === 1) before.setAttribute('data-text-after', '');
    if (after && after.nodeType === 1 && !after.previousElementSibling) after.setAttribute('data-text-before', '');
  }
  function look(node) {
    if (node.nodeType === 3) return mark(node);
    if (node.nodeType !== 1) return;
    var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) mark(walker.currentNode);
    // An icon that arrives next to text already there.
    if (node.nextSibling && node.nextSibling.nodeType === 3) mark(node.nextSibling);
    if (node.previousSibling && node.previousSibling.nodeType === 3) mark(node.previousSibling);
  }
  new MutationObserver(function (changes) {
    for (var i = 0; i < changes.length; i++) changes[i].addedNodes.forEach(look);
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
