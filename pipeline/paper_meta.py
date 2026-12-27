"""논문 서지정보 추출 (제목/저자/저널) — PDF 메타데이터 + 1페이지 파싱.

Elsevier/ScienceDirect 등은 PDF 메타데이터(title/author/subject)가 잘 채워져 있어
1차 소스로 쓴다. 저자는 메타데이터가 1저자만 담는 경우가 많아 1페이지 본문에서 보강.
어느 것도 못 찾으면 None → 뷰어가 doc_id/heading 으로 폴백.
"""

from __future__ import annotations

import html
import re
import unicodedata
from pathlib import Path

import fitz


# 메타데이터 title 이 실제 제목이 아닌 흔한 쓰레기 값 — 워드프로세서 이름, 파일명(.doc 등),
# 문서번호(PII/DOI), URL. 옛 논문·SSRN·Elsevier 스캔본에서 빈번.
_JUNK_TITLE = re.compile(
    r"^(microsoft (word|powerpoint)|powerpoint presentation|corel|wordperfect|acrobat|"
    r"untitled|제목 없음|slide \d)|"
    r"\.(docx?|dvi|tex|qxd|indd|wpd|rtf|pptx?|pdf)\s*$|"
    r"^(pii|doi)\s*:|^https?://",
    re.I,
)


def _usable_title(title: str | None) -> str | None:
    """메타데이터 제목이 진짜 제목으로 쓸 만한지 — 아니면 None(폴백 유도)."""
    if not title or len(title) < 6:
        return None
    if _JUNK_TITLE.search(title):
        return None
    # 원고 번호·조판 코드('OP-REVF220050', 'JFQ_2300060 2547..2581') — 온전한 단어가 2개도 없다
    if re.search(r"\d", title) and len(re.findall(r"(?<![\w-])[^\W\d_]{3,}(?![\w-])", title)) < 2:
        return None
    if not re.search(r"[A-Za-zÀ-ÿ가-힣]{3}", title):  # 글자 없는 번호/기호뿐
        return None
    return title


_MARKS = r"[∗*†‡§¶#]"


def _tidy(s: str) -> str:
    """유니코드 정리 — 'ANT ´ON' 처럼 떨어져 나온 악센트를 글자에 붙인다."""
    s = html.unescape(s)
    s = re.sub(r"\s?´\s?([A-Za-z])", lambda m: m.group(1) + "\u0301", s)
    return re.sub(r"\s+", " ", unicodedata.normalize("NFC", s)).strip()


def _page_rows(page: fitz.Page) -> list[tuple[float, float, str]]:
    """페이지를 (y, 글자 크기, 글) 행으로. 같은 높이의 조각은 한 행으로 잇고, 칸이 벌어져 있으면 쉼표를 넣는다."""
    lines = []
    for blk in page.get_text("dict")["blocks"]:
        for ln in blk.get("lines", []):
            text = "".join(s["text"] for s in ln["spans"]).strip()
            if text and abs(ln["dir"][1]) < 0.1:  # 세로 워터마크 제외
                lines.append((ln["bbox"], max(s["size"] for s in ln["spans"]), text))
    lines.sort(key=lambda t: (round(t[0][1]), t[0][0]))
    rows: list[list] = []  # [y, size, text, x1]
    for (x0, y0, x1, _), size, text in lines:
        if rows and abs(rows[-1][0] - y0) < 2.5 and x0 >= rows[-1][3] - 1:
            r = rows[-1]
            r[2] += ("," if x0 - r[3] > size * 1.5 else "") + " " + text
            r[1], r[3] = max(r[1], size), x1
        else:
            rows.append([y0, size, text, x1])
    return [(y, size, _tidy(t)) for y, size, t, _ in rows]


_BANNER = re.compile(r"working paper|discussion paper|paper series|technical report", re.I)


def _title_rows(rows: list[tuple[float, float, str]], page_h: float) -> tuple[int, int] | None:
    """1페이지 제목의 행 범위 [시작, 끝). 가장 큰 글꼴의 줄(들). 못 찾으면 None.

    저널 배너/로고 오탐 방지: 후보는 단어 2개 이상 + 8자 이상 + 페이지 상단 60%.
    크기 차이가 없는 표지(NBER 등)는 '… WORKING PAPER SERIES' 바로 다음 묶음을 제목으로 본다.
    """
    cand = [i for i, (y, _, t) in enumerate(rows)
            if len(t) >= 8 and len(t.split()) >= 2 and y < page_h * 0.6
            and re.search(r"[A-Za-zÀ-ÿ가-힣]", t) and not _BANNER.search(t)]
    if not cand:
        return None
    sizes = sorted(size for _, size, _ in rows)
    top = max(rows[i][1] for i in cand)
    if top >= sizes[len(sizes) // 2] * 1.15:
        start = next(i for i in cand if rows[i][1] >= top - 0.3)
        gap = 3.0
    else:
        banner = next((i for i, r in enumerate(rows[:4]) if _BANNER.search(r[2])), None)
        if banner is None:
            return None
        start = next((i for i in cand if i > banner), None)
        if start is None:
            return None
        gap = 1.6
    end = start + 1
    while (end < len(rows) and end - start < 4 and rows[end][1] >= rows[start][1] - 0.7
           and rows[end][0] - rows[end - 1][0] <= rows[start][1] * gap
           and not (rows[end][0] - rows[end - 1][0] > rows[start][1] * 2 and _names(rows[end][2]))):
        end += 1
    return start, end


# 소속·주소·날짜 줄 — 저자가 아니다. 줄 전체를 건너뛴다.
_AFFIL = re.compile(
    r"universit|department|\bdept\b|school|institut|college|academy|avenue|street|\broad\b|\bemail\b|e-mail|@|"
    r"research|\bbank\b|cent(?:er|re)\b|economics?\b|financ|business|management|laborator|faculty|foundation|"
    r"reserve|\bnber\b|\bcepr\b|\bUSA?\b|\bUK\b|\bChina\b|\bKorea\b|\bpaper\b|\bdraft\b|\bversion\b|\bjournal\b|"
    r"\bvol\b|https?:|www\.|\bdoi\b|author|received|accepted|\d|, [A-Z]{2}$|"
    r"\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b\.?,?$",
    re.I,
)
_STOP = re.compile(r"^(?:a\s?b\s?s\s?t\s?r\s?a\s?c\s?t|초록|요약|jel\b|key\s?words|article\s*info|introduction|1\.?\s+introduction)", re.I)
_PARTICLE = {"de", "del", "della", "di", "da", "dos", "du", "la", "le", "van", "von", "der", "den", "ter", "bin", "al", "el"}


def _is_name(s: str) -> bool:
    if re.fullmatch(r"[가-힣]{2,4}", s):
        return True
    words = s.split()
    if not 2 <= len(words) <= 5:
        return False
    if not all(w in _PARTICLE or re.fullmatch(r"[^\W\d_a-zß-ÿ][^\W\d_]*(?:[.'’‐-][^\W\d_]*)*\.?", w) for w in words):
        return False
    return len(words[-1].strip(".")) >= 2 and words[-1] not in _PARTICLE


def _names(line: str) -> list[str]:
    """한 줄이 통째로 저자 이름(들)이면 이름 목록, 아니면 []."""
    s = re.sub(_MARKS + r"+", ",", line)
    s = re.sub(r"(?<=[a-zà-ÿ.])\s+[a-z](?=\s*(?:,|$))", "", s)  # 소속 표시 소문자('Kim a, Lee b')
    parts = [p.strip(" ,;·") for p in re.split(r",|;|&|\band\b|·", s)]
    parts = [p for p in parts if p and not re.fullmatch(r"[a-z]|Jr\.?|Ph\.?D\.?", p)]
    return parts if parts and all(_is_name(p) for p in parts) else []


def _authors_after(rows: list[tuple[float, float, str]]) -> str | None:
    """제목 다음 행들에서 저자를 모은다. 이름 줄만 받고 소속 줄은 건너뛰며, 초록·본문이 나오면 멈춘다."""
    found: list[str] = []
    size0: float | None = None
    for _, size, text in rows[:30]:
        if _STOP.search(text):
            break
        # 'Brad M. Barber*, John D. Lyon1' 의 위첨자 숫자는 떼고 본다
        line = re.sub(r"(?<=[A-Za-zÀ-ÿ가-힣.,])\s?\d(?:\s?,\s?\d)*(?=\s*(?:,|$|and\b|&))", "", text)
        if _AFFIL.search(line):
            continue
        if len(re.findall(r"\b[a-z]{2,}\b", re.sub(r"\band\b", "", line))) >= 4:
            break  # 본문 문장
        names = _names(line)
        if not names or (size0 is not None and abs(size - size0) > 1.0):
            continue
        size0 = size if size0 is None else size0
        found += [n for n in names if n not in found]
    return ", ".join(found[:20]) or None


def _norm(s: str) -> str:
    return re.sub(r"[^\w]", "", unicodedata.normalize("NFKC", s).lower())


def _find_title(rows: list[tuple[float, float, str]], title: str) -> tuple[int, int] | None:
    """메타데이터 제목이 실제로 놓인 행 범위."""
    want = _norm(title)
    for i in range(len(rows)):
        acc = ""
        for j in range(i, min(i + 5, len(rows))):
            acc += _norm(rows[j][2])
            if acc == want:
                return i, j + 1
            if not acc or not want.startswith(acc):
                break
    return None


def authors_from_blocks(texts: list[str], title: str | None) -> str | None:
    """글자층이 없는 스캔본 — 추출된 1페이지 블록 글에서 저자를 찾는다."""
    rows = [(0.0, 0.0, _tidy(re.sub(r"<[^>]+>|\$[^$]*\$", "", line))) for t in texts for line in (t or "").split("\n")]
    span = _find_title(rows, title) if title else None
    return _authors_after(rows[span[1] if span else 0:])


def _journal_from_subject(subject: str | None) -> str | None:
    """metadata subject 'Journal of X, 147 (2023) ...' → 'Journal of X'."""
    if not subject:
        return None
    s = html.unescape(subject).strip()
    # 첫 콤마 또는 권/연도(숫자) 앞까지가 저널명
    m = re.split(r",|\s\d", s, maxsplit=1)
    name = m[0].strip()
    if re.search(r"\btex\b|output|microsoft|acrobat", name, re.I):  # 조판기 이름
        return None
    return name or None


def extract_paper_meta(pdf_path: Path) -> dict:
    """{title, authors, journal} 반환 (없으면 각 항목 None).

    제목: 메타데이터(쓰레기 값 거부) → 1페이지 최대 글꼴 폴백 → None
    (None 이면 build_document 가 첫 heading 블록으로 최종 폴백).
    """
    with fitz.open(pdf_path) as doc:
        md = doc.metadata or {}
        title = _usable_title(_tidy(md.get("title") or ""))
        journal = _journal_from_subject(md.get("subject"))
        authors = None
        if doc.page_count:
            rows = _page_rows(doc[0])
            span = _find_title(rows, title) if title else None
            if span is None:
                span = _title_rows(rows, doc[0].rect.height or 1)
                if span and not title:
                    title = " ".join(t for _, _, t in rows[span[0]:span[1]])[:300]
            if span:
                authors = _authors_after(rows[span[1]:])
        if title:
            title = re.sub(r"\s*" + _MARKS + r"+$", "", title)
        if not authors:
            # 메타데이터 저자는 계정명·조판소 이름이 흔하다 → 이름 모양일 때만
            names = _names(_tidy(md.get("author") or ""))
            authors = ", ".join(names) or None
    return {"title": title, "authors": authors, "journal": journal}


if __name__ == "__main__":  # 앱의 '자동 인식' — PDF 하나당 JSON 한 줄(실패하면 {})
    import json
    import sys

    for arg in sys.argv[1:]:
        try:
            print(json.dumps(extract_paper_meta(Path(arg))))
        except Exception:
            print("{}")
