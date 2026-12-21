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

function capitalize(term) {
  return term.charAt(0).toUpperCase() + term.slice(1);
}

const scales = ["Months", "Days", "Commits"];
const dayMillis = 86400000;
const monthFormat = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const dateFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const weekdayFormat = new Intl.DateTimeFormat("en", { weekday: "short", timeZone: "UTC" });

function tickLabel(period, scale, size = 1) {
  const date = new Date((scale === "Months" ? period + "-01" : period) + "T00:00:00Z");
  if (!Number.isFinite(date.getTime())) return period;
  const month = monthFormat.format(date);
  if (scale === "Months") return date.getUTCMonth() === 0 ? month + " ’" + period.slice(2, 4) : month;
  if (scale === "Days" || size === 2) return dateFormat.format(date);
  if (size === 1) return date.getUTCDate() + "\n" + month;
  return weekdayFormat.format(date) + " " + dateFormat.format(date);
}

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

function copyHighlights(value) {
  return Array.isArray(value?.ids) && typeof value.label === "string" && value.label
    ? { ids: new Set(value.ids), label: value.label } : null;
}

// The host supplies ordered entries and owns the selection.
export function mountTimeline(container, initial, { onSelect, onEarlier, caption, terms, allowSelection } = {}) {
  const entry = terms?.entry ?? "commit";
  const entries = terms?.entries ?? "commits";
  const defaultEntryTerms = entry === "commit" && entries === "commits";
  const entryName = (count) => count === 1 ? entry : entries;
  const doc = container.ownerDocument;
  const win = doc.defaultView || globalThis;
  const captionHome = caption?.parentElement;
  const captionNext = caption?.nextSibling;
  const root = element(doc, "div", "gr-timeline");
  const controls = element(doc, "div", "gr-timeline-controls");
  const pager = element(doc, "div", "gr-timeline-pager");
  const calendar = element(doc, "div", "gr-timeline-calendar");
  const period = element(doc, "span", "gr-timeline-period");
  const levels = element(doc, "div", "gr-timeline-levels");
  levels.setAttribute("role", "group");
  levels.setAttribute("aria-label", "Timeline scale controls");
  const viewport = element(doc, "div", "gr-timeline-scroll");
  const track = element(doc, "div", "gr-timeline-track");
  const focusCount = element(doc, "span", "gr-timeline-focus-count");
  focusCount.hidden = true;
  focusCount.setAttribute("aria-hidden", "true");
  viewport.setAttribute("role", "group");
  viewport.setAttribute("aria-label", capitalize(entry) + " timeline. Drag or Shift-click to extend the selection.");
  viewport.append(track);
  root.append(controls, focusCount);
  container.replaceChildren(root);

  let model = { entries: [], range: null };
  let scale = "Commits";
  let indices = new Map();
  let slots = [];
  let marks = [];
  let gaps = [];
  let cleanTrack = [];
  const cleanMount = [];
  let disposed = false;
  let anchor;
  let emitted;
  let savedPosition;
  let gesture;
  let deferred;
  let suspended = false;
  let foldedModel;
  let foldedScroll;
  let frame;
  let observedScroll = 0;
  let observedWidth = viewport.clientWidth;
  let wheelTime = -Infinity;
  let wheelRequested = false;
  let ignorePointerClick = false;
  const scaleAnimations = new Set();
  let focusedBucket;

  function control(group, label, description, fn) {
    const node = button(doc, "gr-timeline-control", label);
    if (description) node.setAttribute("aria-label", description);
    listen(cleanMount, node, "click", fn);
    group.append(node);
    return node;
  }

  function approachEarlier(wheel = false) {
    if (suspended || allowSelection && gesture?.start) return;
    const activeWheel = wheel && Date.now() - wheelTime < 160;
    if (activeWheel && wheelRequested) return;
    if (!deferred && model.canLoadEarlier && viewport.scrollLeft <= Math.min(96, viewport.clientWidth / 4)) {
      if (activeWheel) wheelRequested = true;
      onEarlier?.();
    }
  }

  function page(direction) {
    if (suspended) return;
    viewport.scrollLeft = Math.max(0, viewport.scrollLeft + direction * viewport.clientWidth * 0.8);
    updatePager();
    if (direction < 0) approachEarlier();
  }
  const previous = control(pager, "‹", "Scroll to earlier history", () => page(-1));
  pager.append(viewport);
  const next = control(pager, "›", "Scroll to later history", () => page(1));
  calendar.append(period);
  const locate = control(calendar, "", "Show selection", revealSelection);
  const selectedDates = element(doc, "span", "gr-timeline-selected-dates");
  const target = element(doc, "span", "gr-timeline-target", "◎");
  target.setAttribute("aria-hidden", "true");
  locate.append(selectedDates, target);
  locate.classList.add("gr-timeline-locate");
  locate.setAttribute("title", "Show selection");
  if (caption) {
    const slot = element(doc, "div", "gr-timeline-host-caption");
    caption.remove();
    slot.append(caption);
    calendar.append(slot);
  }
  controls.append(levels, pager, calendar);
  const zoomOut = control(levels, "−", "Zoom out", () => changeScale(scales[scales.indexOf(scale) - 1]));
  const zoomMenu = element(doc, "select", "gr-timeline-scale");
  zoomMenu.setAttribute("aria-label", "Timeline zoom");
  if (!defaultEntryTerms) zoomMenu.setAttribute("data-host-terms", "");
  for (const level of scales) {
    const option = element(doc, "option", "", level === "Commits" ? capitalize(entries) : level);
    option.value = level;
    zoomMenu.append(option);
  }
  levels.append(zoomMenu);
  listen(cleanMount, zoomMenu, "change", () => changeScale(zoomMenu.value));
  const zoomIn = control(levels, "+", "Zoom in", () => changeScale(scales[scales.indexOf(scale) + 1]));

  function changeScale(level) {
    if (!scales.includes(level) || level === scale) return;
    cancelGesture();
    applyDeferred();
    const position = zoomPosition();
    const active = activeID();
    const zoomHadFocus = doc.activeElement === (level === scales[0] ? zoomOut
      : level === scales.at(-1) ? zoomIn : null);
    const split = scales.indexOf(level) > scales.indexOf(scale);
    scale = level;
    render(position, active);
    if (!win.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      const { left, right } = viewport.getBoundingClientRect();
      for (let i = slotAtLeft(left); i < slots.length; i++) {
        const { node, visual } = slots[i];
        if (node.getBoundingClientRect().left >= right) break;
        const animation = visual.animate?.(
          [{ transform: split ? "scaleX(0.75)" : "scaleX(1.2)" }, { transform: "none" }],
          { duration: 130, easing: "ease-out" },
        );
        if (!animation) continue;
        scaleAnimations.add(animation);
        const release = () => scaleAnimations.delete(animation);
        animation.finished.then(release, release);
      }
    }
    if (zoomHadFocus) zoomMenu.focus({ preventScroll: true });
  }

  function slotAtLeft(left) {
    let low = 0;
    let high = slots.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (slots[mid].node.getBoundingClientRect().right <= left) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  function updatePager() {
    if (suspended) return;
    observedScroll = viewport.scrollLeft;
    observedWidth = viewport.clientWidth;
    previous.disabled = !viewport.scrollLeft && !(onEarlier && model.canLoadEarlier);
    next.disabled = viewport.scrollWidth - viewport.clientWidth - viewport.scrollLeft < 1;
    const { left, right } = viewport.getBoundingClientRect();
    let firstDay;
    let lastDay;
    for (let i = slotAtLeft(left); i < slots.length; i++) {
      const { first, last, node } = slots[i];
      const rect = node.getBoundingClientRect();
      const center = (rect.left + rect.right) / 2;
      if (center >= right) break;
      if (center < left) continue;
      firstDay ??= model.entries[first].day;
      lastDay = model.entries[last].day;
    }
    if (!firstDay) {
      period.replaceChildren(model.entries.length ? "…" : "—");
      return;
    }
    const firstYear = firstDay.slice(0, 4);
    const lastYear = lastDay.slice(0, 4);
    const firstMonth = tickLabel(firstDay.slice(0, 7), "Months").split(" ")[0];
    const lastMonth = tickLabel(lastDay.slice(0, 7), "Months").split(" ")[0];
    period.replaceChildren(firstYear !== lastYear ? firstYear + " – " + lastYear
      : scale === "Months" ? firstYear : (firstMonth === lastMonth ? firstMonth : firstMonth + " – " + lastMonth) + " " + firstYear);
  }

  listen(cleanMount, viewport, "scroll", () => {
    const earlier = viewport.clientWidth === observedWidth && viewport.scrollLeft < observedScroll;
    updatePager();
    if (earlier) approachEarlier(true);
  });
  if (onEarlier) {
    listen(cleanMount, viewport, "wheel", (event) => {
      const horizontal = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
      if (!(horizontal < 0)) return;
      const now = Date.now();
      if (now - wheelTime >= 160) wheelRequested = false;
      wheelTime = now;
      if (viewport.scrollLeft <= 1) approachEarlier(true);
    });
  }
  const resize = win.ResizeObserver && new win.ResizeObserver(updatePager);
  resize?.observe(viewport);

  function toIDs({ first, last }) {
    return { first: model.entries[first].id, last: model.entries[last].id };
  }

  function choose(start, end) {
    const range = toIDs({ first: Math.min(start.first, end.first), last: Math.max(start.last, end.last) });
    if (allowSelection?.(range) === false) {
      highlight();
      return false;
    }
    anchor = toIDs(start);
    emitted = range;
    if (onSelect && !sameRange(emitted, model.range)) {
      if (deferred) deferred[1] = null;
      if (model.highlights) {
        model.highlights = null;
        highlight();
      }
    }
    onSelect?.(emitted);
    return true;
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
    const from = model.entries[first]?.day;
    const to = model.entries[last]?.day;
    locate.disabled = !from || !to;
    if (from && to) {
      const a = tickLabel(from, "Days");
      const b = tickLabel(to, "Days");
      const fromYear = from.slice(0, 4);
      const toYear = to.slice(0, 4);
      selectedDates.replaceChildren(from === to ? b + " " + toYear
        : (from.slice(0, 7) === to.slice(0, 7) ? String(Number(from.slice(8))) : a)
          + (fromYear === toYear ? "" : " " + fromYear) + "–" + b + " " + toYear);
    } else {
      selectedDates.replaceChildren();
    }
    const focus = indices.get(model.focus);
    const highlights = preview ? undefined : model.highlights;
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
      if (!mark.dayLabel && count) {
        const starts = first >= mark.first && first <= mark.last;
        const ends = last >= mark.first && last <= mark.last;
        mark.node.setAttribute("data-range", starts && ends ? "single" : starts ? "start" : ends ? "end" : "inside");
      } else {
        mark.node.removeAttribute("data-range");
      }
      if (mark.dayLabel) continue;
      let matches = 0;
      if (highlights && count) {
        for (let index = Math.max(first, mark.first); index <= Math.min(last, mark.last); index++) {
          if (highlights.ids.has(model.entries[index].id)) matches++;
        }
      }
      if (matches) mark.node.setAttribute("data-touched", "");
      else mark.node.removeAttribute("data-touched");
      if (!mark.bucket) {
        const description = mark.description + (matches ? ", Touched " + highlights.label : "");
        mark.node.setAttribute("aria-label", description);
        mark.node.setAttribute("title", description);
        continue;
      }
      const incomplete = mark.first === 0 && model.hasEarlier;
      mark.incomplete.hidden = !incomplete;
      const touches = highlights && count ? matches + " selected " + entryName(matches) + " touched " + highlights.label : "";
      const noun = defaultEntryTerms ? "" : " " + entryName(total);
      mark.selectionCount = count + " of " + total + noun + " selected" + (touches ? " · " + matches + " touched" : "");
      if (focusedBucket === mark) focusCount.replaceChildren(mark.selectionCount);
      mark.node.style.setProperty("--timeline-fraction", count / total + "turn");
      const description = mark.period + ", " + total + " " + entryName(total)
        + ", " + count + " selected" + (incomplete ? ", History may be incomplete" : "") + (touches ? ", " + touches : "");
      mark.node.setAttribute("aria-label", description);
      mark.node.setAttribute("title", description);
    }
    for (const gap of gaps) gap.node.classList.toggle("gr-timeline-crossed", first < gap.index && last >= gap.index);
  }

  function clearTrack() {
    for (const animation of scaleAnimations) animation.cancel();
    scaleAnimations.clear();
    focusedBucket = undefined;
    focusCount.hidden = true;
    for (const cleanup of cleanTrack) cleanup();
    cleanTrack = [];
    slots = [];
    marks = [];
    gaps = [];
    track.replaceChildren();
  }

  function bind(node, mark) {
    marks.push(mark);
    if (mark.bucket) {
      listen(cleanTrack, node, "focus", () => {
        focusedBucket = mark;
        focusCount.replaceChildren(mark.selectionCount);
        focusCount.hidden = false;
      });
      listen(cleanTrack, node, "blur", () => {
        focusedBucket = undefined;
        focusCount.hidden = true;
      });
    }
    listen(cleanTrack, node, "click", (event) => {
      if (event.detail > 0 && ignorePointerClick) return;
      choose(startFor(mark, event.shiftKey), mark);
    });
    listen(cleanTrack, node, "keydown", (event) => {
      const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (!delta) return;
      event.preventDefault();
      const neighbor = slotFor(model.entries[delta < 0 ? mark.first - 1 : mark.last + 1]?.id);
      if (!neighbor) {
        if (delta < 0) {
          viewport.scrollLeft = 0;
          updatePager();
          approachEarlier();
        }
        return;
      }
      const id = model.entries[neighbor.first].id;
      if (!choose(event.shiftKey ? startFor(mark, true) : neighbor, neighbor)) return;
      const next = slotFor(id);
      next?.node.focus({ preventScroll: true });
      reveal(next);
      if (delta < 0) approachEarlier();
    });
  }

  function addSlot(group, node, mark) {
    slots.push(mark);
    group.append(node);
    bind(node, mark);
  }

  function addGap(previous, { period: current, first: index }) {
    const from = periodNumber(previous, scale);
    const count = periodNumber(current, scale) - from - 1;
    if (count > 0 && count <= 2 && scale !== "Commits") {
      for (let step = 1; step <= count; step++) {
        const date = periodLabel(from + step, scale);
        const node = element(doc, "span", "gr-timeline-empty", tickLabel(date, scale));
        node.setAttribute("title", date);
        gaps.push({ node, index });
        track.append(node);
      }
    } else if (count > 2) {
      const unit = scale === "Months" ? "month" : "day";
      const description = count + " " + unit + "s";
      const node = element(doc, "span", "gr-timeline-break", count + (scale === "Months" ? "mo gap" : "d gap"));
      node.setAttribute("title", description);
      gaps.push({ node, index });
      track.append(node);
    }
  }

  function render(position, active) {
    clearTrack();
    track.setAttribute("data-scale", scale);
    zoomMenu.value = scale;
    zoomOut.disabled = scale === scales[0];
    zoomIn.disabled = scale === scales.at(-1);
    let lastPeriod;
    let shaded = true;
    for (const run of timelineGroups(model.entries, scale)) {
      if (lastPeriod) addGap(lastPeriod, run);
      lastPeriod = run.period;
      if (scale !== "Commits") {
        const node = button(doc, "gr-timeline-bucket");
        const total = run.last - run.first + 1;
        const countLabel = total < 1000 ? String(total) : Math.floor(total / 1000) + "k";
        const visual = element(doc, "span", "gr-timeline-count", countLabel);
        const incomplete = element(doc, "span", "gr-timeline-incomplete", "*");
        incomplete.setAttribute("aria-hidden", "true");
        node.setAttribute("data-density", Math.min(4, Math.floor(Math.log2(total))));
        node.append(element(doc, "span", "gr-timeline-tick", tickLabel(run.period, scale)), visual, incomplete);
        addSlot(track, node, { ...run, node, visual, incomplete, bucket: true });
        continue;
      }
      const group = element(doc, "div", "gr-timeline-group");
      group.classList.toggle("gr-timeline-shaded", shaded);
      shaded = !shaded;
      const size = run.last - run.first + 1;
      const label = button(doc, "gr-timeline-day", tickLabel(run.period, scale, size));
      const noun = defaultEntryTerms ? "" : " " + entryName(size);
      label.setAttribute("aria-label", "Select " + size + noun + " on " + run.period);
      const caption = element(doc, "div", "gr-timeline-caption");
      caption.append(label);
      group.append(caption);
      bind(label, { ...run, node: label, dayLabel: true });
      for (let index = run.first; index <= run.last; index++) {
        const { id, label, day, subject } = model.entries[index];
        const node = button(doc, "gr-timeline-mark");
        const description = [label, day, subject, ...(id === label ? [] : [id])].filter(Boolean).join(", ");
        const visual = element(doc, "span", "gr-timeline-dot");
        node.append(visual);
        addSlot(group, node, { first: index, last: index, node, visual, description });
      }
      track.append(group);
    }
    highlight();
    if (position) {
      const slot = slotFor(position.id);
      const rect = slot?.node.getBoundingClientRect();
      const shift = rect ? (position.center ? (rect.left + rect.right) / 2 : rect.left) - viewport.getBoundingClientRect().left : 0;
      viewport.scrollLeft = slot ? viewport.scrollLeft + shift - position.left : position.scroll;
      savedPosition = slot ? { ...position, actualScroll: viewport.scrollLeft } : undefined;
    } else {
      viewport.scrollLeft = viewport.scrollWidth ?? 0;
    }
    const next = active && slotFor(active.id);
    const label = next && active.dayLabel && marks.find((mark) => mark.dayLabel && next.first >= mark.first && next.first <= mark.last);
    (label || next)?.node.focus({ preventScroll: true });
    updatePager();
  }

  function slotFor(id) {
    const index = indices.get(id);
    return slots.find(({ first, last }) => index >= first && index <= last);
  }

  function activeID() {
    const mark = marks.find(({ node }) => node === doc.activeElement);
    return mark && { id: model.entries[mark.first].id, dayLabel: mark.dayLabel };
  }

  function currentPosition(reuseZoom = false) {
    if (reuseZoom && savedPosition && savedPosition.actualScroll === viewport.scrollLeft) return savedPosition;
    const { left } = viewport.getBoundingClientRect();
    const slot = slots[slotAtLeft(left)];
    return {
      id: slot && model.entries[slot.first].id,
      left: slot && slot.node.getBoundingClientRect().left - left,
      scroll: viewport.scrollLeft,
    };
  }

  function zoomPosition() {
    const { left, right } = viewport.getBoundingClientRect();
    const visible = (slot) => {
      const rect = slot.node.getBoundingClientRect();
      const center = (rect.left + rect.right) / 2;
      return center >= left && center < right;
    };
    const inspected = slotFor(model.focus);
    const { first, last } = bounds(model.range);
    const selected = slots.filter((slot) => slot.first <= last && slot.last >= first && visible(slot));
    const slot = inspected && visible(inspected) ? inspected : selected[Math.floor(selected.length / 2)];
    if (!slot) return currentPosition(true);
    const rect = slot.node.getBoundingClientRect();
    const index = slot === inspected ? indices.get(model.focus) : Math.max(slot.first, first);
    return { id: model.entries[index].id, left: (rect.left + rect.right) / 2 - left, center: true, scroll: viewport.scrollLeft };
  }

  function revealSelection() {
    const first = slotFor(model.range?.first);
    const last = slotFor(model.range?.last);
    if (!first || !last) return;
    const start = first.node.getBoundingClientRect().left;
    const end = last.node.getBoundingClientRect().right;
    const visible = viewport.getBoundingClientRect();
    if (end - start <= visible.right - visible.left) {
      viewport.scrollLeft += (start + end - visible.left - visible.right) / 2;
      updatePager();
    } else {
      reveal(slotFor(model.focus) ?? last);
    }
  }

  function reveal(slot) {
    if (!slot) return;
    const rect = slot.node.getBoundingClientRect();
    const visible = viewport.getBoundingClientRect();
    if (rect.left < visible.left) viewport.scrollLeft += rect.left - visible.left;
    if (rect.right > visible.right) viewport.scrollLeft += rect.right - visible.right;
    updatePager();
  }

  function showGestureAt(x, firstPreview = false) {
    const { left, right } = viewport.getBoundingClientRect();
    const point = Math.max(left, Math.min(right - 1, x));
    const mark = slots.find(({ node }) => {
      const rect = node.getBoundingClientRect();
      return point >= rect.left && point < rect.right;
    }) ?? gesture.end;
    if (!firstPreview && mark === gesture.end) return;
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
      updatePager();
      if (speed < 0) approachEarlier();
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

  function applyDeferred() {
    if (deferred) update(...deferred);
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
      const firstPreview = !gesture.dragging;
      gesture.dragging = true;
      showGestureAt(event.clientX, firstPreview);
      if (frame === undefined) edgeStep();
    } else {
      viewport.scrollLeft = Math.max(0, gesture.scroll + gesture.origin - gesture.x);
      updatePager();
      if (gesture.x > gesture.origin + 4) approachEarlier();
    }
  });
  listen(cleanMount, viewport, "pointerup", (event) => {
    if (gesture?.pointer !== event.pointerId) return;
    if (gesture.dragging) showGestureAt(event.clientX);
    const { start, end, dragging, origin } = gesture;
    cancelGesture();
    if (start) {
      const id = model.entries[end.first].id;
      if (choose(start, end)) {
        slotFor(id)?.node.focus({ preventScroll: true });
        if (allowSelection && dragging && event.clientX < origin) approachEarlier();
      }
    }
    applyDeferred();
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    listen(cleanMount, viewport, type, (event) => {
      if (gesture?.pointer !== event.pointerId) return;
      cancelGesture();
      applyDeferred();
    });
  }
  listen(cleanMount, viewport, "keydown", (event) => {
    if (event.key === "Escape") {
      cancelGesture();
      applyDeferred();
    }
  });

  function update(next, highlights = copyHighlights(next.highlights)) {
    if (disposed) return;
    if (suspended) {
      foldedModel = [next, highlights];
      return;
    }
    const rebuild = next.entries.length !== model.entries.length || next.entries.some((entry, i) => {
      const old = model.entries[i];
      return entry.id !== old.id || entry.day !== old.day || entry.label !== old.label || entry.subject !== old.subject;
    });
    const added = next.entries.length - model.entries.length;
    if (gesture && added > 0 && next.focus === model.focus && sameRange(next.range, model.range) &&
        model.entries.every((entry, i) => entry.id === next.entries[i + added].id)) {
      deferred = [next, highlights];
      return;
    }
    deferred = undefined;
    const position = rebuild && slots.length ? currentPosition() : null;
    const active = rebuild && activeID();
    const inspection = next.focus !== model.focus;
    const changed = !sameRange(next.range, model.range);
    const highlightOnly = !rebuild && !changed && !inspection && (highlights || model.highlights)
      && next.hasEarlier === model.hasEarlier && next.canLoadEarlier === model.canLoadEarlier;
    if (rebuild || changed) cancelGesture();
    if (changed && !sameRange(next.range, emitted)) anchor = undefined;
    const entries = rebuild ? next.entries.map(({ id, day, label, subject }) => ({ id, day, label, subject })) : model.entries;
    model = { entries, range: next.range && { ...next.range }, focus: next.focus,
      hasEarlier: next.hasEarlier, canLoadEarlier: next.canLoadEarlier, highlights };
    if (rebuild) {
      indices = new Map(entries.map(({ id }, index) => [id, index]));
      render(position, active);
    } else {
      if (!gesture) highlight();
      if (!highlightOnly) updatePager();
    }
    if (inspection && next.focus != null) reveal(slotFor(next.focus));
  }

  render(null);
  update(initial);
  return {
    update,
    setVisible(visible) {
      if (suspended === !visible) return;
      if (!visible) {
        cancelGesture();
        applyDeferred();
        foldedScroll = viewport.scrollLeft;
        suspended = true;
        container.hidden = true;
        return;
      }
      container.hidden = false;
      suspended = false;
      viewport.scrollLeft = foldedScroll;
      const pending = foldedModel?.[0];
      const needsReveal = pending && !sameRange(pending.range, model.range) && !pending.focus;
      if (foldedModel) update(...foldedModel);
      foldedModel = undefined;
      if (needsReveal) revealSelection();
      updatePager();
    },
    locate: revealSelection,
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelGesture();
      clearTrack();
      resize?.disconnect();
      for (const cleanup of cleanMount) cleanup();
      root.remove();
      if (captionHome) {
        caption.remove();
        if (captionNext?.parentElement === captionHome) captionHome.insertBefore(caption, captionNext);
        else captionHome.append(caption);
      }
    },
  };
}

// The list inspects one entry without changing the host's range.
export function mountCommitList(container, initial, { onInspect, onVisible, terms, details } = {}) {
  const doc = container.ownerDocument;
  const win = doc.defaultView || globalThis;
  const root = element(doc, "div", "gr-commit-list");
  const list = element(doc, "ul", "gr-commit-rows");
  list.setAttribute("aria-label", "Selected " + (terms?.entries ?? "commits"));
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
  let detailsHost;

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
    const item = (detailsHost === row.item ? row.item : row.node).getBoundingClientRect();
    if (item.top < rect.top || item.bottom - item.top > rect.bottom - rect.top) root.scrollTop += item.top - rect.top;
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

  function fill(row, { label, day, subject, message, committer, additions, removals }, inspected) {
    if (inspected) row.node.setAttribute("aria-current", "true");
    else row.node.removeAttribute("aria-current");
    const data = [label, day, subject, message, committer, additions, removals];
    if (row.data && data.every((value, i) => value === row.data[i])) return;
    row.data = data;
    const details = element(doc, "span", "gr-commit-details");
    const date = element(doc, "time", "gr-commit-date", day);
    date.setAttribute("datetime", day);
    details.append(element(doc, "span", "gr-commit-label", label), date);
    if (typeof committer === "string" && committer) {
      details.append(element(doc, "span", "gr-commit-committer", committer));
    }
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
    if (message) row.node.append(element(doc, "span", "gr-commit-message", message));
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
    const selected = model.focus ?? (rows.length === 1 ? rows[0].id : null);
    rows.forEach((row, i) => fill(row, entries[i], row.id === selected));
    // Keep focus on the same action when only the counts change. A range
    // without an inspected row keeps its own details after the list.
    const host = rows.find(row => row.id === selected)?.item ?? root;
    if (details && detailsHost !== host) {
      detailsHost = host;
      details.remove();
      host.append(details);
    }
    const retained = firstVisible && rows.find(({ id }) => id === firstVisible.id);
    root.scrollTop = retained ? root.scrollTop + retained.node.getBoundingClientRect().top - oldTop : offset;
    if (active !== undefined) rows.find(({ id }) => id === active)?.node.focus({ preventScroll: true });
    if (focus !== selected) {
      focus = selected;
      pendingReveal = focus != null;
    }
    revealPending();
    schedule();
  }

  update(initial);
  return {
    update,
    revealDetails() {
      if (!disposed) reveal(rows.find(row => row.item === detailsHost));
    },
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
