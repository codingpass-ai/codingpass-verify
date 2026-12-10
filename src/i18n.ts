// UI language (中文 / English). Strings are written inline as tr("中文", "English").

export type Lang = "zh" | "en";

let current: Lang = "en";

export function lang(): Lang {
  return current;
}

export function setLang(l: Lang): void {
  current = l;
  if (typeof document !== "undefined") document.documentElement.lang = l === "zh" ? "zh-CN" : "en";
}

/** Pick the string for the current language. */
export function tr(zh: string, en: string): string {
  return current === "en" ? en : zh;
}

/** Same as tr() for any value (node lists, objects). */
export function pick<T>(zh: T, en: T): T {
  return current === "en" ? en : zh;
}
