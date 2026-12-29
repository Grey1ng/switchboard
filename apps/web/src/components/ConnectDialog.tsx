import * as React from 'react';
import { Link2, KeyRound, LoaderCircle, PlugZap } from 'lucide-react';
import { normalizeServerUrl } from '@switchboard/client-runtime';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useWorkspace } from '@/state/workspace';

export function ConnectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { connection, state, connect } = useWorkspace();
  const [serverUrl, setServerUrl] = React.useState(connection.serverUrl);
  const [token, setToken] = React.useState(connection.token);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setServerUrl(connection.serverUrl);
      setToken(connection.token);
      setError(null);
    }
  }, [open, connection.serverUrl, connection.token]);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedToken = token.trim();
    if (!trimmedToken) {
      setError('请粘贴服务端启动时打印的 Access Token');
      return;
    }
    let normalized: string;
    try {
      normalized = normalizeServerUrl(serverUrl);
      // 校验 URL 合法性
      new URL(normalized);
    } catch {
      setError('服务端地址格式不正确，例如 http://127.0.0.1:4310');
      return;
    }
    setError(null);
    connect({ serverUrl: normalized, token: trimmedToken });
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="connect-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PlugZap className="size-4 text-accent-text" aria-hidden="true" />
            连接本地 Switchboard 服务
          </DialogTitle>
          <DialogDescription>
            粘贴服务端启动时打印的访问令牌与地址（也可通过 URL 参数
            <code className="mx-1 rounded-sm bg-muted px-1 font-mono text-[10px]">?serverUrl=…&amp;token=…</code>
            传入）。令牌仅保存在当前浏览器会话的 sessionStorage 中。
          </DialogDescription>
        </DialogHeader>

        <form className="flex flex-col gap-3" onSubmit={handleSubmit}>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="connect-server-url">
              <Link2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
              服务端地址
            </Label>
            <Input
              id="connect-server-url"
              value={serverUrl}
              onChange={(event) => setServerUrl(event.target.value)}
              placeholder="http://127.0.0.1:4310"
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
              data-testid="connect-server-url"
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="connect-token">
              <KeyRound className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Access Token
            </Label>
            <Input
              id="connect-token"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="粘贴终端打印的 Access token"
              className="font-mono"
              autoComplete="off"
              spellCheck={false}
              data-testid="connect-token"
            />
          </div>

          {error && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
              {error}
            </div>
          )}

          <div className="rounded-md border border-border bg-muted/50 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground">
            启动服务端：<code className="font-mono text-foreground">pnpm dev:server</code>，终端会依次打印
            <code className="mx-1 font-mono text-foreground">Access token</code>
            与监听地址。当前状态：
            <span className="ml-1 text-foreground">
              {state.status === 'connected'
                ? '已连接'
                : state.status === 'connecting'
                  ? '连接中'
                  : state.status === 'reconnecting'
                    ? `重连中（第 ${state.reconnectAttempt} 次）`
                    : '未连接'}
            </span>
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button type="submit" data-testid="connect-submit">
              {state.status === 'connecting' ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : (
                <PlugZap aria-hidden="true" />
              )}
              连接
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
