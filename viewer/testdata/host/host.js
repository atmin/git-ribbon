// The wiki fixtures at memcore 2de07e8 are "two hunks" from js/diff-cases.json
// and LONG from js/compare.test.js. Both inputs use the raw text interface.
const lines = Array.from({ length: 20 }, (_, i) => "line " + (i + 1) + "\n").join("");
const change = {
  oldName: "x@old", newName: "x@new",
  oldText: lines,
  newText: lines.replace("line 2\n", "two\n").replace("line 18\n", "eighteen\n"),
};
const versions = {
  oldName: "Previous", newName: "Selected",
  oldText: "p0\np1\np2\np3\np4\npivot\nd0\nd1\nd2\nd3\nd4\ne0\ne1\ne2\ne3\ne4\n",
  newText: "p0\np1\np2\np3\np4\na0\na1\na2\na3\na4\na5\npivot\ne0\ne1\ne2\ne3\ne4\n",
};

export function mountHost(doc, mount) {
  const bar = doc.getElementById("bar");
  const panel = doc.getElementById("panel");
  const toggle = doc.getElementById("toggle");
  const stickyInset = () => bar.getBoundingClientRect().bottom;
  const review = mount(doc.getElementById("review"), change, { stickyInset });
  let history = null;

  function togglePanel() {
    if (history) {
      history.dispose();
      history = null;
      panel.hidden = true;
    } else {
      panel.hidden = false;
      panel.scrollTop = 0;
      history = mount(doc.getElementById("history"), versions, { scroller: panel, stickyInset });
    }
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    toggle.replaceChildren(panel.hidden ? "Show comparison" : "Close comparison");
  }

  togglePanel();
  toggle.addEventListener("click", togglePanel);
  return {
    dispose() {
      toggle.removeEventListener("click", togglePanel);
      history?.dispose();
      review.dispose();
    },
  };
}
