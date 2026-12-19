function element(doc, tag, className, text) {
  const node = doc.createElement(tag);
  node.setAttribute("class", className);
  if (text !== undefined) node.append(text);
  return node;
}

function button(doc, className, text) {
  const node = element(doc, "button", className, text);
  node.setAttribute("type", "button");
  return node;
}

function listen(cleanup, node, type, fn) {
  node.addEventListener(type, fn);
  cleanup.push(() => node.removeEventListener(type, fn));
}

const scales = ["Months", "Days", "Commits"];
const dayMillis = 86400000;

function periodFor(day, scale) {
  return scale === "Months" ? day.slice(0, 7) : day;
}

function periodNumber(period, scale) {
  if (scale === "Months") return Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7)) - 1;
  return Date.parse(period) / dayMillis;
}

function periodLabel(number, scale) {
  if (scale === "Months") {
    const year = String(Math.floor(number / 12)).padStart(4, "0");
    const month = String(number % 12 + 1).padStart(2, "0");
    return year + "-" + month;
  }
  return new Date(number * dayMillis).toISOString().slice(0, 10);
}

function timelineGroups(entries, scale) {
  const groups = [];
  entries.forEach(({ day }, index) => {
    const period = periodFor(day, scale);
    const previous = groups.at(-1);
    if (previous?.period === period) {
      previous.last = index;
    } else {
      groups.push({ period, first: index, last: index });
    }
  });
  return groups;
}

function sameRange(a, b) {
  return a?.first === b?.first && a?.last === b?.last;
}

// The host supplies ordered entries and owns the selection.
export function mountTimeline(container, initial, { onSelect } = {}) {
  const doc = container.ownerDocument;
  const win = doc.defaultView || globalThis;
  const root = element(doc, "div", "gr-timeline");
  const controls = element(doc, "div", "gr-timeline-controls");
  const viewport = element(doc, "div", "gr-timeline-scroll");
  const track = element(doc, "div", "gr-timeline-track");
  viewport.setAttribute("role", "group");
  viewport.setAttribute("aria-label", "Commit timeline. Drag or Shift-click to extend the selection.");
  viewport.append(track);
  root.append(controls, viewport);
  container.replaceChildren(root);

  let model = { entries: [], range: null };
  let scale = "Commits";
  let indices = new Map();
  let slots = [];
  let marks = [];
  let cleanTrack = [];
  const cleanMount = [];
  let disposed = false;
  let anchor;
  let emitted;
  let savedPosition;
  let gesture;
  let frame;
  let ignorePointerClick = false;

  function control(label, description, fn) {
    const node = button(doc, "gr-timeline-control", label);
    if (description) node.setAttribute("aria-label", description);
    listen(cleanMount, node, "click", fn);
    controls.append(node);
    return node;
  }

  control("‹", "Scroll to earlier history", () => { viewport.scrollLeft -= viewport.clientWidth * 0.8; });
  control("›", "Scroll to later history", () => { viewport.scrollLeft += viewport.clientWidth * 0.8; });
  control("Show selection", null, () => reveal(slotFor(model.focus ?? model.range?.last)));
  const zoom = scales.map((level) => control(level, null, () => {
    if (level === scale) return;
    const position = currentPosition();
    const active = activeID();
    cancelGesture();
    scale = level;
    render(position, active);
  }));

  function toIDs({ first, last }) {
    return { first: model.entries[first].id, last: model.entries[last].id };
  }

  function choose(start, end) {
    anchor = toIDs(start);
    emitted = toIDs({ first: Math.min(start.first, end.first), last: Math.max(start.last, end.last) });
    onSelect?.(emitted);
  }

  function bounds(range) {
    return { first: indices.get(range?.first), last: indices.get(range?.last) };
  }

  function startFor(mark, shift) {
    const start = bounds(anchor ?? model.range);
    return shift && start.first !== undefined && start.last !== undefined ? start : mark;
  }

  function highlight(preview) {
    const { first, last } = preview ?? bounds(model.range);
    const focus = indices.get(model.focus);
    for (const mark of marks) {
      const total = mark.last - mark.first + 1;
      const count = first === undefined || last === undefined ? 0
        : Math.max(0, Math.min(last, mark.last) - Math.max(first, mark.first) + 1);
      mark.node.setAttribute("aria-pressed", count === total ? "true" : count > 0 ? "mixed" : "false");
      if (focus >= mark.first && focus <= mark.last && !mark.dayLabel) {
        mark.node.setAttribute("aria-current", "true");
      } else {
        mark.node.removeAttribute("aria-current");
      }
      if (!mark.bucket) continue;
      const incomplete = mark.first === 0 && model.hasEarlier;
      const quantity = count > 0 && count < total ? count + "/" + total : String(total);
      mark.node.replaceChildren(
        element(doc, "span", "gr-timeline-period", mark.period),
        element(doc, "span", "gr-timeline-count", quantity),
        ...(incomplete ? [element(doc, "span", "gr-timeline-incomplete", "*")] : []),
      );
      mark.node.setAttribute("aria-label", [
        mark.period, total + " commits", count + " selected", ...(incomplete ? ["History may be incomplete"] : []),
      ].join(", "));
      mark.node.setAttribute("data-density", Math.min(4, Math.floor(Math.log2(total))));
    }
  }

  function clearTrack() {
    for (const cleanup of cleanTrack) cleanup();
    cleanTrack = [];
    slots = [];
    marks = [];
    track.replaceChildren();
  }

  function bind(node, mark) {
    marks.push(mark);
    listen(cleanTrack, node, "click", (event) => {
      if (event.detail > 0 && ignorePointerClick) return;
      choose(startFor(mark, event.shiftKey), mark);
    });
    listen(cleanTrack, node, "keydown", (event) => {
      const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (!delta) return;
      event.preventDefault();
      const neighbor = slotFor(model.entries[delta < 0 ? mark.first - 1 : mark.last + 1]?.id);
      if (!neighbor) return;
      const id = model.entries[neighbor.first].id;
      choose(event.shiftKey ? startFor(mark, true) : neighbor, neighbor);
      const next = slotFor(id);
      next?.node.focus({ preventScroll: true });
      reveal(next);
    });
  }

  function addSlot(group, node, mark) {
    slots.push(mark);
    group.append(node);
    bind(node, mark);
  }

  function addGap(previous, current) {
    const from = periodNumber(previous, scale);
    const count = periodNumber(current, scale) - from - 1;
    if (count > 0 && count <= 2 && scale !== "Commits") {
      for (let step = 1; step <= count; step++) {
        track.append(element(doc, "span", "gr-timeline-empty", periodLabel(from + step, scale)));
      }
    } else if (count > 0) {
      const unit = scale === "Months" ? "month" : "day";
      track.append(element(doc, "span", "gr-timeline-break", count + " " + unit + (count === 1 ? "" : "s")));
    }
  }

  function render(position, active) {
    clearTrack();
    zoom.forEach((node, i) => node.setAttribute("aria-pressed", scales[i] === scale));
    let previous;
    for (const run of timelineGroups(model.entries, scale)) {
      if (previous) addGap(previous, run.period);
      previous = run.period;
      if (scale !== "Commits") {
        const node = button(doc, "gr-timeline-bucket");
        addSlot(track, node, { ...run, node, bucket: true });
        continue;
      }
      const group = element(doc, "div", "gr-timeline-group");
      const label = button(doc, "gr-timeline-day", run.period);
      group.append(label);
      bind(label, { ...run, node: label, dayLabel: true });
      for (let index = run.first; index <= run.last; index++) {
        const { label, day, subject } = model.entries[index];
        const node = button(doc, "gr-timeline-mark", label);
        node.setAttribute("title", subject);
        node.setAttribute("aria-label", [label, day, subject].join(", "));
        addSlot(group, node, { first: index, last: index, node });
      }
      track.append(group);
    }
    highlight();
    if (position) {
      const slot = slotFor(position.id);
      const shift = slot ? slot.node.getBoundingClientRect().left - viewport.getBoundingClientRect().left : 0;
      viewport.scrollLeft = slot ? viewport.scrollLeft + shift - position.left : position.scroll;
      savedPosition = slot ? { ...position, actualScroll: viewport.scrollLeft } : undefined;
    } else {
      viewport.scrollLeft = viewport.scrollWidth ?? 0;
    }
    const next = active && slotFor(active.id);
    const label = next && active.dayLabel && marks.find((mark) => mark.dayLabel && next.first >= mark.first && next.first <= mark.last);
    (label || next)?.node.focus({ preventScroll: true });
  }

  function slotFor(id) {
    const index = indices.get(id);
    return slots.find(({ first, last }) => index >= first && index <= last);
  }

  function activeID() {
    const mark = marks.find(({ node }) => node === doc.activeElement);
    return mark && { id: model.entries[mark.first].id, dayLabel: mark.dayLabel };
  }

  function currentPosition() {
    if (savedPosition && savedPosition.actualScroll === viewport.scrollLeft) return savedPosition;
    const { left } = viewport.getBoundingClientRect();
    const slot = slots.find(({ node }) => node.getBoundingClientRect().right > left);
    return {
      id: slot && model.entries[slot.first].id,
      left: slot && slot.node.getBoundingClientRect().left - left,
      scroll: viewport.scrollLeft,
    };
  }

  function reveal(slot) {
    if (!slot) return;
    const rect = slot.node.getBoundingClientRect();
    const visible = viewport.getBoundingClientRect();
    if (rect.left < visible.left) viewport.scrollLeft += rect.left - visible.left;
    if (rect.right > visible.right) viewport.scrollLeft += rect.right - visible.right;
  }

  function showGestureAt(x) {
    const { left, right } = viewport.getBoundingClientRect();
    const point = Math.max(left, Math.min(right - 1, x));
    const mark = slots.find(({ node }) => {
      const rect = node.getBoundingClientRect();
      return point >= rect.left && point < rect.right;
    });
    if (!mark || mark === gesture.end) return;
    gesture.end = mark;
    highlight({ first: Math.min(gesture.start.first, mark.first), last: Math.max(gesture.start.last, mark.last) });
  }

  function edgeStep() {
    frame = undefined;
    if (!gesture?.start) return;
    const { left, right } = viewport.getBoundingClientRect();
    const x = gesture.x;
    const speed = x < left + 24 ? -12 : x > right - 24 ? 12 : 0;
    if (speed) {
      viewport.scrollLeft += speed;
      showGestureAt(x);
      frame = win.requestAnimationFrame(edgeStep);
    }
  }

  function cancelGesture() {
    if (!gesture) return;
    const { pointer } = gesture;
    gesture = undefined;
    ignorePointerClick = true;
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    frame = undefined;
    if (viewport.hasPointerCapture?.(pointer)) viewport.releasePointerCapture(pointer);
    highlight();
  }

  listen(cleanMount, viewport, "pointerdown", (event) => {
    if (gesture || event.button !== 0 || event.isPrimary === false) return;
    ignorePointerClick = false;
    const trackBounds = track.getBoundingClientRect();
    // Touch hit testing can assign a nearby button to a pointer in the strip.
    const inStrip = event.clientY >= trackBounds.bottom && trackBounds.bottom > trackBounds.top;
    const mark = inStrip ? undefined : marks.find(({ node }) => node.contains(event.target));
    gesture = {
      pointer: event.pointerId, origin: event.clientX, x: event.clientX, scroll: viewport.scrollLeft,
      start: mark && startFor(mark, event.shiftKey), end: mark,
    };
    viewport.setPointerCapture?.(event.pointerId);
  });
  listen(cleanMount, viewport, "pointermove", (event) => {
    if (gesture?.pointer !== event.pointerId) return;
    gesture.x = event.clientX;
    if (gesture.start) {
      if (!gesture.dragging && Math.abs(gesture.x - gesture.origin) < 4) return;
      gesture.dragging = true;
      showGestureAt(event.clientX);
      if (frame === undefined) edgeStep();
    } else {
      viewport.scrollLeft = gesture.scroll + gesture.origin - gesture.x;
    }
  });
  listen(cleanMount, viewport, "pointerup", (event) => {
    if (gesture?.pointer !== event.pointerId) return;
    if (gesture.dragging) showGestureAt(event.clientX);
    const { start, end } = gesture;
    cancelGesture();
    if (!start) return;
    const id = model.entries[end.first].id;
    choose(start, end);
    slotFor(id)?.node.focus({ preventScroll: true });
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    listen(cleanMount, viewport, type, (event) => {
      if (gesture?.pointer === event.pointerId) cancelGesture();
    });
  }
  listen(cleanMount, viewport, "keydown", (event) => {
    if (event.key === "Escape") cancelGesture();
  });

  function update(next) {
    if (disposed) return;
    const rebuild = next.entries.length !== model.entries.length || next.entries.some((entry, i) => {
      const old = model.entries[i];
      return entry.id !== old.id || entry.day !== old.day || entry.label !== old.label || entry.subject !== old.subject;
    });
    const position = rebuild && slots.length ? currentPosition() : null;
    const active = rebuild && activeID();
    const inspection = next.focus !== model.focus;
    const changed = !sameRange(next.range, model.range);
    if (rebuild || changed) cancelGesture();
    if (changed && !sameRange(next.range, emitted)) anchor = undefined;
    const entries = rebuild ? next.entries.map(({ id, day, label, subject }) => ({ id, day, label, subject })) : model.entries;
    model = { entries, range: next.range && { ...next.range }, focus: next.focus, hasEarlier: next.hasEarlier };
    if (rebuild) {
      indices = new Map(entries.map(({ id }, index) => [id, index]));
      render(position, active);
    } else if (!gesture) {
      highlight();
    }
    if (inspection && next.focus != null) reveal(slotFor(next.focus));
  }

  render(null);
  update(initial);
  return {
    update,
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelGesture();
      clearTrack();
      for (const cleanup of cleanMount) cleanup();
      root.remove();
    },
  };
}

// The list inspects one entry without changing the host's range.
export function mountCommitList(container, initial, { onInspect, onVisible } = {}) {
  const doc = container.ownerDocument;
  const win = doc.defaultView || globalThis;
  const root = element(doc, "div", "gr-commit-list");
  const list = element(doc, "ul", "gr-commit-rows");
  list.setAttribute("aria-label", "Selected commits");
  root.append(list);
  container.replaceChildren(root);

  let rows = [];
  let focus;
  let pendingReveal;
  let visible = [];
  let frame;
  let disposed = false;
  const cleanup = [];
  let rowCleanup = [];

  function measure() {
    frame = undefined;
    if (disposed) return;
    revealPending();
    if (!onVisible) return;
    const rect = root.getBoundingClientRect();
    const ids = rect.bottom > rect.top ? rows.filter(({ node }) => {
      const row = node.getBoundingClientRect();
      return row.bottom > rect.top && row.top < rect.bottom;
    }).map(({ id }) => id) : [];
    if (ids.length === visible.length && ids.every((id, i) => id === visible[i])) return;
    visible = ids;
    onVisible(ids);
  }

  function schedule() {
    if ((onVisible || pendingReveal) && !disposed && frame === undefined) frame = win.requestAnimationFrame(measure);
  }

  const Observer = win.ResizeObserver ?? globalThis.ResizeObserver;
  if (Observer) {
    const observer = new Observer(schedule);
    observer.observe(root);
    observer.observe(list);
    cleanup.push(() => observer.disconnect());
  }
  listen(cleanup, root, "scroll", schedule);

  function reveal(row) {
    if (!row) return;
    const rect = root.getBoundingClientRect();
    if (rect.bottom <= rect.top) return;
    const item = row.node.getBoundingClientRect();
    if (item.top < rect.top) root.scrollTop += item.top - rect.top;
    else if (item.bottom > rect.bottom) root.scrollTop += item.bottom - rect.bottom;
  }

  function revealPending() {
    if (!pendingReveal) return;
    const { top, bottom } = root.getBoundingClientRect();
    if (bottom <= top) return;
    reveal(rows.find(({ id }) => id === focus));
    pendingReveal = false;
  }

  function makeRow({ id }, index) {
    const item = element(doc, "li", "gr-commit-item");
    const node = button(doc, "gr-commit-row");
    item.append(node);
    listen(rowCleanup, node, "click", () => onInspect?.(id));
    listen(rowCleanup, node, "keydown", (event) => {
      const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (!delta) return;
      event.preventDefault();
      const neighbor = rows[index + delta];
      if (!neighbor) return;
      neighbor.node.focus({ preventScroll: true });
      reveal(neighbor);
      onInspect?.(neighbor.id);
    });
    return { id, item, node };
  }

  function clearRows() {
    for (const remove of rowCleanup) remove();
    rowCleanup = [];
    rows = [];
    list.replaceChildren();
  }

  function fill(row, { label, day, subject, additions, removals }, inspected) {
    if (inspected) row.node.setAttribute("aria-current", "true");
    else row.node.removeAttribute("aria-current");
    const data = [label, day, subject, additions, removals];
    if (row.data && data.every((value, i) => value === row.data[i])) return;
    row.data = data;
    const details = element(doc, "span", "gr-commit-details");
    const date = element(doc, "time", "gr-commit-date", day);
    date.setAttribute("datetime", day);
    details.append(element(doc, "span", "gr-commit-label", label), date);
    if (additions !== undefined || removals !== undefined) {
      const totals = element(doc, "span", "gr-commit-totals");
      if (additions !== undefined) {
        const plus = element(doc, "span", "gr-commit-additions", "+" + additions);
        plus.setAttribute("aria-label", additions + " additions");
        totals.append(plus);
      }
      if (removals !== undefined) {
        const minus = element(doc, "span", "gr-commit-removals", "−" + removals);
        minus.setAttribute("aria-label", removals + " removals");
        totals.append(minus);
      }
      details.append(totals);
    }
    row.node.replaceChildren(details, element(doc, "span", "gr-commit-subject", subject));
  }

  function update(model) {
    if (disposed) return;
    const first = model.entries.findIndex(({ id }) => id === model.range?.first);
    const last = model.entries.findIndex(({ id }) => id === model.range?.last);
    const entries = first < 0 || last < first ? [] : model.entries.slice(first, last + 1);
    const { top, bottom } = root.getBoundingClientRect();
    const firstVisible = bottom > top && rows.find(({ node }) => node.getBoundingClientRect().bottom > top);
    const oldTop = firstVisible && firstVisible.node.getBoundingClientRect().top;
    const offset = root.scrollTop;
    let active;
    if (entries.length !== rows.length || entries.some(({ id }, index) => id !== rows[index].id)) {
      active = rows.find(({ node }) => node === doc.activeElement)?.id;
      clearRows();
      rows = entries.map(makeRow);
      for (const { item } of rows) list.append(item);
    }
    rows.forEach((row, i) => fill(row, entries[i], row.id === model.focus));
    const retained = firstVisible && rows.find(({ id }) => id === firstVisible.id);
    root.scrollTop = retained ? root.scrollTop + retained.node.getBoundingClientRect().top - oldTop : offset;
    if (active !== undefined) rows.find(({ id }) => id === active)?.node.focus({ preventScroll: true });
    if (focus !== model.focus) {
      focus = model.focus;
      pendingReveal = focus != null;
    }
    revealPending();
    schedule();
  }

  update(initial);
  return {
    update,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (frame !== undefined) win.cancelAnimationFrame(frame);
      for (const remove of cleanup) remove();
      clearRows();
      root.remove();
    },
  };
}
