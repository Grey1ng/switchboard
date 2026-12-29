import * as React from 'react';
import type { ApprovalDecision, ApprovalRequest } from '@switchboard/contracts';
import { Check, LoaderCircle, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item';
import {
  APPROVAL_DECISION_LABELS,
  APPROVAL_KIND_LABELS,
  RISK_LEVEL_LABELS,
} from '@/lib/labels';
import { formatClockTime } from '@/lib/format';
import { useWorkspace } from '@/state/workspace';

export function ApprovalCard({
  approval,
  taskTitle,
}: {
  approval: ApprovalRequest;
  taskTitle?: string;
}) {
  const { sendCommand } = useWorkspace();
  const [submitting, setSubmitting] = React.useState<ApprovalDecision | null>(null);

  const decide = async (decision: ApprovalDecision) => {
    setSubmitting(decision);
    await sendCommand(
      { type: 'approval.resolve', payload: { approvalId: approval.id, decision } },
      { successMessage: `已提交裁决：${APPROVAL_DECISION_LABELS[decision]}` },
    );
    setSubmitting(null);
  };

  const riskVariant =
    approval.riskLevel === 'HIGH' ? 'destructive' : approval.riskLevel === 'MEDIUM' ? 'accent' : 'secondary';

  return (
    <Item
      data-testid={`approval-card-${approval.id}`}
      className="rounded-xl border-border bg-card shadow-xs"
    >
      <ItemMedia className="text-muted-foreground">
        <ShieldAlert aria-hidden="true" />
      </ItemMedia>
      <ItemContent className="gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <ItemTitle>待审批 · {APPROVAL_KIND_LABELS[approval.kind]}</ItemTitle>
          <Badge variant={riskVariant}>{RISK_LEVEL_LABELS[approval.riskLevel]}</Badge>
          {approval.riskTags.map((tag) => (
            <Badge key={tag} variant="outline" className="font-mono">
              {tag}
            </Badge>
          ))}
          <span className="ml-auto font-mono text-[10px] text-muted-foreground">
            {formatClockTime(approval.createdAt)}
          </span>
        </div>

        <ItemDescription className="text-foreground">{approval.description}</ItemDescription>

        <div className="flex flex-col gap-1 rounded-xl border border-border bg-muted/40 px-3 py-2 font-mono text-[11px] text-foreground">
          <div className="break-all">
            <span className="text-muted-foreground">操作：</span>
            {approval.action}
          </div>
          {approval.command && (
            <div className="break-all">
              <span className="text-muted-foreground">命令：</span>
              {approval.command}
            </div>
          )}
          {approval.targetPath && (
            <div className="break-all">
              <span className="text-muted-foreground">路径：</span>
              {approval.targetPath}
            </div>
          )}
        </div>

        <div className="text-[11px] text-muted-foreground">
          {taskTitle ? `关联任务：${taskTitle}` : '关联总控会话'}
          {approval.sessionId ? ` · 会话 ${approval.sessionId}` : ''}
        </div>

        <ItemActions className="mt-1 justify-start">
          <Button
            size="sm"
            onClick={() => void decide('APPROVE_ONCE')}
            disabled={submitting !== null}
            data-testid={`approval-approve-${approval.id}`}
          >
            {submitting === 'APPROVE_ONCE' ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <Check aria-hidden="true" />
            )}
            批准本次
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void decide('ALLOW_PROJECT_WHITELIST')}
            disabled={submitting !== null}
            data-testid={`approval-whitelist-${approval.id}`}
          >
            {submitting === 'ALLOW_PROJECT_WHITELIST' ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <ShieldCheck aria-hidden="true" />
            )}
            加入项目白名单
          </Button>
          <Button
            size="sm"
            variant="destructive"
            onClick={() => void decide('DENY')}
            disabled={submitting !== null}
            data-testid={`approval-deny-${approval.id}`}
          >
            {submitting === 'DENY' ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : (
              <X aria-hidden="true" />
            )}
            拒绝
          </Button>
        </ItemActions>
      </ItemContent>
    </Item>
  );
}
