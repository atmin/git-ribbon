import { mount } from "./viewer.js";
import { mountCommitList, mountTimeline } from "./ribbon-history.js";
import { mountExample } from "./example.js";

const ids = ["timeline", "commits", "panel", "diff", "files", "all", "pin", "rangeLabel", "marks"];
const ui = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)]));
mountExample(ui, { mount, mountCommitList, mountTimeline });
