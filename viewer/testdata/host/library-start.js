import { mountLibrary, mountSearch } from "./library.js";

const view = document.body.dataset.view;
if (view === "search") {
  mountSearch(document.querySelector("#search"), document.querySelectorAll(".library-results li"));
} else {
  const mounts = view === "versions" ? await import("./ribbon-inspector.js") : await import("./ribbon-comparison.js");
  const library = mountLibrary({
    view,
    reader: document.querySelector("#reader"),
    actions: document.querySelector(".library-tools"),
    baseline: document.querySelector("#baseline"),
    clear: document.querySelector("#clear"),
    documentLink: document.querySelector("#document-link"),
  }, mounts);
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) library.dispose();
  });
}
