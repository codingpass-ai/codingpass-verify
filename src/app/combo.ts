// Model combobox: a text input (free typing allowed, relays use custom names)
// with a full-width dropdown that lists every option when opened, filters as
// you type, groups options, and supports ↑ ↓ Enter Esc.

import { tr } from "../i18n";
import { h } from "./dom";

export interface ComboGroup {
  label: string;
  items: string[];
}

export interface Combo {
  el: HTMLElement;
  input: HTMLInputElement;
  setGroups(groups: ComboGroup[]): void;
}

const CHEVRON = '<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7.5l5 5 5-5"/></svg>';
const CHECK = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 10.5l3.5 3.5 7.5-8"/></svg>';

export function combo(opts: { id: string; value: string; placeholder: string; groups: ComboGroup[]; onChange: (v: string) => void }): Combo {
  let groups = opts.groups;
  let open = false;
  let filtering = false; // only filter after the user types, so opening shows everything
  let active = -1;
  let visible: string[] = [];

  const input = h("input", {
    type: "text",
    id: opts.id,
    value: opts.value,
    placeholder: opts.placeholder,
    spellcheck: "false",
    autocomplete: "off",
    role: "combobox",
    "aria-expanded": "false",
    "aria-autocomplete": "list",
  });
  const toggle = h("button", { type: "button", class: "combo-toggle", tabindex: "-1", "aria-label": tr("展开模型列表", "Show model list"), html: CHEVRON });
  const list = h("div", { class: "combo-list", role: "listbox", hidden: true });
  const el = h("div", { class: "combo" }, h("div", { class: "combo-box" }, input, toggle), list);

  function render(): void {
    const q = filtering ? input.value.trim().toLowerCase() : "";
    const seen = new Set<string>();
    visible = [];
    const nodes: HTMLElement[] = [];
    for (const g of groups) {
      const items = g.items.filter((m) => !seen.has(m) && (!q || m.toLowerCase().includes(q)));
      items.forEach((m) => seen.add(m));
      if (!items.length) continue;
      nodes.push(h("div", { class: "combo-group" }, g.label));
      for (const m of items) {
        const idx = visible.length;
        visible.push(m);
        const selected = m === input.value.trim();
        nodes.push(
          h(
            "div",
            {
              class: `combo-item${idx === active ? " active" : ""}${selected ? " selected" : ""}`,
              role: "option",
              "aria-selected": selected ? "true" : "false",
              onmousedown: (e: MouseEvent) => {
                e.preventDefault(); // keep focus in the input
                choose(m);
              },
              onmousemove: () => {
                if (active !== idx) {
                  active = idx;
                  highlight();
                }
              },
            },
            h("span", { class: "combo-name" }, m),
            selected ? h("span", { class: "combo-check", html: CHECK }) : null,
          ),
        );
      }
    }
    if (!visible.length) {
      const typed = input.value.trim();
      nodes.push(h("div", { class: "combo-empty" }, typed ? tr(`列表里没有「${typed}」，会直接按这个名字检测`, `"${typed}" isn't in the list; it will be checked under this name`) : tr("没有可选的模型", "No models to choose from")));
    }
    list.replaceChildren(...nodes);
  }

  function highlight(): void {
    list.querySelectorAll(".combo-item").forEach((n, i) => n.classList.toggle("active", i === active));
    const a = list.querySelectorAll<HTMLElement>(".combo-item")[active];
    a?.scrollIntoView({ block: "nearest" });
  }

  function setOpen(v: boolean): void {
    open = v;
    list.hidden = !v;
    el.classList.toggle("open", v);
    input.setAttribute("aria-expanded", String(v));
    if (v) {
      active = -1;
      render();
      const sel = list.querySelector<HTMLElement>(".combo-item.selected");
      sel?.scrollIntoView({ block: "nearest" });
    } else {
      filtering = false;
    }
  }

  function choose(m: string): void {
    input.value = m;
    setOpen(false);
    opts.onChange(m);
  }

  input.addEventListener("focus", () => setOpen(true));
  input.addEventListener("click", () => {
    if (!open) setOpen(true);
  });
  input.addEventListener("input", () => {
    filtering = true;
    active = 0;
    if (!open) setOpen(true);
    render();
  });
  input.addEventListener("blur", () => {
    setOpen(false);
    opts.onChange(input.value.trim());
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) setOpen(true);
      if (!visible.length) return;
      active = e.key === "ArrowDown" ? (active + 1) % visible.length : (active - 1 + visible.length) % visible.length;
      highlight();
    } else if (e.key === "Enter" && open && active >= 0 && visible[active]) {
      e.preventDefault();
      choose(visible[active]);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
    }
  });
  toggle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    if (open) setOpen(false);
    else {
      input.focus();
      setOpen(true);
    }
  });

  return {
    el,
    input,
    setGroups(g) {
      groups = g;
      if (open) render();
    },
  };
}
