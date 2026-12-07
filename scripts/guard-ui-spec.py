#!/usr/bin/env python3
"""Okapi 前端 UI 设计规范静态守卫（Okapi Design Spec v1）。

在 CI / 日常开发期拦截常见规范漂移，避免同类问题反复回流：
1. 禁止浏览器原生 confirm/alert/prompt（统一走 useConfirm / toast / Alert）；
2. 禁止在原语外直调 navigator.clipboard.writeText（统一走 CopyButton / useCopy）；
3. 禁止从 @/components/ui/input 引入重复 Textarea（统一从 @/components/ui/textarea 引入）；
4. 禁止在 components/ui/ 外手写 createPortal（统一走 ModalDialog / Drawer / ConfirmDialog）；
5. 禁止业务组件硬编码 Tailwind 原始色板、bg-black/* 或 text-white（统一走语义令牌与 bg-scrim / text-primary-foreground）；
6. 禁止 Button 混用 size="sm" 与 h-9 覆写；
7. 禁止 <Td className="... truncate"> 漏写 title 悬停全文；
8. 禁止非标准卡片圆角 rounded-[0.875rem]（统一用 rounded-xl）；
9. 禁止顶级 *Page.tsx 的 <Tabs> 漏写 variant="underline"。
"""

import pathlib
import re
import sys

ROOT = pathlib.Path('frontend/src')

RAW_PALETTE = re.compile(
    r'\b(?:bg|text|border|ring)-(?:emerald|green|red|rose|blue|sky|indigo|amber|yellow|orange|slate|zinc|gray|neutral|stone|purple|violet|pink)-\d{2,3}\b'
)
HARDCODED_OVERLAY_OR_WHITE = re.compile(r'\b(?:bg-black/\d+|text-white)\b')
NATIVE_DIALOG = re.compile(r'\bwindow\.(?:confirm|alert|prompt)\s*\(')
RAW_CLIPBOARD = re.compile(r'\bnavigator\.clipboard\.writeText\s*\(')
DUP_TEXTAREA = re.compile(
    r"""(?:from\s+['"]@/components/ui/input['"].*\bTextarea\b|\bTextarea\b.*from\s+['"]@/components/ui/input['"])"""
)
RAW_PORTAL = re.compile(r'\bcreatePortal\s*\(')
SM_H9_BUTTON = re.compile(r'(?:size=["\']sm["\'][^>]*\bh-9\b|\bh-9\b[^>]*size=["\']sm["\'])')
TD_TRUNCATE_NO_TITLE = re.compile(r'<Td\b[^>]*\btruncate\b(?![^>]*\btitle=)')
NON_STANDARD_RADIUS = re.compile(r'rounded-\[0\.875rem\]')
TABS_TAG = re.compile(r'<Tabs\b([^>]*?)>', re.S)

CLIPBOARD_ALLOWLIST = {
    'frontend/src/components/ui/copy-button.tsx',
    # 按需拉取加密密钥后直接在用户手势内写入剪贴板
    'frontend/src/features/portal-keys/KeyCopyButton.tsx',
}


def line_no_of(text: str, pos: int) -> int:
    return text.count('\n', 0, pos) + 1


def is_comment_line(line: str) -> bool:
    s = line.strip()
    return s.startswith(('//', '*', '/*'))


def check_file(path: pathlib.Path, violations: list[str]) -> None:
    rel = path.as_posix()
    text = path.read_text(encoding='utf-8')
    lines = text.splitlines()
    in_ui_primitives = rel.startswith('frontend/src/components/ui/')

    def record(rule: str, ln: int) -> None:
        snippet = lines[ln - 1].strip() if 1 <= ln <= len(lines) else ''
        if is_comment_line(snippet):
            return
        violations.append(f'[{rule}] {rel}:{ln}: {snippet[:120]}')

    for idx, line in enumerate(lines, 1):
        if is_comment_line(line):
            continue
        if NATIVE_DIALOG.search(line):
            record('no-native-dialog', idx)
        if rel not in CLIPBOARD_ALLOWLIST and RAW_CLIPBOARD.search(line):
            record('use-copy-primitive', idx)
        if DUP_TEXTAREA.search(line):
            record('single-textarea-primitive', idx)
        if not in_ui_primitives and RAW_PORTAL.search(line):
            record('no-raw-portal', idx)
        if not rel.endswith('/ProviderChip.tsx') and RAW_PALETTE.search(line):
            record('no-raw-tailwind-palette', idx)
        if HARDCODED_OVERLAY_OR_WHITE.search(line):
            record('use-semantic-scrim-or-fg', idx)
        if SM_H9_BUTTON.search(line):
            record('no-sm-h9-button', idx)
        if not in_ui_primitives and TD_TRUNCATE_NO_TITLE.search(line):
            record('td-truncate-needs-title', idx)
        if NON_STANDARD_RADIUS.search(line):
            record('standard-radius-scale', idx)

    if path.name.endswith('Page.tsx'):
        for m in TABS_TAG.finditer(text):
            props = m.group(1)
            if not re.search(r'variant\s*=\s*["\']underline["\']', props):
                record('page-tabs-underline', line_no_of(text, m.start()))


def main() -> int:
    violations: list[str] = []
    for path in sorted(ROOT.rglob('*')):
        if path.suffix not in {'.ts', '.tsx'}:
            continue
        check_file(path, violations)

    if violations:
        print(f'❌ guard-ui-spec：发现 {len(violations)} 处 UI 设计规范违规：')
        print('\n'.join(f'  {v}' for v in violations))
        return 1

    print('✅ guard-ui-spec：前端 UI 设计规范 10 项静态守卫全部通过')
    return 0


if __name__ == '__main__':
    sys.exit(main())
