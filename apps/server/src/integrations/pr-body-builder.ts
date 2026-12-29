import type { IssueRef, Project, ReviewCycle, Run, TaskCard } from '@switchboard/contracts';

export interface PrBodyMemoryItem {
  topic: string;
  content: string;
  filePath?: string;
}

export interface BuildRunPrBodyInput {
  project: Project;
  run: Run;
  tasks: TaskCard[];
  reviewCycles?: ReviewCycle[];
  memories?: PrBodyMemoryItem[];
  maxLength?: number;
}

function firstParagraph(markdown: string): string {
  const body = markdown.replace(/^---[\s\S]*?---\s*/u, '').trim();
  const para = body.split(/\r?\n\s*\r?\n/u)[0] ?? body;
  return para
    .split(/\r?\n/u)
    .map((l) => l.replace(/^#+\s*/u, '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 20))}\n\n...(内容过长已截断)...`;
}

function githubIssueNumber(ref: IssueRef): string | null {
  const candidates = [ref.identifier, ref.externalId, ref.url ?? ''];
  for (const c of candidates) {
    const m = /(?:issues\/|pull\/|#|^)(\d+)(?:\D*$)/u.exec(c.trim()) ?? /(\d+)/u.exec(c.trim());
    if (m?.[1]) return m[1];
  }
  return null;
}

export function buildRunPrBody(input: BuildRunPrBodyInput): string {
  const maxLength = Math.max(2_000, input.maxLength ?? 50_000);
  const { run, project } = input;
  const nonCancelledTasks = input.tasks.filter((t) => t.status !== 'CANCELLED');

  const refs: IssueRef[] = [];
  const seenRefs = new Set<string>();
  const pushRef = (ref?: IssueRef) => {
    if (!ref) return;
    const key = `${ref.source}:${ref.identifier || ref.externalId}`;
    if (seenRefs.has(key)) return;
    seenRefs.add(key);
    refs.push(ref);
  };
  pushRef(run.sourceIssueRef);
  for (const t of input.tasks) pushRef(t.sourceIssueRef);

  const linkLines: string[] = [];
  for (const ref of refs) {
    if (ref.source === 'github') {
      const num = githubIssueNumber(ref);
      if (num) linkLines.push(`Closes #${num}`);
      else linkLines.push(`关联 GitHub Issue：${ref.identifier}${ref.url ? ` (${ref.url})` : ''}`);
    } else {
      linkLines.push(
        ref.url
          ? `Linear: ${ref.identifier} (${ref.url})`
          : `Linear: ${ref.identifier}`,
      );
    }
  }

  const taskLines = nonCancelledTasks.map((t) => {
    const done = t.status === 'INTEGRATED' || t.status === 'READY_FOR_FINAL_REVIEW';
    const modelPart = [t.providerId, t.model, t.effort].filter(Boolean).join(' / ');
    return `- [${done ? 'x' : ' '}] **${t.title}** — 状态：${t.status} · 引擎：${modelPart} · 分支：\`${t.branchName ?? '(未创建分支)'}\``;
  });

  const cycles = [...(input.reviewCycles ?? [])].sort((a, b) => {
    if (a.cycleNumber !== b.cycleNumber) return b.cycleNumber - a.cycleNumber;
    return b.createdAt.localeCompare(a.createdAt);
  });
  const latestByTask = new Map<string, ReviewCycle>();
  for (const c of cycles) {
    if (!latestByTask.has(c.taskId)) latestByTask.set(c.taskId, c);
  }
  const gateLines: string[] = [];
  for (const c of [...latestByTask.values()].slice(0, 10)) {
    const taskTitle = nonCancelledTasks.find((t) => t.id === c.taskId)?.title ?? c.taskId;
    const exitText = c.verifyExitCode !== undefined ? `验证退出码 ${c.verifyExitCode}` : '未记录验证退出码';
    const verdictText = c.verdict ? `验收结论 ${c.verdict}` : '待总控验收结论';
    gateLines.push(
      `- ${taskTitle}：${exitText} · ${verdictText}${c.summary ? ` — ${c.summary}` : ''}`,
    );
  }

  const memoryBlocks: string[] = [];
  let memoryBudget = 4_000;
  for (const m of (input.memories ?? []).slice(0, 12)) {
    const summary = firstParagraph(m.content);
    if (!summary) continue;
    const clipped = truncate(summary, 800);
    if (memoryBudget - clipped.length < 0) break;
    memoryBudget -= clipped.length;
    memoryBlocks.push(`- **${m.topic}**：${clipped}`);
  }

  const sections = [
    `## 目标摘要\n\n**${run.title}**\n\n${run.goal?.trim() || '（未填写补充目标）'}`,
    linkLines.length > 0 ? `## 关联 Issue\n\n${linkLines.join('\n')}` : '',
    `## 任务清单\n\n${taskLines.length > 0 ? taskLines.join('\n') : '- （无任务卡）'}`,
    `## 门禁验证与总控验收\n\n${gateLines.length > 0 ? gateLines.join('\n') : '- 暂无验证轮次记录（由 Switchboard 终审发起）'}`,
    memoryBlocks.length > 0 ? `## 关键共享记忆摘录\n\n${memoryBlocks.join('\n')}` : '',
    `---\n由 Switchboard 自动生成 · 项目：${project.name} · Run：\`${run.id}\``,
  ].filter(Boolean);

  return truncate(sections.join('\n\n'), maxLength);
}
