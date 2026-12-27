// 사용자가 직접 고친 서지정보 — docs/<id>/meta.json.
// document.json 은 추출이 덮어쓰므로 따로 둔다(재추출해도 남는다). 화면·PDF 파일명·채팅이 모두 이 값을 쓴다.
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { PaperDocument } from "../src/types";

export interface DocMeta { title?: string; authors?: string; year?: number }

export function metaFile(docDir: string): string {
  return path.join(docDir, "meta.json");
}

function clean(raw: unknown): DocMeta {
  const m = (raw ?? {}) as Record<string, unknown>;
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const out: DocMeta = {};
  const title = text(m.title, 500), authors = text(m.authors, 1000), year = Number(m.year);
  if (title) out.title = title;
  if (authors) out.authors = authors;
  if (Number.isInteger(year) && year >= 1800 && year < 2100) out.year = year;
  return out;
}

export function readDocMeta(docDir: string): DocMeta {
  try {
    return clean(JSON.parse(readFileSync(metaFile(docDir), "utf8")));
  } catch {
    return {};
  }
}

/** 추출값과 같은 항목은 저장하지 않는다 — 나중에 인식이 좋아지면 그 값을 따른다. */
export async function writeDocMeta(docDir: string, input: unknown): Promise<void> {
  const next = clean(input);
  const doc = JSON.parse(await fs.readFile(path.join(docDir, "document.json"), "utf8")) as PaperDocument;
  if (next.title === (doc.title ?? "").trim()) delete next.title;
  if (next.authors === (doc.authors ?? "").trim()) delete next.authors;
  if (next.year && next.year === doc.year) delete next.year;
  if (!Object.keys(next).length) return fs.rm(metaFile(docDir), { force: true });
  const tmp = `${metaFile(docDir)}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
  await fs.rename(tmp, metaFile(docDir));
}

export function withDocMeta<T extends Pick<PaperDocument, "title" | "authors" | "year">>(doc: T, docDir: string): T {
  return { ...doc, ...readDocMeta(docDir) };
}
