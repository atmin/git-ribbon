import { mountHistoryInspector } from "../../viewer/ribbon-inspector.js";
import { createGitHistoryData, readHistory } from "./history-load.js";

export function mountHistoryPage(doc, { request = readHistory, ...options } = {}) {
  const container = doc.getElementById("history-app");
  return mountHistoryInspector(container, createGitHistoryData(doc, request), options);
}

if (typeof document !== "undefined") mountHistoryPage(document);
