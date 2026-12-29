export type DiffLineKind = 'add' | 'del' | 'context' | 'hunk' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  lines: DiffLine[];
  additions: number;
  deletions: number;
}

const DIFF_HEADER = /^diff --git a\/(.+?) b\/(.+)$/u;
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/u;

function stripPrefix(path: string): string {
  const trimmed = path.trim();
  if (trimmed === '/dev/null') return trimmed;
  return trimmed.replace(/^[ab]\//u, '');
}

/**
 * 解析 `git diff` 统一差异格式（含中文路径与二进制提示），不伪造任何内容。
 */
export function parseUnifiedDiff(raw: string): DiffFile[] {
  if (!raw || !raw.trim()) return [];
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;

  const pushLine = (line: DiffLine) => {
    if (!current) return;
    current.lines.push(line);
    if (line.kind === 'add') current.additions += 1;
    if (line.kind === 'del') current.deletions += 1;
  };

  const lines = raw.replace(/\r\n/gu, '\n').split('\n');
  for (const line of lines) {
    const headerMatch = DIFF_HEADER.exec(line);
    if (headerMatch) {
      current = {
        oldPath: headerMatch[1] ?? '',
        newPath: headerMatch[2] ?? '',
        lines: [],
        additions: 0,
        deletions: 0,
      };
      files.push(current);
      oldLine = 0;
      newLine = 0;
      continue;
    }

    if (!current) {
      // 某些场景下 diff 直接以 ---/+++ 开头，补一个文件壳
      if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@')) {
        current = { oldPath: '', newPath: '', lines: [], additions: 0, deletions: 0 };
        files.push(current);
      } else {
        continue;
      }
    }

    if (line.startsWith('--- ')) {
      const path = stripPrefix(line.slice(4));
      if (path !== '/dev/null') current.oldPath = path;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const path = stripPrefix(line.slice(4));
      if (path !== '/dev/null') current.newPath = path;
      continue;
    }
    if (line.startsWith('new file mode') || line.startsWith('deleted file mode')) {
      pushLine({ kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('index ') || line.startsWith('similarity index') || line.startsWith('rename ')) {
      continue;
    }
    if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) {
      pushLine({ kind: 'meta', text: '二进制文件差异已省略' });
      continue;
    }

    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1] ?? 0);
      newLine = Number(hunk[2] ?? 0);
      pushLine({ kind: 'hunk', text: line });
      continue;
    }

    if (line.startsWith('+')) {
      pushLine({ kind: 'add', newLine, text: line.slice(1) });
      newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      pushLine({ kind: 'del', oldLine, text: line.slice(1) });
      oldLine += 1;
      continue;
    }
    if (line.startsWith(' ')) {
      pushLine({ kind: 'context', oldLine, newLine, text: line.slice(1) });
      oldLine += 1;
      newLine += 1;
      continue;
    }
    if (line.startsWith('\\ No newline at end of file')) {
      pushLine({ kind: 'meta', text: '文件末尾无换行符' });
    }
  }

  return files.filter((file) => file.lines.length > 0);
}
