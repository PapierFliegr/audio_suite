export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Props<K extends keyof HTMLElementTagNameMap> = Partial<Omit<HTMLElementTagNameMap[K], "list">>;

export function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props<K> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

export const setPressed = (button: Element, on: boolean) => button.setAttribute("aria-pressed", String(on));

/** Changes the text only when it differs, so that selections and screen readers aren't disturbed. */
export const setText = (element: Element, text: string) => {
  if (element.textContent !== text) element.textContent = text;
};

/** Keeps existing elements for known ids, so focus and drags survive an update. */
export function sync<T, E extends HTMLElement>(
  parent: HTMLElement,
  items: T[],
  idOf: (item: T) => string,
  create: (item: T) => E,
  update: (element: E, item: T, index: number) => void,
  empty = "",
) {
  const ids = new Set(items.map(idOf));
  const known = new Map<string, E>();
  for (const child of [...parent.children] as E[]) {
    if (child.dataset.row !== undefined && ids.has(child.dataset.row)) known.set(child.dataset.row, child);
    else child.remove();
  }
  items.forEach((item, index) => {
    const id = idOf(item);
    let element = known.get(id);
    if (!element) {
      element = create(item);
      element.dataset.row = id;
    }
    if (parent.children[index] !== element) parent.insertBefore(element, parent.children[index] ?? null);
    update(element, item, index);
  });
  if (!items.length && empty) parent.append(make("p", { className: "empty", textContent: empty }));
}

const held = new Set<HTMLInputElement>();

export function slider(label: string, tint: string, send: (value: number) => void): HTMLInputElement {
  const input = make("input", { type: "range", min: "0", max: "1", step: "0.01", ariaLabel: label });
  input.style.setProperty("--tint", tint);
  // Updates from the app must not pull the handle away while it is being dragged.
  input.addEventListener("pointerdown", () => held.add(input));
  for (const end of ["pointerup", "pointercancel"]) input.addEventListener(end, () => held.delete(input));
  input.addEventListener("input", () => send(Number(input.value)));
  return input;
}

export const setSlider = (input: HTMLInputElement, value: number) => {
  if (!held.has(input)) input.value = String(value);
};

export function select(label: string, options: [value: string, text: string][], value: string): HTMLSelectElement {
  const element = make("select", { ariaLabel: label }, ...options.map(([v, text]) => make("option", { value: v, textContent: text })));
  element.value = value;
  return element;
}

export interface DialogOptions {
  title: string;
  note?: string;
  fields: HTMLElement[];
  save: string;
  onSave: () => Promise<void>;
  /** Extra buttons. The dialog closes after them unless they return "stay". */
  actions?: { label: string; run: () => Promise<void | "stay"> }[];
  remove?: { label: string; warning: string; run: () => Promise<void> };
}

export function openDialog(options: DialogOptions) {
  const dialog = $<HTMLDialogElement>("dialog");
  const note = make("p", { textContent: options.note ?? "", hidden: !options.note });
  const problem = make("p", { className: "bad", hidden: true });
  problem.setAttribute("role", "alert");

  const attempt = async (action: () => Promise<void | "stay">) => {
    try {
      if ((await action()) !== "stay") dialog.close();
    } catch (error) {
      problem.textContent = (error as Error).message;
      problem.hidden = false;
    }
  };
  const title = make("h2", { id: "dialog-title", textContent: options.title });
  const form = make(
    "form",
    { method: "dialog" },
    title,
    ...options.fields,
    note,
    problem,
    make("button", { className: "primary", textContent: options.save }),
    ...(options.actions ?? []).map((a) => make("button", { type: "button", textContent: a.label, onclick: () => void attempt(a.run) })),
  );
  if (options.remove) {
    const { label, warning, run } = options.remove;
    const button = make("button", { type: "button", className: "danger", textContent: label });
    let sure = false;
    button.onclick = () => {
      if (sure) return void attempt(run);
      sure = true;
      note.textContent = warning;
      note.hidden = false;
      button.textContent = "Yes, delete it";
    };
    form.append(button);
  }
  form.append(make("button", { type: "button", textContent: "Cancel", onclick: () => dialog.close() }));
  form.onsubmit = (event) => {
    event.preventDefault();
    void attempt(options.onSave);
  };
  dialog.replaceChildren(form);
  dialog.showModal();
  const first = form.querySelector<HTMLInputElement>("input:not([type]), select");
  first?.focus();
  if (first instanceof HTMLInputElement) first.select();
}

export const field = (label: string, control: HTMLElement) => make("label", {}, make("span", { textContent: label }), control);
