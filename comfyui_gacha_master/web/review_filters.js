import { button, count, h } from "./dom.js";

export const REVIEW_FILTERS = {
  all: ["全部", "active_sources"],
  pending: ["未选定", "pending_sources"],
  skipped: ["已跳过", "skipped_groups"],
  selected: ["已选定", "selected_groups"],
  new: ["有新增", "new_groups"],
  empty: ["暂无可用结果", "no_result_sources"],
  deferred: ["本任务暂不处理", "deferred_groups"],
};

export function createReviewFilters(label, onChange) {
  const entries = Object.entries(REVIEW_FILTERS).map(([scope, [name, field]]) => ({
    scope, name, field, node: button(name, () => onChange(scope), { kind: "muted" }),
  }));
  for (const entry of entries) entry.node.dataset.reviewScope = entry.scope;
  return {
    element: h("div", { class: "gm-review-filters", role: "group", "aria-label": label }, ...entries.map((entry) => entry.node)),
    update(summary, selected, disabled = false) {
      for (const { scope, name, field, node } of entries) {
        const label = `${name} ${summary ? count(summary[field]) : "—"}`;
        if (node.textContent !== label) node.textContent = label;
        node.classList.toggle("active", selected === scope);
        node.setAttribute("aria-pressed", selected === scope ? "true" : "false");
        node.disabled = disabled;
      }
    },
  };
}

export function reviewLabel(source) {
  const review = source.review || {};
  const n = Number(source.summary?.selected || 0);
  let label = "未选定";
  let kind = "muted";
  if (review.deferred) label = "本任务暂不处理";
  else if (review.decision === "SKIPPED") label = "已跳过";
  else if (review.decision === "SELECTED") {
    label = `已选定${count(n)}张`;
    kind = "ok";
  } else if (n) {
    label = `已勾选${count(n)}张，待确认`;
    kind = "warn";
  }
  if (review.new_count) label += ` · 新增${count(review.new_count)}张待看`;
  return { label, kind };
}
