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
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.focused = 0;
    this.scrolled = [];
    const self = this;
    this.classList = {
      contains: (c) => self.classes.includes(c),
      add: (...cs) => cs.forEach((c) => !self.classes.includes(c) && self.setAttribute("class", [...self.classes, c].join(" "))),
      remove: (...cs) => self.setAttribute("class", self.classes.filter((c) => !cs.includes(c)).join(" ")),
      toggle: (c, on) => ((on ?? !self.classes.includes(c)) ? self.classList.add(c) : self.classList.remove(c)),
    };
  }
  contains(other) {
    for (let e = other; e; e = e.parent || e.parentElement) if (e === this) return true;
    return false;
  }
  focus(options) {
    this.focused++;
    this.focusOptions = options;
  }
  scrollIntoView(options) {
    this.scrolled.push(options);
  }
  // closest supports one class selector, which is all a test asks of an element the viewer made.
  closest(sel) {
    if (!/^\.[\w-]+$/.test(sel)) return null;
    for (let e = this; e; e = e.parent) if (e.nodeType === 1 && e.hasClass(sel.slice(1))) return e;
    return null;
  }
  // getBoundingClientRect asks the document's rectOf, so a test lays the page out by its own rules.
  getBoundingClientRect() {
    const r = this.ownerDocument && this.ownerDocument.rectOf && this.ownerDocument.rectOf(this);
    return r || { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
  }
  // fire runs the listeners of this element for an event, as the browser does at its target.
  fire(type, event = {}) {
    const e = { type, target: this, currentTarget: this, defaultPrevented: false, button: 0, preventDefault() { this.defaultPrevented = true; }, ...event };
    for (const fn of [...(this.listeners.get(type) || [])]) fn(e);
    return e;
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
  const doc = new FakeEl("#document", null);
  doc.ownerDocument = doc;
  const frames = new Map();
  let nextFrame = 0;
  const win = new FakeEl("#window", doc);
  Object.assign(win, {
    innerHeight: 800,
    matchMedia: () => ({ matches: false }),
    scrollY: 0,
    scrollBy(_x, y) {
      this.scrollY += y;
      this.fire("scroll");
    },
    requestAnimationFrame: (fn) => (frames.set(++nextFrame, fn), nextFrame),
    cancelAnimationFrame: (id) => frames.delete(id),
  });
  Object.assign(doc, {
    defaultView: win,
    createElement: (tag) => new FakeEl(tag, doc),
    createElementNS: (ns, tag) => Object.assign(new FakeEl(tag, doc), { ns }),
    createTextNode: (text) => new FakeText(text),
    selection: { isCollapsed: true },
    getSelection: () => doc.selection,
    fonts: {
      handlers: new Set(),
      addEventListener(type, fn) {
        if (type === "loadingdone") this.handlers.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === "loadingdone") this.handlers.delete(fn);
      },
    },
  });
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
    win,
    frames,
    // flush runs the queued animation frames, as the browser does before the next paint.
    flush() {
      const queued = [...frames.values()];
      frames.clear();
      queued.forEach((fn) => fn());
    },
    observers,
    // widthObservers are the live observers of one container, apart from the geometry observers of a split view.
    watching: (container) => observers.filter((o) => o.live && o.targets.includes(container)),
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
