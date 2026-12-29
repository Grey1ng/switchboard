import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from './diff';

const SAMPLE_DIFF = `diff --git a/src/中文路径.ts b/src/中文路径.ts
index 1111111..2222222 100644
--- a/src/中文路径.ts
+++ b/src/中文路径.ts
@@ -1,3 +1,4 @@
 export function hello() {
-  return 'old';
+  const name = '世界';
+  return name;
 }
`;

describe('parseUnifiedDiff', () => {
  it('解析中文路径、Hunk 与新增/删除行号', () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF);
    expect(files).toHaveLength(1);
    const file = files[0]!;
    expect(file.oldPath).toBe('src/中文路径.ts');
    expect(file.newPath).toBe('src/中文路径.ts');
    expect(file.additions).toBe(2);
    expect(file.deletions).toBe(1);
    const kinds = file.lines.map((line) => line.kind);
    expect(kinds).toEqual(['hunk', 'context', 'del', 'add', 'add', 'context']);
    const deleted = file.lines.find((line) => line.kind === 'del');
    expect(deleted).toMatchObject({ oldLine: 2, text: "  return 'old';" });
    const added = file.lines.filter((line) => line.kind === 'add');
    expect(added[0]).toMatchObject({ newLine: 2, text: "  const name = '世界';" });
    expect(added[1]).toMatchObject({ newLine: 3, text: '  return name;' });
  });

  it('空文本与二进制差异不伪造代码行', () => {
    expect(parseUnifiedDiff('')).toEqual([]);
    const binary = parseUnifiedDiff(
      'diff --git a/logo.png b/logo.png\nindex 111..222 100644\nBinary files a/logo.png and b/logo.png differ\n',
    );
    expect(binary).toHaveLength(1);
    expect(binary[0]!.additions).toBe(0);
    expect(binary[0]!.deletions).toBe(0);
    expect(binary[0]!.lines.every((line) => line.kind === 'meta')).toBe(true);
  });
});
