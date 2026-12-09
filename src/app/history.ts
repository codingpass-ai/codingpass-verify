// Detection history, kept only in this browser (chrome.storage.local; falls
// back to localStorage when the page is opened outside the extension).

import type { DetectionReport } from "../core/types";

const KEY = "history";
const MAX = 200;

const hasChrome = typeof chrome !== "undefined" && !!chrome.storage?.local;

async function readAll(): Promise<DetectionReport[]> {
  if (hasChrome) {
    const r = (await chrome.storage.local.get(KEY)) as { history?: DetectionReport[] };
    return r.history ?? [];
  }
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]");
  } catch {
    return [];
  }
}

async function writeAll(list: DetectionReport[]): Promise<void> {
  if (hasChrome) await chrome.storage.local.set({ [KEY]: list });
  else localStorage.setItem(KEY, JSON.stringify(list));
}

/** Newest first. */
export async function listHistory(): Promise<DetectionReport[]> {
  return readAll();
}

export async function addReport(report: DetectionReport): Promise<void> {
  const list = await readAll();
  list.unshift(report);
  await writeAll(list.slice(0, MAX));
}

export async function getReport(id: string): Promise<DetectionReport | null> {
  return (await readAll()).find((r) => r.id === id) ?? null;
}

export async function deleteReport(id: string): Promise<void> {
  await writeAll((await readAll()).filter((r) => r.id !== id));
}

export async function clearHistory(): Promise<void> {
  await writeAll([]);
}

/** Small key/value settings (form state), same storage. */
export async function loadSettings<T>(key: string, fallback: T): Promise<T> {
  if (hasChrome) {
    const r = await chrome.storage.local.get(key);
    return (r[key] as T) ?? fallback;
  }
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

export async function saveSettings<T>(key: string, value: T): Promise<void> {
  if (hasChrome) await chrome.storage.local.set({ [key]: value });
  else localStorage.setItem(key, JSON.stringify(value));
}

export const HISTORY_MAX = MAX;
