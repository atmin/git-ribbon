// A small fake DOM for node tests of the viewer. It is a test helper, never embedded. Install it with fakeDom(), which
// sets a fake ResizeObserver on globalThis, and call restore() when the test ends.

class FakeText {
  constructor(data) {
    this.nodeType = 3;
    this.data = data;
    this.parent = null;
  }
  get textContent() {
    return this.data;
  }
}

export class FakeEl {
  constructor(tag, doc) {
    this.nodeType = 1;
    this.tag = tag;
    this.ownerDocument = doc;
    this.attrs = {};
    this.children = [];
    this.parent = null;
    this.listeners = new Map();
    this.clientWidth = 0;
    this.disabled = false;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name) {
    return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
  }
  removeAttribute(name) {
    delete this.attrs[name];
    if (name === "disabled") this.disabled = false;
  }
  get classes() {
    return (this.attrs.class || "").split(/\s+/).filter(Boolean);
  }
  hasClass(name) {
    return this.classes.includes(name);
  }
  append(...kids) {
    for (const kid of kids) {
      const node = typeof kid === "string" ? new FakeText(kid) : kid;
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...kids) {
    for (const kid of this.children) kid.parent = null;
    this.children = [];
    this.append(...kids);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((k) => k !== this);
    this.parent = null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  listenerCount() {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    for (const kid of this.children) if (kid.nodeType === 1) n += kid.listenerCount();
    return n;
  }
  click() {
    if (this.disabled) return;
    for (const fn of this.listeners.get("click") || []) fn({ type: "click", target: this, currentTarget: this });
  }
  get textContent() {
    return this.children.map((k) => k.textContent).join("");
  }
  // all returns each element below this one, in document order, that the predicate accepts.
  all(pred = () => true) {
    const out = [];
    for (const kid of this.children) {
      if (kid.nodeType !== 1) continue;
      if (pred(kid)) out.push(kid);
      out.push(...kid.all(pred));
    }
    return out;
  }
  byClass(name) {
    return this.all((e) => e.hasClass(name));
  }
  byTag(tag) {
    return this.all((e) => e.tag === tag);
  }
}

// fakeDom returns { doc, container, observers, resize, restore }. resize(width) sets the container width and fires its
// live observers with that width.
export function fakeDom() {
  const doc = {
    createElement: (tag) => new FakeEl(tag, doc),
    createTextNode: (text) => new FakeText(text),
  };
  const saved = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  const observers = [];
  class FakeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
      this.live = true;
      observers.push(this);
    }
    observe(target) {
      this.targets.push(target);
    }
    unobserve(target) {
      this.targets = this.targets.filter((t) => t !== target);
    }
    disconnect() {
      this.live = false;
      this.targets = [];
    }
  }
  Object.defineProperty(globalThis, "ResizeObserver", { value: FakeObserver, configurable: true, writable: true });
  const env = {
    doc,
    observers,
    container(width = 1000) {
      const c = new FakeEl("div", doc);
      c.clientWidth = width;
      return c;
    },
    resize(container, width) {
      container.clientWidth = width;
      for (const o of observers) {
        if (o.live && o.targets.includes(container)) o.cb([{ target: container, contentRect: { width, height: 100 } }], o);
      }
    },
    live: () => observers.filter((o) => o.live),
    restore() {
      if (saved) Object.defineProperty(globalThis, "ResizeObserver", saved);
      else delete globalThis.ResizeObserver;
    },
  };
  return env;
}
