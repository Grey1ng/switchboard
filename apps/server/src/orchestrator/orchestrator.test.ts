import { describe, expect, it } from 'vitest';
import type { ClientCommand, ServerEvent } from '@switchboard/contracts';
import {
  CommandRejectedError,
  applyEvent,
  createEmptyState,
  reduceCommand,
  type OrchestratorState,
  type OutboxEffect,
} from './index.js';

function createHarness() {
  let state: OrchestratorState = createEmptyState();
  let seq = 0;
  let idSeq = 0;
  const ctx = {
    now: '2026-12-27T12:00:00.000Z',
    nextId: () => `id-${++idSeq}`,
  };

  function exec(command: ClientCommand): {
    events: ServerEvent[];
    outboxEffects: OutboxEffect[];
  } {
    const res = reduceCommand(state, command, ctx);
    const sequenced: ServerEvent[] = res.events.map((evt) => ({
      ...evt,
      seq: ++seq,
    })) as ServerEvent[];
    for (const evt of sequenced) {
      state = applyEvent(state, evt);
    }
    return { events: sequenced, outboxEffects: res.outboxEffects };
  }

  return {
    exec,
    getState: () => state,
  };
}

describe('Orchestrator pure state machine', () => {
  it('enforces DRAFT plan gate and unlocks downstream DAG tasks automatically when upstream becomes INTEGRATED', () => {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p1',
        name: 'Switchboard',
        repoPath: 'E:\\repo',
        defaultBaseBranch: 'main',
        verifyCommands: ['pnpm test'],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    h.exec({
      type: 'run.create',
      payload: {
        id: 'r1',
        projectId: 'p1',
        title: 'Multi-task feature',
        goal: 'Ship feature',
        mode: 'multi',
      },
    });
    expect(h.getState().runs['r1']?.integrationBranch).toMatch(/^collab\//);

    // Coordinator creates two tasks with DAG dependency: t2 depends on t1
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r1',
        tasks: [
          { id: 't1', title: 'Base', spec: 'Build base', role: 'WORKER', dependsOn: [], providerId: 'agy' },
          { id: 't2', title: 'Child', spec: 'Build child', role: 'WORKER', dependsOn: ['t1'], providerId: 'qodercli' },
        ],
      },
    });
    expect(h.getState().tasks['t1']?.status).toBe('DRAFT');
    expect(h.getState().tasks['t2']?.status).toBe('DRAFT');

    // Cannot dispatch DRAFT task before human approval
    expect(() =>
      h.exec({
        type: 'task.dispatch',
        payload: { taskId: 't1', sessionId: 's1' },
      }),
    ).toThrow(CommandRejectedError);

    // Human approves plan -> t1 becomes READY (+ DISPATCH_WORKER outbox), t2 becomes BLOCKED
    const approveRes = h.exec({
      type: 'plan.approve',
      payload: { runId: 'r1' },
    });
    expect(h.getState().tasks['t1']?.status).toBe('READY');
    expect(h.getState().tasks['t2']?.status).toBe('BLOCKED');
    expect(approveRes.outboxEffects.some((e) => e.type === 'DISPATCH_WORKER' && e.taskId === 't1')).toBe(true);
    expect(approveRes.outboxEffects.some((e) => e.type === 'DISPATCH_WORKER' && e.taskId === 't2')).toBe(false);

    // Progress t1 through DISPATCHED -> RUNNING -> VERIFYING -> IN_REVIEW -> MERGING -> INTEGRATED
    h.exec({ type: 'task.dispatch', payload: { taskId: 't1', sessionId: 's1', worktreePath: 'E:\\wt\\t1', branchName: 'task/t1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't1', handoffPath: 'handoffs/t1.md' } });
    expect(h.getState().tasks['t1']?.status).toBe('VERIFYING');

    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't1', passed: true, exitCode: 0 } });
    expect(h.getState().tasks['t1']?.status).toBe('IN_REVIEW');

    const reviewRes = h.exec({
      type: 'task.reviewVerdict',
      payload: { taskId: 't1', verdict: 'PASS', summary: 'LGTM', comments: [] },
    });
    expect(h.getState().tasks['t1']?.status).toBe('MERGING');
    expect(reviewRes.outboxEffects.some((e) => e.type === 'MERGE_TO_INTEGRATION' && e.taskId === 't1')).toBe(true);

    // Merge completes -> t1 becomes INTEGRATED AND t2 automatically unlocks to READY!
    const mergeRes = h.exec({
      type: 'task.mergeCompleted',
      payload: {
        taskId: 't1',
        outcome: 'INTEGRATED',
        conflictFiles: [],
        commitSha: '1'.repeat(40),
        checkpointRef: 'refs/switchboard/checkpoints/r1/1',
      },
    });
    expect(h.getState().tasks['t1']?.status).toBe('INTEGRATED');
    expect(h.getState().tasks['t2']?.status).toBe('READY');
    expect(mergeRes.outboxEffects.some((e) => e.type === 'DISPATCH_WORKER' && e.taskId === 't2')).toBe(true);
    expect(Object.keys(h.getState().checkpoints)).toHaveLength(1);
    expect(h.getState().runs['r1']?.status).toBe('ACTIVE');

    // Finish t2 (with conflict resolution branch along the way) -> Run enters READY_FOR_FINAL_REVIEW
    h.exec({ type: 'task.dispatch', payload: { taskId: 't2', sessionId: 's2' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't2' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't2', handoffPath: 'handoffs/t2.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't2', passed: true, exitCode: 0 } });
    h.exec({ type: 'task.reviewVerdict', payload: { taskId: 't2', verdict: 'PASS', summary: 'OK', comments: [] } });

    const conflictRes = h.exec({
      type: 'task.mergeCompleted',
      payload: { taskId: 't2', outcome: 'CONFLICT', conflictFiles: ['src/app.ts'] },
    });
    expect(h.getState().tasks['t2']?.status).toBe('CONFLICT_RESOLVING');
    expect(conflictRes.outboxEffects.some((e) => e.type === 'DISPATCH_CONFLICT_RESOLVER')).toBe(true);

    h.exec({ type: 'task.conflictResolved', payload: { taskId: 't2' } });
    expect(h.getState().tasks['t2']?.status).toBe('VERIFYING');
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't2', passed: true, exitCode: 0 } });
    h.exec({ type: 'task.reviewVerdict', payload: { taskId: 't2', verdict: 'PASS', summary: 'Conflict clean', comments: [] } });
    h.exec({ type: 'task.mergeCompleted', payload: { taskId: 't2', outcome: 'INTEGRATED', conflictFiles: [] } });

    expect(h.getState().tasks['t2']?.status).toBe('INTEGRATED');
    expect(h.getState().runs['r1']?.status).toBe('READY_FOR_FINAL_REVIEW');
  });

  it('suspends on approval/clarification and escalates to human after exceeding 3 clarification rounds', () => {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p1',
        name: 'Proj',
        repoPath: 'E:\\repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    h.exec({ type: 'run.create', payload: { id: 'r1', projectId: 'p1', title: 'Clarify', goal: '', mode: 'multi' } });
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r1',
        tasks: [{ id: 't1', title: 'Work', spec: 'Spec', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    h.exec({ type: 'plan.approve', payload: { runId: 'r1' } });
    h.exec({ type: 'task.dispatch', payload: { taskId: 't1', sessionId: 's1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });

    // Approval suspend & resume with whitelist update
    h.exec({
      type: 'task.requestApproval',
      payload: {
        taskId: 't1',
        approvalId: 'appr-1',
        kind: 'TOOL_PERMISSION',
        action: 'shell.exec',
        command: 'pnpm build',
        riskLevel: 'MEDIUM',
        riskTags: ['shell'],
        description: 'Run build',
      },
    });
    expect(h.getState().tasks['t1']?.status).toBe('AWAITING_APPROVAL');
    expect(h.getState().approvals['appr-1']?.status).toBe('PENDING');

    const resolveRes = h.exec({
      type: 'approval.resolve',
      payload: { approvalId: 'appr-1', decision: 'ALLOW_PROJECT_WHITELIST' },
    });
    expect(h.getState().tasks['t1']?.status).toBe('RUNNING');
    expect(h.getState().approvals['appr-1']?.status).toBe('APPROVED');
    expect(h.getState().projects['p1']?.commandWhitelist).toContain('pnpm build');
    expect(resolveRes.outboxEffects.some((e) => e.type === 'NOTIFY_APPROVAL_DECISION')).toBe(true);

    // 3 clarification rounds routed to Coordinator
    for (let round = 1; round <= 3; round++) {
      const reqRes = h.exec({
        type: 'task.requestClarification',
        payload: { taskId: 't1', question: `Question ${round}` },
      });
      expect(h.getState().tasks['t1']?.status).toBe('AWAITING_CLARIFICATION');
      expect(h.getState().tasks['t1']?.pendingClarification?.escalatedToHuman).toBe(false);
      expect(reqRes.outboxEffects.some((e) => e.type === 'DELIVER_CLARIFICATION_TO_COORDINATOR')).toBe(true);

      const ansRes = h.exec({
        type: 'task.answerClarification',
        payload: { taskId: 't1', answer: `Answer ${round}`, answeredBy: 'COORDINATOR', escalateToHuman: false },
      });
      expect(h.getState().tasks['t1']?.status).toBe('RUNNING');
      expect(ansRes.outboxEffects.some((e) => e.type === 'RESUME_WORKER_AFTER_CLARIFICATION')).toBe(true);
    }

    // 4th clarification (> 3) automatically escalates to Human instead of Coordinator!
    const fourthRes = h.exec({
      type: 'task.requestClarification',
      payload: { taskId: 't1', question: 'Question 4 exceeds limit' },
    });
    expect(h.getState().tasks['t1']?.status).toBe('AWAITING_CLARIFICATION');
    expect(h.getState().tasks['t1']?.clarificationCount).toBe(4);
    expect(h.getState().tasks['t1']?.pendingClarification?.escalatedToHuman).toBe(true);
    expect(fourthRes.outboxEffects.some((e) => e.type === 'DELIVER_CLARIFICATION_TO_COORDINATOR')).toBe(false);
    expect(
      Object.values(h.getState().approvals).some(
        (a) => a.kind === 'HUMAN_CLARIFICATION' && a.status === 'PENDING',
      ),
    ).toBe(true);

    // Human answers directly -> resumes RUNNING
    h.exec({
      type: 'task.answerClarification',
      payload: { taskId: 't1', answer: 'Human decision', answeredBy: 'HUMAN', escalateToHuman: false },
    });
    expect(h.getState().tasks['t1']?.status).toBe('RUNNING');
  });

  it('triggers PAUSED_ESCALATED circuit breaker on 2 consecutive review rejections and on error/crash/timeout thresholds', () => {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p1',
        name: 'Proj',
        repoPath: 'E:\\repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    h.exec({ type: 'run.create', payload: { id: 'r1', projectId: 'p1', title: 'Breaker', goal: '', mode: 'multi' } });
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r1',
        tasks: [{ id: 't1', title: 'Breaker Task', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    h.exec({ type: 'plan.approve', payload: { runId: 'r1' } });
    h.exec({ type: 'task.dispatch', payload: { taskId: 't1', sessionId: 's1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });

    // Rejection #1 -> CHANGES_REQUESTED (not escalated yet)
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't1', handoffPath: 'h1.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't1', passed: true, exitCode: 0 } });
    h.exec({
      type: 'task.reviewVerdict',
      payload: { taskId: 't1', verdict: 'REQUEST_CHANGES', summary: 'Fix bug 1', comments: [] },
    });
    expect(h.getState().tasks['t1']?.status).toBe('CHANGES_REQUESTED');
    expect(h.getState().tasks['t1']?.reviewRejectCount).toBe(1);

    // Worker reworks and submits again -> Rejection #2 -> circuit breaker PAUSED_ESCALATED!
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't1', handoffPath: 'h2.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't1', passed: true, exitCode: 0 } });
    const secondReject = h.exec({
      type: 'task.reviewVerdict',
      payload: { taskId: 't1', verdict: 'REQUEST_CHANGES', summary: 'Still broken', comments: [] },
    });
    expect(h.getState().tasks['t1']?.status).toBe('PAUSED_ESCALATED');
    expect(h.getState().tasks['t1']?.escalationReason).toBe('REVIEW_REJECT_LIMIT');
    expect(secondReject.outboxEffects.some((e) => e.type === 'NOTIFY_ESCALATION')).toBe(true);

    // Resume escalated resets counters -> test consecutive errors (>= 3), crashes (>= 2), and silent timeout
    h.exec({ type: 'task.resumeEscalated', payload: { taskId: 't1', resetCounters: true } });
    expect(h.getState().tasks['t1']?.status).toBe('RUNNING');
    expect(h.getState().tasks['t1']?.reviewRejectCount).toBe(0);

    h.exec({ type: 'task.reportError', payload: { taskId: 't1', kind: 'ERROR', message: 'err 1' } });
    h.exec({ type: 'task.reportError', payload: { taskId: 't1', kind: 'ERROR', message: 'err 2' } });
    expect(h.getState().tasks['t1']?.status).toBe('RUNNING');
    h.exec({ type: 'task.reportError', payload: { taskId: 't1', kind: 'ERROR', message: 'err 3' } });
    expect(h.getState().tasks['t1']?.status).toBe('PAUSED_ESCALATED');
    expect(h.getState().tasks['t1']?.escalationReason).toBe('CONSECUTIVE_ERROR_LIMIT');

    h.exec({ type: 'task.resumeEscalated', payload: { taskId: 't1', resetCounters: true } });
    h.exec({ type: 'task.reportError', payload: { taskId: 't1', kind: 'CRASH', message: 'exit 1' } });
    expect(h.getState().tasks['t1']?.status).toBe('RUNNING');
    h.exec({ type: 'task.reportError', payload: { taskId: 't1', kind: 'CRASH', message: 'exit 1 again' } });
    expect(h.getState().tasks['t1']?.status).toBe('PAUSED_ESCALATED');
    expect(h.getState().tasks['t1']?.escalationReason).toBe('PROCESS_CRASH_LIMIT');

    h.exec({ type: 'task.resumeEscalated', payload: { taskId: 't1', resetCounters: true } });
    h.exec({ type: 'task.reportError', payload: { taskId: 't1', kind: 'SILENT_TIMEOUT', message: '10m idle' } });
    expect(h.getState().tasks['t1']?.status).toBe('PAUSED_ESCALATED');
    expect(h.getState().tasks['t1']?.escalationReason).toBe('SILENT_TIMEOUT');
  });

  it('supports single-card quick mode (no integration branch) and PR_OPEN iteration to DONE', () => {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p1',
        name: 'Proj',
        repoPath: 'E:\\repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    h.exec({ type: 'run.create', payload: { id: 'r-single', projectId: 'p1', title: 'Quick fix', goal: 'Fix typo', mode: 'single' } });
    expect(h.getState().runs['r-single']?.integrationBranch).toBeUndefined();

    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r-single',
        tasks: [{ id: 't-single', title: 'Fix', spec: 'Fix typo', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    h.exec({ type: 'plan.approve', payload: { runId: 'r-single' } });
    h.exec({ type: 'task.dispatch', payload: { taskId: 't-single', sessionId: 's1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't-single' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't-single', handoffPath: 'h.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't-single', passed: true, exitCode: 0 } });
    h.exec({ type: 'task.reviewVerdict', payload: { taskId: 't-single', verdict: 'PASS', summary: 'Clean', comments: [] } });

    // Single mode skips MERGING directly to READY_FOR_FINAL_REVIEW
    expect(h.getState().tasks['t-single']?.status).toBe('READY_FOR_FINAL_REVIEW');
    expect(h.getState().runs['r-single']?.status).toBe('READY_FOR_FINAL_REVIEW');

    // Open PR -> PR_OPEN active iterable state
    h.exec({
      type: 'run.openPr',
      payload: { runId: 'r-single', prNumber: 42, prUrl: 'https://github.com/Grey1ng/switchboard/pull/42' },
    });
    expect(h.getState().runs['r-single']?.status).toBe('PR_OPEN');
    expect(h.getState().runs['r-single']?.prNumber).toBe(42);

    // Follow-up patch card allowed while PR_OPEN
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r-single',
        tasks: [{ id: 't-patch', title: 'Fix CI lint', spec: 'Fix lint', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    expect(h.getState().tasks['t-patch']?.status).toBe('DRAFT');

    // PR merged -> Run transitions to DONE + CLEANUP_WORKTREES outbox
    const mergedRes = h.exec({
      type: 'run.updatePrStatus',
      payload: { runId: 'r-single', prStatus: 'MERGED' },
    });
    expect(h.getState().runs['r-single']?.status).toBe('DONE');
    expect(mergedRes.outboxEffects.some((e) => e.type === 'CLEANUP_WORKTREES')).toBe(true);
  });

  it('rejects cyclic DAG dependencies during plan.approve', () => {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p1',
        name: 'Proj',
        repoPath: 'E:\\repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    h.exec({ type: 'run.create', payload: { id: 'r1', projectId: 'p1', title: 'Cycle', goal: '', mode: 'multi' } });
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r1',
        tasks: [
          { id: 'a', title: 'A', spec: '', role: 'WORKER', dependsOn: ['b'], providerId: 'agy' },
          { id: 'b', title: 'B', spec: '', role: 'WORKER', dependsOn: ['a'], providerId: 'agy' },
        ],
      },
    });
    expect(() => h.exec({ type: 'plan.approve', payload: { runId: 'r1' } })).toThrow(CommandRejectedError);
  });

  it('derives roleBindings from minimal project config, enforces availableProviders, supports routingReason/reassignProviderId and autoApprovePlan', () => {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p-auto',
        name: 'Auto Coordinator Project',
        repoPath: 'E:\\repo-auto',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        coordinatorProvider: 'agy',
        availableProviders: ['agy', 'qoderclicn'],
        autoApprovePlan: true,
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });

    const project = h.getState().projects['p-auto']!;
    expect(project.coordinatorProvider).toBe('agy');
    expect(project.availableProviders).toEqual(['agy', 'qoderclicn']);
    expect(project.autoApprovePlan).toBe(true);
    expect(project.roleBindings.COORDINATOR?.providerId).toBe('agy');
    expect(project.roleBindings.WORKER?.providerId).toBe('agy');

    h.exec({ type: 'run.create', payload: { id: 'r-auto', projectId: 'p-auto', title: 'Auto', goal: '', mode: 'multi' } });

    // Reject provider outside availableProviders
    expect(() =>
      h.exec({
        type: 'task.createDraft',
        payload: {
          runId: 'r-auto',
          tasks: [{ id: 't-bad', title: 'Bad CLI', spec: '', role: 'WORKER', dependsOn: [], providerId: 'qodercli' }],
        },
      }),
    ).toThrow(CommandRejectedError);

    // With autoApprovePlan: true, task.createDraft immediately transitions root task -> READY (+ DISPATCH_WORKER) and child -> BLOCKED
    const draftRes = h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r-auto',
        tasks: [
          {
            id: 't1',
            title: 'Root',
            spec: 'Core',
            role: 'WORKER',
            dependsOn: [],
            providerId: 'agy',
            routingReason: '核心底座用 agy',
          },
          {
            id: 't2',
            title: 'Child',
            spec: 'Feature',
            role: 'WORKER',
            dependsOn: ['t1'],
            providerId: 'qoderclicn',
            routingReason: '子功能用 qoderclicn',
          },
        ],
      },
    });

    expect(h.getState().tasks['t1']?.status).toBe('READY');
    expect(h.getState().tasks['t1']?.routingReason).toBe('核心底座用 agy');
    expect(h.getState().tasks['t2']?.status).toBe('BLOCKED');
    expect(draftRes.outboxEffects.some((e) => e.type === 'DISPATCH_WORKER' && e.taskId === 't1')).toBe(true);
    expect(draftRes.outboxEffects.some((e) => e.type === 'DISPATCH_WORKER' && e.taskId === 't2')).toBe(false);

    // Review REQUEST_CHANGES with reassignProviderId updates task.providerId and carries reassignProviderId in DISPATCH_WORKER
    h.exec({ type: 'task.dispatch', payload: { taskId: 't1', sessionId: 's1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't1', handoffPath: 'h1.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't1', passed: true, exitCode: 0 } });

    const rejectRes = h.exec({
      type: 'task.reviewVerdict',
      payload: {
        taskId: 't1',
        verdict: 'REQUEST_CHANGES',
        summary: '改用 qoderclicn 返工',
        comments: [],
        reassignProviderId: 'qoderclicn',
      },
    });
    expect(h.getState().tasks['t1']?.status).toBe('CHANGES_REQUESTED');
    expect(h.getState().tasks['t1']?.providerId).toBe('qoderclicn');
    expect(
      rejectRes.outboxEffects.some(
        (e) =>
          e.type === 'DISPATCH_WORKER' &&
          e.taskId === 't1' &&
          e.reason === 'CHANGES_REQUESTED' &&
          e.reassignProviderId === 'qoderclicn',
      ),
    ).toBe(true);
  });

  it('tracks coordinator turns with monotonic per-run seqNumber, finishTurn validation, and resetSession markers', () => {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p-turn',
        name: 'TurnProj',
        repoPath: 'E:\\turn-proj',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        coordinatorProvider: 'agy',
        coordinatorModel: 'gemini-4-neon',
        coordinatorEffort: 'high',
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    h.exec({
      type: 'run.create',
      payload: { id: 'r-turn-1', projectId: 'p-turn', title: 'Run 1', goal: '', mode: 'single' },
    });
    h.exec({
      type: 'run.create',
      payload: { id: 'r-turn-2', projectId: 'p-turn', title: 'Run 2', goal: '', mode: 'single' },
    });

    h.exec({
      type: 'coordinator.startTurn',
      payload: {
        turnId: 'turn-a',
        runId: 'r-turn-1',
        origin: 'USER',
        userPrompt: '第一轮',
        providerId: 'agy',
        model: 'gemini-4-neon',
        effort: 'high',
      },
    });
    expect(h.getState().coordinatorTurns?.['turn-a']).toMatchObject({
      seqNumber: 1,
      status: 'STREAMING',
      origin: 'USER',
      userPrompt: '第一轮',
    });

    // Reject duplicate turnId or mismatched runId on finishTurn
    expect(() =>
      h.exec({
        type: 'coordinator.startTurn',
        payload: {
          turnId: 'turn-a',
          runId: 'r-turn-1',
          userPrompt: 'dup',
          providerId: 'agy',
        },
      }),
    ).toThrow(CommandRejectedError);

    expect(() =>
      h.exec({
        type: 'coordinator.finishTurn',
        payload: {
          turnId: 'turn-a',
          runId: 'r-turn-2',
          status: 'COMPLETED',
          assistantText: 'wrong run',
          traceItems: [],
        },
      }),
    ).toThrow(CommandRejectedError);

    h.exec({
      type: 'coordinator.finishTurn',
      payload: {
        turnId: 'turn-a',
        runId: 'r-turn-1',
        status: 'COMPLETED',
        assistantText: '第一轮回答',
        traceItems: [],
        stopReason: 'end_turn',
        usageUsed: 500,
        usageSize: 64000,
      },
    });
    expect(h.getState().coordinatorTurns?.['turn-a']).toMatchObject({
      status: 'COMPLETED',
      assistantText: '第一轮回答',
      usageUsed: 500,
      usageSize: 64000,
    });

    // Reset session appends seqNumber=2 SYSTEM_RESET marker
    const resetRes = h.exec({
      type: 'coordinator.resetSession',
      payload: { runId: 'r-turn-1', reason: '开启新对话' },
    });
    expect(resetRes.events).toHaveLength(1);
    const resetTurn = Object.values(h.getState().coordinatorTurns ?? {}).find(
      (t) => t.runId === 'r-turn-1' && t.origin === 'SYSTEM_RESET',
    );
    expect(resetTurn).toMatchObject({
      seqNumber: 2,
      origin: 'SYSTEM_RESET',
      userPrompt: '开启新对话',
      status: 'COMPLETED',
    });

    // Independent run starts its own seqNumber at 1
    h.exec({
      type: 'coordinator.startTurn',
      payload: {
        turnId: 'turn-other',
        runId: 'r-turn-2',
        origin: 'SYSTEM_REVIEW',
        userPrompt: '自动验收任务：T1',
        providerId: 'agy',
      },
    });
    expect(h.getState().coordinatorTurns?.['turn-other']?.seqNumber).toBe(1);
  });

  it('supports task.pause (reversible via task.resumeEscalated), task.updateDependencies (with cycle detection & BLOCKED<->READY sync), CRASH auto-redispatch, and atomic checkpoint.rollback', () => {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p-cp2',
        name: 'CP2',
        repoPath: 'E:\\repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    h.exec({
      type: 'run.create',
      payload: { id: 'r-cp2', projectId: 'p-cp2', title: 'CP2 Run', goal: '', mode: 'multi' },
    });
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r-cp2',
        tasks: [
          { id: 't1', title: 'T1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
          { id: 't2', title: 'T2', spec: '', role: 'WORKER', dependsOn: ['t1'], providerId: 'agy' },
          { id: 't3', title: 'T3', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        ],
      },
    });

    // Cannot pause DRAFT task
    expect(() =>
      h.exec({ type: 'task.pause', payload: { taskId: 't1', reason: 'too early' } }),
    ).toThrow(CommandRejectedError);

    h.exec({ type: 'plan.approve', payload: { runId: 'r-cp2' } });
    expect(h.getState().tasks.t1?.status).toBe('READY');
    expect(h.getState().tasks.t2?.status).toBe('BLOCKED');
    expect(h.getState().tasks.t3?.status).toBe('READY');

    // task.updateDependencies rejects cycles (t1 -> t2 -> t1) and self-dependencies
    expect(() =>
      h.exec({ type: 'task.updateDependencies', payload: { taskId: 't1', dependsOn: ['t2'] } }),
    ).toThrow(CommandRejectedError);
    expect(() =>
      h.exec({ type: 'task.updateDependencies', payload: { taskId: 't1', dependsOn: ['t1'] } }),
    ).toThrow(CommandRejectedError);

    // READY task adding an unintegrated dep transitions READY -> BLOCKED
    h.exec({ type: 'task.updateDependencies', payload: { taskId: 't3', dependsOn: ['t1'] } });
    expect(h.getState().tasks.t3?.status).toBe('BLOCKED');
    expect(h.getState().tasks.t3?.dependsOn).toEqual(['t1']);

    // BLOCKED task removing all unintegrated deps transitions BLOCKED -> READY + DISPATCH_WORKER
    const unlockRes = h.exec({
      type: 'task.updateDependencies',
      payload: { taskId: 't3', dependsOn: [] },
    });
    expect(h.getState().tasks.t3?.status).toBe('READY');
    expect(unlockRes.outboxEffects.some((e) => e.type === 'DISPATCH_WORKER' && e.taskId === 't3')).toBe(
      true,
    );

    // Pause t3 -> PAUSED_ESCALATED + STOP_TASK_SESSION; then resumeEscalated recovers it
    h.exec({ type: 'task.dispatch', payload: { taskId: 't3', sessionId: 's3', worktreePath: 'E:/wt/t3', branchName: 'task/t3' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't3' } });

    // Crash #1 (< maxProcessCrashes=2) emits DISPATCH_WORKER(CRASH_RECOVERY)
    const crash1 = h.exec({
      type: 'task.reportError',
      payload: { taskId: 't3', kind: 'CRASH', message: 'SIGSEGV' },
    });
    expect(h.getState().tasks.t3?.status).toBe('RUNNING');
    expect(h.getState().tasks.t3?.crashCount).toBe(1);
    expect(
      crash1.outboxEffects.some(
        (e) => e.type === 'DISPATCH_WORKER' && e.taskId === 't3' && e.reason === 'CRASH_RECOVERY',
      ),
    ).toBe(true);

    const pauseRes = h.exec({
      type: 'task.pause',
      payload: { taskId: 't3', reason: '协调暂停', pausedBy: 'COORDINATOR' },
    });
    expect(h.getState().tasks.t3?.status).toBe('PAUSED_ESCALATED');
    expect(h.getState().tasks.t3?.escalationReason).toBe('MANUAL_ESCALATION');
    expect(h.getState().tasks.t3?.crashCount).toBe(1);
    expect(pauseRes.outboxEffects.some((e) => e.type === 'STOP_TASK_SESSION' && e.taskId === 't3')).toBe(
      true,
    );

    // Complete t1 -> checkpoint #1 (t1=INTEGRATED, t2=READY)
    h.exec({ type: 'task.dispatch', payload: { taskId: 't1', sessionId: 's1', worktreePath: 'E:/wt/t1', branchName: 'task/t1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't1', handoffPath: 'h/t1.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't1', passed: true, exitCode: 0 } });
    h.exec({ type: 'task.reviewVerdict', payload: { taskId: 't1', verdict: 'PASS', summary: 'ok', comments: [] } });
    h.exec({
      type: 'task.mergeCompleted',
      payload: {
        taskId: 't1',
        outcome: 'INTEGRATED',
        conflictFiles: [],
        commitSha: '1'.repeat(40),
        checkpointRef: 'refs/switchboard/checkpoints/r-cp2/1',
      },
    });
    const cp1 = Object.values(h.getState().checkpoints)[0]!;

    // Complete t2 -> INTEGRATED with branch/worktree/handoff preserved
    h.exec({ type: 'task.dispatch', payload: { taskId: 't2', sessionId: 's2', worktreePath: 'E:/wt/t2', branchName: 'task/t2' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't2' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't2', handoffPath: 'h/t2.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't2', passed: true, exitCode: 0 } });
    h.exec({ type: 'task.reviewVerdict', payload: { taskId: 't2', verdict: 'PASS', summary: 'ok', comments: [] } });
    h.exec({
      type: 'task.mergeCompleted',
      payload: {
        taskId: 't2',
        outcome: 'INTEGRATED',
        conflictFiles: [],
        commitSha: '2'.repeat(40),
        checkpointRef: 'refs/switchboard/checkpoints/r-cp2/2',
      },
    });

    // Resume t3 so it is RUNNING -> checkpoint.rollback MUST be rejected with ACTIVE_TASKS_RUNNING
    h.exec({ type: 'task.resumeEscalated', payload: { taskId: 't3', resetCounters: false } });
    expect(h.getState().tasks.t3?.status).toBe('RUNNING');
    expect(h.getState().tasks.t3?.crashCount).toBe(1);

    const backupCp = {
      id: 'cp-backup',
      projectId: 'p-cp2',
      runId: 'r-cp2',
      seq: 3,
      gitRef: 'refs/switchboard/checkpoints/r-cp2/3',
      commitSha: '2'.repeat(40),
      eventSeq: 99,
      label: 'PRE_ROLLBACK_BACKUP',
      kind: 'PRE_ROLLBACK_BACKUP' as const,
      taskStatuses: { t1: 'INTEGRATED' as const, t2: 'INTEGRATED' as const, t3: 'PAUSED_ESCALATED' as const },
      createdAt: '2026-12-28T00:00:00.000Z',
    };

    try {
      h.exec({
        type: 'checkpoint.rollback',
        payload: { runId: 'r-cp2', targetCheckpointId: cp1.id, backupCheckpoint: backupCp },
      });
      expect.unreachable('should reject rollback while t3 is RUNNING');
    } catch (err) {
      expect(err).toBeInstanceOf(CommandRejectedError);
      expect((err as CommandRejectedError).code).toBe('ACTIVE_TASKS_RUNNING');
    }

    // Quiesce t3 via task.pause -> rollback succeeds, t2 reverts to READY while keeping branch/worktree/handoff!
    h.exec({ type: 'task.pause', payload: { taskId: 't3', reason: 'quiesce' } });
    const rbRes = h.exec({
      type: 'checkpoint.rollback',
      payload: { runId: 'r-cp2', targetCheckpointId: cp1.id, backupCheckpoint: backupCp, reason: 'rollback test' },
    });
    expect(rbRes.events.some((e) => e.type === 'checkpoint.rolledBack')).toBe(true);
    expect(h.getState().tasks.t1?.status).toBe('INTEGRATED');
    expect(h.getState().tasks.t2?.status).toBe('READY');
    expect(h.getState().tasks.t2?.branchName).toBe('task/t2');
    expect(h.getState().tasks.t2?.worktreePath).toBe('E:/wt/t2');
    expect(h.getState().tasks.t2?.handoffPath).toBe('h/t2.md');
    expect(h.getState().checkpoints['cp-backup']?.kind).toBe('PRE_ROLLBACK_BACKUP');
  });
});

describe('CP-3 diffComment.remove / dispatch 与 project.updateMemorySync 状态机', () => {
  function setupProject() {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p1',
        name: 'CP3',
        repoPath: 'E:/repo-cp3',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    h.exec({
      type: 'run.create',
      payload: { id: 'r1', projectId: 'p1', title: 'R1', goal: '', mode: 'multi' },
    });
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r1',
        tasks: [
          { id: 't1', title: '主任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
        ],
      },
    });
    return h;
  }

  function addComment(h: ReturnType<typeof createHarness>, id: string, taskId = 't1', runId = 'r1') {
    h.exec({
      type: 'diffComment.add',
      payload: {
        id,
        runId,
        taskId,
        filePath: 'src/a.ts',
        startLine: 1,
        endLine: 2,
        side: 'NEW',
        body: `批注 ${id}`,
      },
    });
  }

  function advanceT1(h: ReturnType<typeof createHarness>) {
    h.exec({ type: 'task.dispatch', payload: { taskId: 't1', sessionId: 's1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't1', handoffPath: 'h/t1.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't1', passed: true, exitCode: 0 } });
    h.exec({ type: 'task.reviewVerdict', payload: { taskId: 't1', verdict: 'PASS', summary: 'ok', comments: [] } });
    h.exec({ type: 'task.mergeCompleted', payload: { taskId: 't1', outcome: 'INTEGRATED', conflictFiles: [] } });
  }

  function expectCode(fn: () => unknown, code: string) {
    try {
      fn();
      expect.unreachable(`expected CommandRejectedError ${code}`);
    } catch (err) {
      expect(err).toBeInstanceOf(CommandRejectedError);
      expect((err as CommandRejectedError).code).toBe(code);
    }
  }

  it('diffComment.remove 仅删 DRAFT、拒绝已派发批注与越界归属', () => {
    const h = setupProject();
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r1',
        tasks: [{ id: 't-other', title: '另一任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    addComment(h, 'c-draft');
    expect(h.getState().diffComments['c-draft']?.status).toBe('DRAFT');
    expectCode(
      () => h.exec({ type: 'diffComment.remove', payload: { runId: 'r1', taskId: 't-other', commentId: 'c-draft' } }),
      'COMMENT_TASK_MISMATCH',
    );
    const rm = h.exec({ type: 'diffComment.remove', payload: { runId: 'r1', taskId: 't1', commentId: 'c-draft' } });
    expect(rm.events.some((e) => e.type === 'diffComment.removed')).toBe(true);
    expect(h.getState().diffComments['c-draft']).toBeUndefined();

    h.exec({ type: 'plan.approve', payload: { runId: 'r1' } });
    addComment(h, 'c-sent');
    h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r1', taskId: 't1', commentIds: ['c-sent'] } });
    expectCode(
      () => h.exec({ type: 'diffComment.remove', payload: { runId: 'r1', taskId: 't1', commentId: 'c-sent' } }),
      'COMMENT_ALREADY_DISPATCHED',
    );
  });

  it('diffComment.dispatch 校验状态与重复派发，INTEGRATED+READY_FOR_FINAL_REVIEW 重开且不增 reviewRejectCount', () => {
    const h = setupProject();
    addComment(h, 'c1');
    // DRAFT -> INVALID_TASK_STATE
    expectCode(
      () => h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r1', taskId: 't1', commentIds: ['c1'] } }),
      'INVALID_TASK_STATE',
    );
    // task.runId mismatch
    h.exec({ type: 'run.create', payload: { id: 'r2', projectId: 'p1', title: 'R2', goal: '', mode: 'single' } });
    expectCode(
      () => h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r2', taskId: 't1', commentIds: ['c1'] } }),
      'TASK_RUN_MISMATCH',
    );
    expectCode(
      () => h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r1', taskId: 't1', commentIds: ['missing'] } }),
      'COMMENT_NOT_FOUND',
    );

    h.exec({ type: 'plan.approve', payload: { runId: 'r1' } });
    // BLOCKED task in separate run -> INVALID_TASK_STATE (does not affect r1 task set)
    h.exec({ type: 'run.create', payload: { id: 'r-blk', projectId: 'p1', title: 'RB', goal: '', mode: 'single' } });
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r-blk',
        tasks: [
          { id: 'b1', title: 'B1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' },
          { id: 'b2', title: 'B2', spec: '', role: 'WORKER', dependsOn: ['b1'], providerId: 'agy' },
        ],
      },
    });
    h.exec({ type: 'plan.approve', payload: { runId: 'r-blk' } });
    expect(h.getState().tasks['b2']?.status).toBe('BLOCKED');
    addComment(h, 'c-blocked', 'b2', 'r-blk');
    expectCode(
      () => h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r-blk', taskId: 'b2', commentIds: ['c-blocked'] } }),
      'INVALID_TASK_STATE',
    );

    // RUNNING stays RUNNING
    h.exec({ type: 'task.dispatch', payload: { taskId: 't1', sessionId: 's1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });
    h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r1', taskId: 't1', commentIds: ['c1'] } });
    expect(h.getState().tasks['t1']?.status).toBe('RUNNING');
    // re-dispatch already dispatched -> COMMENT_ALREADY_DISPATCHED
    expectCode(
      () => h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r1', taskId: 't1', commentIds: ['c1'] } }),
      'COMMENT_ALREADY_DISPATCHED',
    );

    // Finish handoff and merge to INTEGRATED -> Run READY_FOR_FINAL_REVIEW
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 't1', handoffPath: 'h/t1.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 't1', passed: true, exitCode: 0 } });
    h.exec({ type: 'task.reviewVerdict', payload: { taskId: 't1', verdict: 'PASS', summary: 'ok', comments: [] } });
    h.exec({ type: 'task.mergeCompleted', payload: { taskId: 't1', outcome: 'INTEGRATED', conflictFiles: [] } });
    expect(h.getState().tasks['t1']?.status).toBe('INTEGRATED');
    expect(h.getState().runs['r1']?.status).toBe('READY_FOR_FINAL_REVIEW');
    expect(h.getState().tasks['t1']?.reviewRejectCount).toBe(0);

    addComment(h, 'c-reopen-1');
    addComment(h, 'c-reopen-2');
    const res = h.exec({
      type: 'diffComment.dispatch',
      payload: { runId: 'r1', taskId: 't1', commentIds: ['c-reopen-2', 'c-reopen-1', 'c-reopen-1'] },
    });
    expect(h.getState().tasks['t1']?.status).toBe('CHANGES_REQUESTED');
    expect(h.getState().runs['r1']?.status).toBe('ACTIVE');
    expect(h.getState().tasks['t1']?.reviewRejectCount).toBe(0);
    expect(h.getState().diffComments['c-reopen-1']?.status).toBe('DISPATCHED');
    const effect = res.outboxEffects.find((e) => e.type === 'DISPATCH_DIFF_COMMENTS');
    expect(effect).toMatchObject({ taskId: 't1', commentIds: ['c-reopen-2', 'c-reopen-1'] });
    expect(res.outboxEffects.some((e) => e.type === 'DISPATCH_WORKER')).toBe(false);
  });

  it('diffComment.dispatch 支持 PAUSED_ESCALATED -> CHANGES_REQUESTED 与 CANCELLED 拒绝、project.updateMemorySync 生效', () => {
    const h = setupProject();
    h.exec({ type: 'plan.approve', payload: { runId: 'r1' } });
    h.exec({ type: 'task.dispatch', payload: { taskId: 't1', sessionId: 's1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 't1' } });
    h.exec({ type: 'task.pause', payload: { taskId: 't1', reason: '熔断', pausedBy: 'COORDINATOR' } });
    expect(h.getState().tasks['t1']?.status).toBe('PAUSED_ESCALATED');
    addComment(h, 'c-pause');
    h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r1', taskId: 't1', commentIds: ['c-pause'] } });
    expect(h.getState().tasks['t1']?.status).toBe('CHANGES_REQUESTED');

    // Separate task for CANCELLED via new run
    h.exec({ type: 'run.create', payload: { id: 'r3', projectId: 'p1', title: 'R3', goal: '', mode: 'single' } });
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r3',
        tasks: [{ id: 't-cancel', title: 'T', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    h.exec({ type: 'task.cancel', payload: { taskId: 't-cancel', reason: '取消' } });
    expect(h.getState().tasks['t-cancel']?.status).toBe('CANCELLED');
    addComment(h, 'c-cancel', 't-cancel', 'r3');
    expectCode(
      () => h.exec({ type: 'diffComment.dispatch', payload: { runId: 'r3', taskId: 't-cancel', commentIds: ['c-cancel'] } }),
      'INVALID_TASK_STATE',
    );

    expect(h.getState().projects['p1']?.syncMemoryToRepo).toBe(false);
    const ev = h.exec({ type: 'project.updateMemorySync', payload: { projectId: 'p1', syncMemoryToRepo: true } });
    expect(ev.events.some((e) => e.type === 'project.memorySyncUpdated')).toBe(true);
    expect(h.getState().projects['p1']?.syncMemoryToRepo).toBe(true);
    void advanceT1;
  });
});

describe('TASK-007A CP-4 integration settings and PR/merge transitions', () => {
  function setupProject() {
    const h = createHarness();
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p-cp4',
        name: 'CP4',
        repoPath: 'E:\\repo-cp4',
        defaultBaseBranch: 'main',
        verifyCommands: ['pnpm test'],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    return h;
  }

  it('project.updateIntegrations 支持设置、null 与空串清空、autoWritebackLinear 开关与不存在的项目拒绝', () => {
    const h = setupProject();
    const res = h.exec({
      type: 'project.updateIntegrations',
      payload: {
        projectId: 'p-cp4',
        githubRepo: '  acme/demo  ',
        linearTeamId: 'team-123',
        autoWritebackLinear: true,
      },
    });
    expect(res.events.some((e) => e.type === 'project.integrationsUpdated')).toBe(true);
    expect(h.getState().projects['p-cp4']?.githubRepo).toBe('acme/demo');
    expect(h.getState().projects['p-cp4']?.linearTeamId).toBe('team-123');
    expect(h.getState().projects['p-cp4']?.autoWritebackLinear).toBe(true);

    h.exec({
      type: 'project.updateIntegrations',
      payload: { projectId: 'p-cp4', githubRepo: null, linearTeamId: '', autoWritebackLinear: false },
    });
    expect(h.getState().projects['p-cp4']?.githubRepo).toBeUndefined();
    expect(h.getState().projects['p-cp4']?.linearTeamId).toBeUndefined();
    expect(h.getState().projects['p-cp4']?.autoWritebackLinear).toBe(false);

    expect(() =>
      h.exec({
        type: 'project.updateIntegrations',
        payload: { projectId: 'missing', githubRepo: 'acme/x' },
      }),
    ).toThrow(CommandRejectedError);
  });

  it('单卡模式 run.openPr -> updatePrStatus -> MERGED 自动 DONE 并派发 CLEANUP_WORKTREES，非 PR_OPEN 更新被拒绝', () => {
    const h = setupProject();
    h.exec({ type: 'run.create', payload: { id: 'r-single', projectId: 'p-cp4', title: 'Single', goal: 'g', mode: 'single' } });
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r-single',
        tasks: [{ id: 'ts-1', title: '单卡任务', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    h.exec({ type: 'plan.approve', payload: { runId: 'r-single' } });
    h.exec({ type: 'task.dispatch', payload: { taskId: 'ts-1', sessionId: 's1', branchName: 'task/ts-1' } });
    h.exec({ type: 'task.markRunning', payload: { taskId: 'ts-1' } });
    h.exec({ type: 'task.submitHandoff', payload: { taskId: 'ts-1', handoffPath: 'handoffs/ts-1.md' } });
    h.exec({ type: 'task.verificationCompleted', payload: { taskId: 'ts-1', passed: true, exitCode: 0 } });
    h.exec({ type: 'task.reviewVerdict', payload: { taskId: 'ts-1', verdict: 'PASS', summary: 'ok', comments: [] } });
    expect(h.getState().runs['r-single']?.status).toBe('READY_FOR_FINAL_REVIEW');
    expect(h.getState().tasks['ts-1']?.status).toBe('READY_FOR_FINAL_REVIEW');

    expect(() =>
      h.exec({ type: 'run.updatePrStatus', payload: { runId: 'r-single', prStatus: 'CHECKS_PENDING' } }),
    ).toThrow(CommandRejectedError);

    h.exec({ type: 'run.openPr', payload: { runId: 'r-single', prNumber: 7, prUrl: 'https://github.com/a/b/pull/7' } });
    expect(h.getState().runs['r-single']?.status).toBe('PR_OPEN');
    expect(h.getState().runs['r-single']?.prStatus).toBe('OPEN');

    h.exec({ type: 'run.updatePrStatus', payload: { runId: 'r-single', prStatus: 'CHECKS_PENDING' } });
    h.exec({ type: 'run.updatePrStatus', payload: { runId: 'r-single', prStatus: 'CHECKS_FAILING' } });
    expect(h.getState().runs['r-single']?.status).toBe('PR_OPEN');
    expect(h.getState().runs['r-single']?.prStatus).toBe('CHECKS_FAILING');

    const merged = h.exec({ type: 'run.updatePrStatus', payload: { runId: 'r-single', prStatus: 'MERGED' } });
    expect(h.getState().runs['r-single']?.status).toBe('DONE');
    expect(h.getState().runs['r-single']?.prStatus).toBe('MERGED');
    expect(merged.outboxEffects.some((e) => e.type === 'CLEANUP_WORKTREES' && e.runId === 'r-single')).toBe(true);
  });

  it('多卡模式 PR_OPEN 追加修补卡保持 PR_OPEN，且 run.mergeLocal 可从 PR_OPEN -> MERGED -> DONE', () => {
    const h = setupProject();
    h.exec({ type: 'run.create', payload: { id: 'r-multi', projectId: 'p-cp4', title: 'Multi', goal: 'g', mode: 'multi' } });
    const advance = (taskId: string) => {
      h.exec({ type: 'task.dispatch', payload: { taskId, sessionId: `s-${taskId}` } });
      h.exec({ type: 'task.markRunning', payload: { taskId } });
      h.exec({ type: 'task.submitHandoff', payload: { taskId, handoffPath: `handoffs/${taskId}.md` } });
      h.exec({ type: 'task.verificationCompleted', payload: { taskId, passed: true, exitCode: 0 } });
      h.exec({ type: 'task.reviewVerdict', payload: { taskId, verdict: 'PASS', summary: 'ok', comments: [] } });
      h.exec({ type: 'task.mergeCompleted', payload: { taskId, outcome: 'INTEGRATED', conflictFiles: [] } });
    };
    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r-multi',
        tasks: [{ id: 'tm-1', title: 'T1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    h.exec({ type: 'plan.approve', payload: { runId: 'r-multi' } });
    advance('tm-1');
    expect(h.getState().runs['r-multi']?.status).toBe('READY_FOR_FINAL_REVIEW');

    h.exec({ type: 'run.openPr', payload: { runId: 'r-multi', prNumber: 9, prUrl: 'https://github.com/a/b/pull/9' } });
    expect(h.getState().runs['r-multi']?.status).toBe('PR_OPEN');

    h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r-multi',
        tasks: [{ id: 'tm-2', title: 'PR修补', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
      },
    });
    h.exec({ type: 'plan.approve', payload: { runId: 'r-multi' } });
    advance('tm-2');
    expect(h.getState().tasks['tm-2']?.status).toBe('INTEGRATED');
    expect(h.getState().runs['r-multi']?.status).toBe('PR_OPEN');

    const localMerge = h.exec({ type: 'run.mergeLocal', payload: { runId: 'r-multi' } });
    expect(h.getState().runs['r-multi']?.status).toBe('MERGED');
    expect(localMerge.events.some((e) => e.type === 'run.statusChanged' && e.payload.toStatus === 'MERGED' && e.payload.fromStatus === 'PR_OPEN')).toBe(true);

    const complete = h.exec({ type: 'run.complete', payload: { runId: 'r-multi' } });
    expect(h.getState().runs['r-multi']?.status).toBe('DONE');
    expect(complete.outboxEffects.some((e) => e.type === 'CLEANUP_WORKTREES' && e.runId === 'r-multi')).toBe(true);
  });
});

describe('TASK-013 项目与对话归档/删除状态机', () => {
  const ts = '2026-12-28T10:00:00.000Z';
  const ctx = { now: ts, nextId: (() => { let n = 0; return () => `arch-id-${++n}`; })() };

  function seedState(): OrchestratorState {
    let state = createEmptyState();
    const seedCmds: ClientCommand[] = [
      {
        type: 'project.create',
        payload: {
          id: 'p1', name: '业务仓库', repoPath: 'E:\\biz-repo', defaultBaseBranch: 'main',
          verifyCommands: [], roleBindings: {}, syncMemoryToRepo: false, permissionMode: 'GRADED',
          commandWhitelist: [], maxReviewRejects: 2, maxConsecutiveErrors: 3, maxProcessCrashes: 2,
          silentTimeoutMinutes: 10, maxClarificationRounds: 3,
        },
      },
      { type: 'run.create', payload: { id: 'r1', projectId: 'p1', title: '对话1', goal: '', mode: 'multi' } },
      { type: 'run.create', payload: { id: 'r2', projectId: 'p1', title: '对话2', goal: '', mode: 'multi' } },
      {
        type: 'task.createDraft',
        payload: {
          runId: 'r1',
          tasks: [{ id: 't1', title: 'T1', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
        },
      },
      {
        type: 'task.createDraft',
        payload: {
          runId: 'r2',
          tasks: [{ id: 't2', title: 'T2', spec: '', role: 'WORKER', dependsOn: [], providerId: 'agy' }],
        },
      },
    ];
    let seq = 0;
    for (const cmd of seedCmds) {
      const res = reduceCommand(state, cmd, ctx);
      for (const evt of res.events) {
        state = applyEvent(state, { ...evt, seq: ++seq } as ServerEvent);
      }
    }
    state.runs['r1'] = { ...state.runs['r1']!, status: 'DONE' };
    return state;
  }

  it('归档/取消归档保留原 status 与正交字段，取消归档删除 archivedAt', () => {
    let state = seedState();
    const archived = reduceCommand(state, { type: 'run.archive', payload: { runId: 'r1', archived: true } }, ctx);
    state = applyEvent(state, { ...archived.events[0]!, seq: 10 } as ServerEvent);
    expect(state.runs['r1']?.archivedAt).toBe(ts);
    expect(state.runs['r1']?.status).toBe('DONE');

    const restored = reduceCommand(state, { type: 'run.archive', payload: { runId: 'r1', archived: false } }, ctx);
    state = applyEvent(state, { ...restored.events[0]!, seq: 11 } as ServerEvent);
    expect(state.runs['r1'] && 'archivedAt' in state.runs['r1']!).toBe(false);
    expect(state.runs['r1']?.status).toBe('DONE');

    const projArchived = reduceCommand(state, { type: 'project.archive', payload: { projectId: 'p1', archived: true } }, ctx);
    state = applyEvent(state, { ...projArchived.events[0]!, seq: 12 } as ServerEvent);
    expect(state.projects['p1']?.archivedAt).toBe(ts);

    const projRestored = reduceCommand(state, { type: 'project.archive', payload: { projectId: 'p1', archived: false } }, ctx);
    state = applyEvent(state, { ...projRestored.events[0]!, seq: 13 } as ServerEvent);
    expect(state.projects['p1'] && 'archivedAt' in state.projects['p1']!).toBe(false);
  });

  it('6 种活跃执行任务状态阻止项目与对话归档并抛中文 CommandRejectedError，非活跃状态可归档', () => {
    const blocking = ['DISPATCHED', 'RUNNING', 'VERIFYING', 'IN_REVIEW', 'MERGING', 'CONFLICT_RESOLVING'] as const;
    for (const status of blocking) {
      const base = seedState();
      const state: OrchestratorState = {
        ...base,
        tasks: { ...base.tasks, t1: { ...base.tasks['t1']!, status } },
      };
      for (const cmd of [
        { type: 'project.archive', payload: { projectId: 'p1', archived: true } } as ClientCommand,
        { type: 'run.archive', payload: { runId: 'r1', archived: true } } as ClientCommand,
      ]) {
        let caught: unknown;
        try {
          reduceCommand(state, cmd, ctx);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(CommandRejectedError);
        expect((caught as CommandRejectedError).code).toBe('ACTIVE_TASKS_RUNNING');
        expect((caught as Error).message).toMatch(/存在进行中的任务，请先等待完成或暂停后再归档/);
      }
      // 不同 Run 的任务不阻塞兄弟 Run 归档
      if (status) {
        const siblingOk = reduceCommand(state, { type: 'run.archive', payload: { runId: 'r2', archived: true } }, ctx);
        expect(siblingOk.events[0]?.type).toBe('run.archived');
      }
    }

    for (const status of ['DRAFT', 'READY', 'AWAITING_APPROVAL', 'CHANGES_REQUESTED', 'PAUSED_ESCALATED', 'CANCELLED'] as const) {
      const base = seedState();
      const state: OrchestratorState = {
        ...base,
        tasks: { ...base.tasks, t1: { ...base.tasks['t1']!, status } },
      };
      expect(reduceCommand(state, { type: 'project.archive', payload: { projectId: 'p1', archived: true } }, ctx).events[0]?.type).toBe('project.archived');
    }

    // 不存在的项目/对话拒绝
    expect(() => reduceCommand(seedState(), { type: 'project.archive', payload: { projectId: 'nope', archived: true } }, ctx)).toThrow(CommandRejectedError);
    expect(() => reduceCommand(seedState(), { type: 'run.archive', payload: { runId: 'nope', archived: true } }, ctx)).toThrow(CommandRejectedError);
    expect(() => reduceCommand(seedState(), { type: 'run.delete', payload: { runId: 'nope' } }, ctx)).toThrow(CommandRejectedError);
    expect(() => reduceCommand(seedState(), { type: 'project.delete', payload: { projectId: 'nope' } }, ctx)).toThrow(CommandRejectedError);
  });

  it('run.delete / project.delete 收集准确子集合并级联清理全部关联投影', () => {
    let state = seedState();
    state = {
      ...state,
      reviewCycles: { rc1: { id: 'rc1', projectId: 'p1', runId: 'r1', taskId: 't1', cycleNumber: 1, comments: [], createdAt: ts }, rc2: { id: 'rc2', projectId: 'p1', runId: 'r2', taskId: 't2', cycleNumber: 1, comments: [], createdAt: ts } },
      diffComments: { dc1: { id: 'dc1', projectId: 'p1', runId: 'r1', taskId: 't1' } as never },
      checkpoints: { cp1: { id: 'cp1', projectId: 'p1', runId: 'r1' } as never },
      coordinatorTurns: { ct1: { id: 'ct1', projectId: 'p1', runId: 'r1' } as never },
      sharedMemories: { m1: { projectId: 'p1' } as never },
    };

    const runDel = reduceCommand(state, { type: 'run.delete', payload: { runId: 'r1' } }, ctx);
    expect(runDel.events[0]?.type).toBe('run.deleted');
    expect((runDel.events[0] as Extract<ServerEvent, { type: 'run.deleted' }>).payload.deletedTaskIds).toEqual(['t1']);
    state = applyEvent(state, { ...runDel.events[0]!, seq: 20 } as ServerEvent);
    expect(state.runs['r1']).toBeUndefined();
    expect(state.tasks['t1']).toBeUndefined();
    expect(state.reviewCycles['rc1']).toBeUndefined();
    expect(state.diffComments['dc1']).toBeUndefined();
    expect(state.checkpoints['cp1']).toBeUndefined();
    expect(state.coordinatorTurns?.['ct1']).toBeUndefined();
    expect(state.runs['r2']).toBeDefined();
    expect(state.reviewCycles['rc2']).toBeDefined();

    const projDel = reduceCommand(state, { type: 'project.delete', payload: { projectId: 'p1', deleteSharedMemory: true } }, ctx);
    const payload = (projDel.events[0] as Extract<ServerEvent, { type: 'project.deleted' }>).payload;
    expect(payload.deletedRunIds.sort()).toEqual(['r2']);
    expect(payload.deletedTaskIds).toEqual(['t2']);
    state = applyEvent(state, { ...projDel.events[0]!, seq: 21 } as ServerEvent);
    expect(state.projects['p1']).toBeUndefined();
    expect(state.runs['r2']).toBeUndefined();
    expect(state.tasks['t2']).toBeUndefined();
    expect(state.reviewCycles['rc2']).toBeUndefined();
    expect(state.sharedMemories['m1']).toBeUndefined();
  });
});

function expectRejectedCode(fn: () => unknown, expectedCode: string): CommandRejectedError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CommandRejectedError);
    expect((err as CommandRejectedError).code).toBe(expectedCode);
    return err as CommandRejectedError;
  }
  throw new Error(`Expected CommandRejectedError(${expectedCode}), but succeeded`);
}

describe('TASK-015 模型协作策略状态机、动态解析与安全删除守卫', () => {
  it('supports strategy CRUD, single-default invariant, and auto-promotes fallback default on delete', () => {
    const h = createHarness();

    // First strategy automatically becomes default even when isDefault is omitted
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-1',
        name: '默认多引擎协作',
        coordinatorProvider: 'agy',
        coordinatorModel: 'gemini-4-neon',
        coordinatorEffort: 'high',
        availableProviders: ['qoderclicn'], // coordinatorProvider 'agy' must be auto-included
      },
    });
    expect(h.getState().strategies['strat-1']?.isDefault).toBe(true);
    expect(h.getState().strategies['strat-1']?.availableProviders).toEqual(['agy', 'qoderclicn']);

    // Second strategy with isDefault: true clears default on first
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-2',
        name: '极速省钱方案',
        coordinatorProvider: 'qoderclicn',
        coordinatorModel: 'kmodel',
        coordinatorEffort: 'medium',
        availableProviders: ['qoderclicn', 'workbuddy'],
        isDefault: true,
      },
    });
    expect(h.getState().strategies['strat-1']?.isDefault).toBe(false);
    expect(h.getState().strategies['strat-2']?.isDefault).toBe(true);

    // Third strategy non-default
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-3',
        name: '高难攻关方案',
        coordinatorProvider: 'agy',
        availableProviders: ['agy', 'doubao'],
      },
    });
    expect(h.getState().strategies['strat-3']?.isDefault).toBe(false);

    // Update strategy including explicit null clears for coordinatorModel / coordinatorEffort
    h.exec({
      type: 'strategy.update',
      payload: {
        strategyId: 'strat-2',
        name: '极速省钱方案 V2',
        coordinatorModel: null,
        coordinatorEffort: null,
        permissionMode: 'SUPERVISED',
        autoApprovePlan: true,
      },
    });
    expect(h.getState().strategies['strat-2']?.name).toBe('极速省钱方案 V2');
    expect(h.getState().strategies['strat-2']?.coordinatorModel).toBeUndefined();
    expect(h.getState().strategies['strat-2']?.coordinatorEffort).toBeUndefined();
    expect(h.getState().strategies['strat-2']?.permissionMode).toBe('SUPERVISED');
    expect(h.getState().strategies['strat-2']?.autoApprovePlan).toBe(true);

    // setDefault switches single default cleanly
    h.exec({ type: 'strategy.setDefault', payload: { strategyId: 'strat-3' } });
    expect(h.getState().strategies['strat-1']?.isDefault).toBe(false);
    expect(h.getState().strategies['strat-2']?.isDefault).toBe(false);
    expect(h.getState().strategies['strat-3']?.isDefault).toBe(true);

    // Deleting current default auto-promotes earliest remaining strategy (strat-1)
    const delRes = h.exec({ type: 'strategy.delete', payload: { strategyId: 'strat-3' } });
    expect(delRes.events[0]?.type).toBe('strategy.deleted');
    expect(h.getState().strategies['strat-3']).toBeUndefined();
    expect(h.getState().strategies['strat-1']?.isDefault).toBe(true);
    expect(h.getState().strategies['strat-2']?.isDefault).toBe(false);
  });

  it('blocks deleting strategy referenced by active or archived projects (STRATEGY_IN_USE) and blocks deleting last strategy (CANNOT_DELETE_LAST_STRATEGY)', () => {
    const h = createHarness();
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-a',
        name: '策略 A',
        coordinatorProvider: 'agy',
        availableProviders: ['agy', 'qoderclicn'],
      },
    });

    // Only 1 strategy -> CANNOT_DELETE_LAST_STRATEGY
    expectRejectedCode(
      () => h.exec({ type: 'strategy.delete', payload: { strategyId: 'strat-a' } }),
      'CANNOT_DELETE_LAST_STRATEGY',
    );

    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-b',
        name: '策略 B',
        coordinatorProvider: 'qoderclicn',
        availableProviders: ['qoderclicn'],
      },
    });

    // Bind active project to strat-a
    h.exec({
      type: 'project.create',
      payload: {
        id: 'proj-active',
        name: '活跃项目',
        repoPath: 'E:\\active-repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        strategyId: 'strat-a',
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });

    const activeErr = expectRejectedCode(
      () => h.exec({ type: 'strategy.delete', payload: { strategyId: 'strat-a' } }),
      'STRATEGY_IN_USE',
    );
    expect(activeErr.message).toContain('活跃 1 个');
    expect(activeErr.message).toContain('活跃项目');

    // Archive the project -> still MUST block deletion with archived count
    h.exec({ type: 'project.archive', payload: { projectId: 'proj-active', archived: true } });
    const archivedErr = expectRejectedCode(
      () => h.exec({ type: 'strategy.delete', payload: { strategyId: 'strat-a' } }),
      'STRATEGY_IN_USE',
    );
    expect(archivedErr.message).toContain('活跃 0 个');
    expect(archivedErr.message).toContain('已归档 1 个');
    expect(archivedErr.message).toContain('活跃项目');

    // Rebind project to strat-b -> now strat-a can be deleted cleanly
    h.exec({
      type: 'project.updateConfig',
      payload: { projectId: 'proj-active', strategyId: 'strat-b' },
    });
    h.exec({ type: 'strategy.delete', payload: { strategyId: 'strat-a' } });
    expect(h.getState().strategies['strat-a']).toBeUndefined();
    expect(h.getState().strategies['strat-b']?.isDefault).toBe(true);

    // Deleting unknown strategy -> STRATEGY_NOT_FOUND
    expectRejectedCode(
      () => h.exec({ type: 'strategy.delete', payload: { strategyId: 'missing' } }),
      'STRATEGY_NOT_FOUND',
    );
  });

  it('rejects client-bridge provider as strategy coordinatorProvider and strips client-bridge keys from allowedModelsByProvider', () => {
    const h = createHarness();
    expectRejectedCode(
      () =>
        h.exec({
          type: 'strategy.create',
          payload: {
            id: 'strat-trae',
            name: '非法 TRAE 总控',
            coordinatorProvider: 'trae',
            availableProviders: ['trae', 'agy'],
          },
        }),
      'INVALID_COORDINATOR_PROVIDER',
    );

    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-clean',
        name: '含桥接引擎策略',
        coordinatorProvider: 'agy',
        availableProviders: ['agy', 'trae', 'qoderclicn', 'agy'],
        allowedModelsByProvider: {
          agy: ['gemini-4-neon', '  ', 'gemini-4-neon', 'gemini-helium'],
          trae: ['trae-desktop-default'],
        },
      },
    });

    const created = h.getState().strategies['strat-clean']!;
    expect(created.availableProviders).toEqual(['agy', 'trae', 'qoderclicn']);
    expect(created.allowedModelsByProvider).toEqual({
      agy: ['gemini-4-neon', 'gemini-helium'],
    });
    expect(created.allowedModelsByProvider?.trae).toBeUndefined();

    // Update cannot switch coordinatorProvider to trae
    expectRejectedCode(
      () =>
        h.exec({
          type: 'strategy.update',
          payload: {
            strategyId: 'strat-clean',
            coordinatorProvider: 'trae',
          },
        }),
      'INVALID_COORDINATOR_PROVIDER',
    );
  });

  it('resolves project policy dynamically when bound strategy updates without mutating existing run coordinatorModel/Effort', () => {
    const h = createHarness();
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-dyn',
        name: '动态联调策略',
        coordinatorProvider: 'agy',
        coordinatorModel: 'gemini-4-neon',
        coordinatorEffort: 'high',
        availableProviders: ['agy', 'qoderclicn'],
        allowedModelsByProvider: {
          agy: ['gemini-4-neon'],
          qoderclicn: ['kmodel'],
        },
        permissionMode: 'GRADED',
        autoApprovePlan: false,
      },
    });

    h.exec({
      type: 'project.create',
      payload: {
        id: 'p-dyn',
        name: '动态绑定项目',
        repoPath: 'E:\\dyn-repo',
        defaultBaseBranch: 'main',
        verifyCommands: ['pnpm test'],
        strategyId: 'strat-dyn',
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });

    // Run 1 inherits initial coordinatorModel/Effort
    h.exec({
      type: 'run.create',
      payload: { id: 'r1', projectId: 'p-dyn', title: 'Run 1', goal: '', mode: 'multi' },
    });
    expect(h.getState().runs['r1']?.coordinatorModel).toBe('gemini-4-neon');
    expect(h.getState().runs['r1']?.coordinatorEffort).toBe('high');

    // Before strategy update, workbuddy is not allowed
    expectRejectedCode(
      () =>
        h.exec({
          type: 'task.createDraft',
          payload: {
            runId: 'r1',
            tasks: [
              { id: 't-wb', title: 'WB', spec: '', role: 'WORKER', dependsOn: [], providerId: 'workbuddy' },
            ],
          },
        }),
      'PROVIDER_NOT_AVAILABLE',
    );

    // Update strategy: new coordinator model/effort, allow workbuddy, restrict qoderclicn to qmodel, enable autoApprovePlan
    h.exec({
      type: 'strategy.update',
      payload: {
        strategyId: 'strat-dyn',
        coordinatorModel: 'gemini-4-carbon',
        coordinatorEffort: 'xhigh',
        availableProviders: ['agy', 'qoderclicn', 'workbuddy'],
        allowedModelsByProvider: {
          agy: ['gemini-4-carbon'],
          qoderclicn: ['qmodel'],
        },
        permissionMode: 'SUPERVISED',
        autoApprovePlan: true,
      },
    });

    // Existing Run 1 MUST keep its original coordinatorModel / coordinatorEffort
    expect(h.getState().runs['r1']?.coordinatorModel).toBe('gemini-4-neon');
    expect(h.getState().runs['r1']?.coordinatorEffort).toBe('high');

    // Existing Run 1 immediately obeys updated availableProviders, allowedModelsByProvider, and autoApprovePlan!
    expectRejectedCode(
      () =>
        h.exec({
          type: 'task.createDraft',
          payload: {
            runId: 'r1',
            tasks: [
              {
                id: 't-bad-model',
                title: 'Old model blocked',
                spec: '',
                role: 'WORKER',
                dependsOn: [],
                providerId: 'qoderclicn',
                model: 'kmodel',
              },
            ],
          },
        }),
      'MODEL_NOT_ALLOWED',
    );

    const draftRes = h.exec({
      type: 'task.createDraft',
      payload: {
        runId: 'r1',
        tasks: [
          {
            id: 't-auto',
            title: 'Auto approved WB task',
            spec: '',
            role: 'WORKER',
            dependsOn: [],
            providerId: 'workbuddy',
          },
        ],
      },
    });
    expect(h.getState().tasks['t-auto']?.status).toBe('READY');
    expect(draftRes.outboxEffects.some((e) => e.type === 'DISPATCH_WORKER' && e.taskId === 't-auto')).toBe(
      true,
    );

    // New Run 2 inherits the updated strategy coordinatorModel / coordinatorEffort
    h.exec({
      type: 'run.create',
      payload: { id: 'r2', projectId: 'p-dyn', title: 'Run 2', goal: '', mode: 'multi' },
    });
    expect(h.getState().runs['r2']?.coordinatorModel).toBe('gemini-4-carbon');
    expect(h.getState().runs['r2']?.coordinatorEffort).toBe('xhigh');
  });

  it('project.updateConfig rebinds strategyId, unbinds with null, and updates verifyCommands cleanly', () => {
    const h = createHarness();
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-1',
        name: '策略 1',
        coordinatorProvider: 'agy',
        availableProviders: ['agy'],
      },
    });
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-2',
        name: '策略 2',
        coordinatorProvider: 'qoderclicn',
        availableProviders: ['qoderclicn'],
      },
    });
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p-cfg',
        name: '配置项目',
        repoPath: 'E:\\cfg-repo',
        defaultBaseBranch: 'main',
        verifyCommands: ['pnpm test'],
        strategyId: 'strat-1',
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });

    h.exec({
      type: 'project.updateConfig',
      payload: {
        projectId: 'p-cfg',
        strategyId: 'strat-2',
        verifyCommands: ['  pnpm typecheck  ', '', 'pnpm test'],
      },
    });
    expect(h.getState().projects['p-cfg']?.strategyId).toBe('strat-2');
    expect(h.getState().projects['p-cfg']?.verifyCommands).toEqual(['pnpm typecheck', 'pnpm test']);

    // Unbind strategy with null
    h.exec({
      type: 'project.updateConfig',
      payload: { projectId: 'p-cfg', strategyId: null },
    });
    expect(h.getState().projects['p-cfg']?.strategyId).toBeUndefined();
    expect(h.getState().projects['p-cfg']?.verifyCommands).toEqual(['pnpm typecheck', 'pnpm test']);

    // Binding non-existent strategy throws STRATEGY_NOT_FOUND
    expectRejectedCode(
      () =>
        h.exec({
          type: 'project.updateConfig',
          payload: { projectId: 'p-cfg', strategyId: 'nope' },
        }),
      'STRATEGY_NOT_FOUND',
    );
  });
});

describe('TASK-017 CustomAcpProvider CRUD & PROVIDER_IN_USE guard', () => {
  it('supports upsert via id/slug/name, preserves createdAt on update, and rejects invalid IDs', () => {
    const h = createHarness();

    h.exec({
      type: 'provider.customAcp.upsert',
      payload: {
        slug: 'My Custom Agent',
        name: '我的自定义 ACP',
        command: 'C:\\tools\\my-acp.cmd',
        args: ['--acp'],
        envKeys: ['MY_API_KEY', '  ', 'MY_API_KEY'],
      },
    });
    const created = h.getState().customAcpProviders['custom-acp:my-custom-agent'];
    expect(created).toBeDefined();
    expect(created?.name).toBe('我的自定义 ACP');
    expect(created?.args).toEqual(['--acp']);
    expect(created?.envKeys).toEqual(['MY_API_KEY']);
    expect(created?.enabled).toBe(true);
    const createdAt = created!.createdAt;

    // Update existing provider via explicit id preserves createdAt and updates fields
    h.exec({
      type: 'provider.customAcp.upsert',
      payload: {
        id: 'custom-acp:my-custom-agent',
        name: '我的自定义 ACP v2',
        command: 'C:\\tools\\my-acp-v2.exe',
        args: ['serve', '--acp'],
        enabled: false,
      },
    });
    const updated = h.getState().customAcpProviders['custom-acp:my-custom-agent']!;
    expect(updated.createdAt).toBe(createdAt);
    expect(updated.name).toBe('我的自定义 ACP v2');
    expect(updated.command).toBe('C:\\tools\\my-acp-v2.exe');
    expect(updated.args).toEqual(['serve', '--acp']);
    expect(updated.enabled).toBe(false);

    // Invalid explicit ID or non-ASCII-only name without slug -> INVALID_PROVIDER_ID
    expectRejectedCode(
      () =>
        h.exec({
          type: 'provider.customAcp.upsert',
          payload: {
            id: 'not-custom:abc',
            name: 'Bad',
            command: 'bad',
          },
        }),
      'INVALID_PROVIDER_ID',
    );
    expectRejectedCode(
      () =>
        h.exec({
          type: 'provider.customAcp.upsert',
          payload: {
            name: '纯中文名称无英文',
            command: 'bad',
          },
        }),
      'INVALID_PROVIDER_ID',
    );
    expectRejectedCode(
      () =>
        h.exec({
          type: 'provider.customAcp.delete',
          payload: { providerId: 'custom-acp:missing' },
        }),
      'PROVIDER_NOT_FOUND',
    );
  });

  it('blocks deleting custom-acp provider referenced by strategy or active/archived project (PROVIDER_IN_USE)', () => {
    const h = createHarness();
    h.exec({
      type: 'provider.customAcp.upsert',
      payload: {
        id: 'custom-acp:team-bot',
        name: '团队专用 ACP',
        command: 'team-bot',
        args: ['acp'],
      },
    });

    // 1. Referenced by strategy -> PROVIDER_IN_USE
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-custom',
        name: '自定义引擎策略',
        coordinatorProvider: 'agy',
        availableProviders: ['agy', 'custom-acp:team-bot'],
      },
    });
    const stratErr = expectRejectedCode(
      () =>
        h.exec({
          type: 'provider.customAcp.delete',
          payload: { providerId: 'custom-acp:team-bot' },
        }),
      'PROVIDER_IN_USE',
    );
    expect(stratErr.message).toContain('自定义引擎策略');

    // Remove from strategy, then bind to an active project -> PROVIDER_IN_USE
    h.exec({
      type: 'strategy.update',
      payload: {
        strategyId: 'strat-custom',
        availableProviders: ['agy'],
      },
    });
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p-custom',
        name: '引用自定义引擎的项目',
        repoPath: 'E:\\custom-repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        coordinatorProvider: 'agy',
        availableProviders: ['agy', 'custom-acp:team-bot'],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    const activeProjErr = expectRejectedCode(
      () =>
        h.exec({
          type: 'provider.customAcp.delete',
          payload: { providerId: 'custom-acp:team-bot' },
        }),
      'PROVIDER_IN_USE',
    );
    expect(activeProjErr.message).toContain('引用自定义引擎的项目');

    // Archive project -> STILL must block deletion with PROVIDER_IN_USE
    h.exec({
      type: 'project.archive',
      payload: { projectId: 'p-custom', archived: true },
    });
    const archivedProjErr = expectRejectedCode(
      () =>
        h.exec({
          type: 'provider.customAcp.delete',
          payload: { providerId: 'custom-acp:team-bot' },
        }),
      'PROVIDER_IN_USE',
    );
    expect(archivedProjErr.message).toContain('已归档');

    // Delete archived project -> now provider has zero references and deletes cleanly
    h.exec({
      type: 'project.delete',
      payload: { projectId: 'p-custom' },
    });
    h.exec({
      type: 'provider.customAcp.delete',
      payload: { providerId: 'custom-acp:team-bot' },
    });
    expect(h.getState().customAcpProviders['custom-acp:team-bot']).toBeUndefined();
  });

  it('supports API provider CRUD, deduplicates models, and blocks deleting api:* channels referenced by strategies or active/archived projects (PROVIDER_IN_USE)', () => {
    const h = createHarness();

    // Invalid api:* ID rejected
    expectRejectedCode(
      () =>
        h.exec({
          type: 'provider.api.upsert',
          payload: {
            id: 'api:INVALID_UPPER!',
            name: '非法 ID',
            vendor: 'openai',
          },
        }),
      'INVALID_PROVIDER_ID',
    );

    // Create with slug & duplicate models
    h.exec({
      type: 'provider.api.upsert',
      payload: {
        slug: 'deepseek-prod',
        name: 'DeepSeek 生产',
        vendor: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat', enabled: true },
          { id: 'deepseek-chat', name: 'Duplicate Ignored', enabled: false },
          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', enabled: true },
        ],
        defaultModel: 'deepseek-reasoner',
        defaultEffort: 'high',
      },
    });
    const created = h.getState().apiProviders['api:deepseek-prod'];
    expect(created).toBeTruthy();
    expect(created?.models).toHaveLength(2);
    expect(created?.defaultModel).toBe('deepseek-reasoner');
    const createdAt = created!.createdAt;

    // Update preserves createdAt
    h.exec({
      type: 'provider.api.upsert',
      payload: {
        id: 'api:deepseek-prod',
        name: 'DeepSeek 生产 v2',
        vendor: 'deepseek',
        defaultEffort: null,
      },
    });
    expect(h.getState().apiProviders['api:deepseek-prod']?.createdAt).toBe(createdAt);
    expect(h.getState().apiProviders['api:deepseek-prod']?.defaultEffort).toBeUndefined();

    // Reference in a strategy -> PROVIDER_IN_USE
    h.exec({
      type: 'strategy.create',
      payload: {
        id: 'strat-api',
        name: 'API 混编策略',
        coordinatorProvider: 'api:deepseek-prod',
        availableProviders: ['api:deepseek-prod', 'agy'],
      },
    });
    const stratErr = expectRejectedCode(
      () => h.exec({ type: 'provider.api.delete', payload: { providerId: 'api:deepseek-prod' } }),
      'PROVIDER_IN_USE',
    );
    expect(stratErr.message).toContain('API 混编策略');

    // Remove from strategy, bind to active project -> PROVIDER_IN_USE
    h.exec({
      type: 'strategy.update',
      payload: {
        strategyId: 'strat-api',
        coordinatorProvider: 'agy',
        availableProviders: ['agy'],
      },
    });
    h.exec({
      type: 'project.create',
      payload: {
        id: 'p-api',
        name: 'API 引用项目',
        repoPath: 'E:\\api-repo',
        defaultBaseBranch: 'main',
        verifyCommands: [],
        coordinatorProvider: 'api:deepseek-prod',
        availableProviders: ['api:deepseek-prod'],
        roleBindings: {},
        syncMemoryToRepo: false,
        permissionMode: 'GRADED',
        commandWhitelist: [],
        maxReviewRejects: 2,
        maxConsecutiveErrors: 3,
        maxProcessCrashes: 2,
        silentTimeoutMinutes: 10,
        maxClarificationRounds: 3,
      },
    });
    const activeErr = expectRejectedCode(
      () => h.exec({ type: 'provider.api.delete', payload: { providerId: 'api:deepseek-prod' } }),
      'PROVIDER_IN_USE',
    );
    expect(activeErr.message).toContain('API 引用项目');

    // Archive project -> STILL blocks delete
    h.exec({ type: 'project.archive', payload: { projectId: 'p-api', archived: true } });
    const archivedErr = expectRejectedCode(
      () => h.exec({ type: 'provider.api.delete', payload: { providerId: 'api:deepseek-prod' } }),
      'PROVIDER_IN_USE',
    );
    expect(archivedErr.message).toContain('已归档');

    // Delete project -> now channel deletes cleanly
    h.exec({ type: 'project.delete', payload: { projectId: 'p-api' } });
    h.exec({ type: 'provider.api.delete', payload: { providerId: 'api:deepseek-prod' } });
    expect(h.getState().apiProviders['api:deepseek-prod']).toBeUndefined();

    // Deleting missing provider -> PROVIDER_NOT_FOUND
    expectRejectedCode(
      () => h.exec({ type: 'provider.api.delete', payload: { providerId: 'api:nonexistent' } }),
      'PROVIDER_NOT_FOUND',
    );
  });
});
