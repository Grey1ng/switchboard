import { z } from 'zod';

export const TerminalShellKindSchema = z.enum(['auto', 'powershell', 'pwsh', 'cmd']);
export type TerminalShellKind = z.infer<typeof TerminalShellKindSchema>;

export const TerminalCwdScopeSchema = z.enum(['worktree', 'project']);
export type TerminalCwdScope = z.infer<typeof TerminalCwdScopeSchema>;

export const TerminalStatusSchema = z.enum(['RUNNING', 'EXITED']);
export type TerminalStatus = z.infer<typeof TerminalStatusSchema>;

export const TerminalSessionInfoSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  title: z.string().min(1),
  cwd: z.string().min(1),
  cwdScope: TerminalCwdScopeSchema,
  shell: z.string().min(1),
  cols: z.number().int().min(1),
  rows: z.number().int().min(1),
  status: TerminalStatusSchema,
  exitCode: z.number().nullable().optional(),
  createdAt: z.string().min(1),
  lastActivityAt: z.string().min(1),
});
export type TerminalSessionInfo = z.infer<typeof TerminalSessionInfoSchema>;

export const TerminalCreateRequestSchema = z.object({
  projectId: z.string().min(1),
  runId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  cwdScope: TerminalCwdScopeSchema.optional(),
  title: z.string().min(1).max(120).optional(),
  shell: TerminalShellKindSchema.default('auto'),
  cols: z.number().int().min(20).max(400).default(100),
  rows: z.number().int().min(5).max(200).default(28),
});
export type TerminalCreateRequest = z.input<typeof TerminalCreateRequestSchema>;
export type TerminalCreateRequestParsed = z.infer<typeof TerminalCreateRequestSchema>;

export const TerminalResizeRequestSchema = z.object({
  cols: z.number().int().min(1).max(2000),
  rows: z.number().int().min(1).max(2000),
});
export type TerminalResizeRequest = z.infer<typeof TerminalResizeRequestSchema>;

export const TerminalWsClientFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('input'), data: z.string() }),
  z.object({
    type: z.literal('resize'),
    cols: z.number().int().min(1).max(2000),
    rows: z.number().int().min(1).max(2000),
  }),
  z.object({ type: z.literal('ping') }),
]);
export type TerminalWsClientFrame = z.infer<typeof TerminalWsClientFrameSchema>;

export const TerminalWsServerFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('snapshot'),
    session: TerminalSessionInfoSchema,
    data: z.string(),
  }),
  z.object({ type: z.literal('output'), data: z.string() }),
  z.object({
    type: z.literal('exit'),
    exitCode: z.number().nullable(),
    signal: z.number().optional(),
  }),
  z.object({ type: z.literal('pong') }),
  z.object({ type: z.literal('error'), message: z.string() }),
]);
export type TerminalWsServerFrame = z.infer<typeof TerminalWsServerFrameSchema>;
