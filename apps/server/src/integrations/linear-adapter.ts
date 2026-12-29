import type { ExternalIssue, LinearTeamInfo } from '@switchboard/contracts';
import type { LocalSecretStore } from './secret-store.js';
import { redactGitHubTokens } from './github-adapter.js';

export const LINEAR_API_KEY_SECRET = 'linear_api_key';
const LINEAR_ENDPOINT = 'https://api.linear.app/graphql';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LinearGraphqlAdapterOptions {
  secretStore: LocalSecretStore;
  fetchImpl?: FetchLike;
  endpoint?: string;
}

export interface LinearViewerInfo {
  id?: string;
  name: string;
  email?: string;
}

export interface LinearWritebackResult {
  ok: boolean;
  success: boolean;
  attachmentLinked: boolean;
  commentCreated: boolean;
  error?: string;
}

const ISSUE_FIELDS = `
      id
      identifier
      title
      description
      url
      updatedAt
      state { name }
      labels { nodes { name } }
      assignee { name email }
      team { key }
      children { nodes { identifier title state { name } } }
      comments { nodes { body createdAt user { name } } }
`;

function stateText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && 'name' in raw) {
    return String((raw as { name?: unknown }).name ?? '');
  }
  return '';
}

function normalizeLinearIssue(raw: Record<string, unknown>): ExternalIssue {
  const teamObj = raw.team as { key?: unknown } | undefined;
  const assigneeObj = raw.assignee as { name?: unknown } | undefined;
  const childrenContainer = (raw.children ?? raw.subIssues) as
    | { nodes?: unknown[] }
    | unknown[]
    | undefined;
  const childrenList = Array.isArray(childrenContainer)
    ? childrenContainer
    : Array.isArray(childrenContainer?.nodes)
      ? childrenContainer.nodes
      : [];
  const subIssues = childrenList.map((c) => {
    const item = (c ?? {}) as Record<string, unknown>;
    return {
      identifier: String(item.identifier ?? item.id ?? ''),
      title: String(item.title ?? ''),
      state: stateText(item.state),
    };
  });
  const commentsContainer = raw.comments as { nodes?: unknown[] } | unknown[] | undefined;
  const commentsList = Array.isArray(commentsContainer)
    ? commentsContainer
    : Array.isArray(commentsContainer?.nodes)
      ? commentsContainer.nodes
      : [];
  const comments = commentsList.map((c) => {
    const item = (c ?? {}) as Record<string, unknown>;
    const user = item.user as { name?: unknown } | undefined;
    return {
      author: String(user?.name ?? item.author ?? 'linear-user'),
      body: String(item.body ?? ''),
      createdAt: String(item.createdAt ?? ''),
    };
  });
  const labelsContainer = raw.labels as { nodes?: Array<{ name?: unknown } | string> } | unknown[] | undefined;
  const labelsArr = Array.isArray(labelsContainer)
    ? labelsContainer
    : Array.isArray(labelsContainer?.nodes)
      ? labelsContainer.nodes
      : [];
  const labels = labelsArr
    .map((l) => (typeof l === 'string' ? l : String((l as { name?: unknown })?.name ?? '')))
    .filter(Boolean);

  return {
    source: 'linear',
    externalId: String(raw.id ?? raw.identifier ?? ''),
    identifier: String(raw.identifier ?? ''),
    title: String(raw.title ?? ''),
    body: String(raw.description ?? raw.body ?? ''),
    state: stateText(raw.state),
    ...(raw.url ? { url: String(raw.url) } : {}),
    labels,
    ...(assigneeObj?.name ? { assignee: String(assigneeObj.name) } : {}),
    ...(teamObj?.key ? { teamKey: String(teamObj.key) } : {}),
    subIssues,
    comments,
    ...(raw.updatedAt ? { updatedAt: String(raw.updatedAt) } : {}),
  };
}

export class LinearGraphqlAdapter {
  readonly secretStore: LocalSecretStore;
  private readonly fetchImpl: FetchLike;
  private readonly endpoint: string;

  constructor(
    optionsOrStore: LinearGraphqlAdapterOptions | LocalSecretStore,
    fetchImpl?: FetchLike,
  ) {
    if ('secretStore' in optionsOrStore) {
      this.secretStore = optionsOrStore.secretStore;
      this.fetchImpl = optionsOrStore.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
      this.endpoint = optionsOrStore.endpoint ?? LINEAR_ENDPOINT;
    } else {
      this.secretStore = optionsOrStore;
      this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
      this.endpoint = LINEAR_ENDPOINT;
    }
  }

  private redact(text: string, key?: string): string {
    return redactGitHubTokens(text, [key]).slice(0, 500);
  }

  private async resolveKey(apiKeyOverride?: string): Promise<string> {
    const trimmedOverride = apiKeyOverride?.trim();
    if (trimmedOverride) return trimmedOverride;
    const stored = await this.secretStore.getSecret(LINEAR_API_KEY_SECRET);
    if (!stored) {
      throw new Error('尚未配置 Linear API Key，请先在集成设置中保存凭据');
    }
    return stored;
  }

  private async graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    apiKeyOverride?: string,
  ): Promise<T> {
    const key = await this.resolveKey(apiKeyOverride);
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: key,
        },
        body: JSON.stringify({ query, variables }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Linear GraphQL 网络请求失败：${this.redact(msg, key)}`);
    }

    let payload: { data?: T; errors?: Array<{ message?: string }> } = {};
    try {
      payload = (await response.json()) as typeof payload;
    } catch {
      throw new Error(`Linear GraphQL 响应解析失败（HTTP ${response.status}）`);
    }
    if (!response.ok || (Array.isArray(payload.errors) && payload.errors.length > 0)) {
      const detail =
        payload.errors
          ?.map((e) => e.message)
          .filter(Boolean)
          .join('；') || `HTTP ${response.status}`;
      throw new Error(`Linear API 返回错误：${this.redact(detail, key)}`);
    }
    if (!payload.data) {
      throw new Error('Linear API 未返回有效数据');
    }
    return payload.data;
  }

  async testConnection(
    apiKeyOverride?: string,
  ): Promise<{ viewer: LinearViewerInfo; teams: LinearTeamInfo[] }> {
    const data = await this.graphql<{
      viewer?: { id?: string; name?: string; email?: string };
      teams?: { nodes?: LinearTeamInfo[] };
    }>(
      `query SwitchboardTestConnection { viewer { id name email } teams(first: 100) { nodes { id key name } } }`,
      {},
      apiKeyOverride,
    );
    const viewer: LinearViewerInfo = {
      ...(data.viewer?.id ? { id: data.viewer.id } : {}),
      name: String(data.viewer?.name ?? ''),
      ...(data.viewer?.email ? { email: String(data.viewer.email) } : {}),
    };
    const teams = (data.teams?.nodes ?? []).map((t) => ({
      id: String(t.id),
      key: String(t.key),
      name: String(t.name),
    }));
    return { viewer, teams };
  }

  async listTeams(): Promise<LinearTeamInfo[]> {
    const data = await this.graphql<{ teams?: { nodes?: LinearTeamInfo[] } }>(
      `query SwitchboardLinearTeams { teams(first: 100) { nodes { id key name } } }`,
      {},
    );
    return (data.teams?.nodes ?? []).map((t) => ({
      id: String(t.id),
      key: String(t.key),
      name: String(t.name),
    }));
  }

  async searchIssues(input: {
    query?: string;
    teamId?: string;
    assignee?: string;
    identifier?: string;
    limit?: number;
  } = {}): Promise<ExternalIssue[]> {
    const limit = Math.max(1, Math.min(100, input.limit ?? 30));
    const identifierCandidate =
      input.identifier?.trim() ||
      (/^[A-Za-z]+-\d+$/u.test(input.query?.trim() ?? '') ? input.query!.trim() : '');
    const exactMatch = /^([A-Za-z]+)-(\d+)$/u.exec(identifierCandidate);

    const filter: Record<string, unknown> = {};
    const variables: Record<string, unknown> = { limit };

    if (exactMatch) {
      const teamKey = exactMatch[1]!.toUpperCase();
      const number = Number.parseInt(exactMatch[2]!, 10);
      filter.team = { key: { eq: teamKey } };
      filter.number = { eq: number };
      variables.teamKey = teamKey;
      variables.number = number;
      variables.identifier = `${teamKey}-${number}`;
    } else {
      if (input.identifier?.trim()) {
        variables.identifier = input.identifier.trim();
      }
      if (input.teamId?.trim()) {
        filter.team = { id: { eq: input.teamId.trim() } };
        variables.teamId = input.teamId.trim();
      }
      if (input.assignee?.trim()) {
        variables.assignee = input.assignee.trim();
      }
      if (input.query?.trim()) {
        const q = input.query.trim();
        // Linear 官方 IssueFilter 标准强类型字段：标题或描述不区分大小写包含关键词，
        // 不再使用 issues(search:) 非标准参数（真实 GraphQL 会报 Unknown argument "search"）。
        filter.or = [
          { title: { containsIgnoreCase: q } },
          { description: { containsIgnoreCase: q } },
        ];
        variables.query = q;
      }
    }

    const hasFilter = Object.keys(filter).length > 0;
    const queryParts = ['first: $limit'];
    if (hasFilter) queryParts.push('filter: $filter');

    const queryDecl = ['$limit: Int!'];
    if (hasFilter) queryDecl.push('$filter: IssueFilter');

    const data = await this.graphql<{
      issues?: { nodes?: Array<Record<string, unknown>> };
    }>(
      `query SwitchboardSearchIssues(${queryDecl.join(', ')}) { issues(${queryParts.join(', ')}) { nodes { ${ISSUE_FIELDS} } } }`,
      { ...variables, ...(hasFilter ? { filter } : {}) },
    );

    let issues = (data.issues?.nodes ?? []).map(normalizeLinearIssue);
    if (input.assignee?.trim()) {
      const needle = input.assignee.trim().toLowerCase();
      issues = issues.filter((issue) => (issue.assignee ?? '').toLowerCase().includes(needle));
    }
    return issues.slice(0, limit);
  }

  async writebackPrLink(input: {
    issueId: string;
    prUrl?: string;
    prNumber?: number;
    runTitle: string;
    summary?: string;
  }): Promise<LinearWritebackResult> {
    let attachmentLinked = false;
    let commentCreated = false;
    const errors: string[] = [];

    if (input.prUrl) {
      try {
        await this.graphql(
          `mutation SwitchboardLinkPr($issueId: String!, $url: String!, $title: String, $subtitle: String) {
            attachmentLinkURL(issueId: $issueId, url: $url, title: $title, subtitle: $subtitle) {
              success
              attachment { id }
            }
          }`,
          {
            issueId: input.issueId,
            url: input.prUrl,
            title: input.prNumber ? `PR #${input.prNumber} · ${input.runTitle}` : input.runTitle,
            subtitle: input.summary?.slice(0, 200) ?? 'Switchboard 自动回写',
          },
        );
        attachmentLinked = true;
      } catch (err) {
        errors.push(`挂载 PR 附件失败：${this.redact(err instanceof Error ? err.message : String(err))}`);
      }
    }

    const lines = [
      `### Switchboard 进度同步：${input.runTitle}`,
      input.prUrl
        ? `- **Pull Request**: ${input.prNumber ? `[#${input.prNumber}](${input.prUrl})` : input.prUrl} (${input.prUrl})`
        : '',
      input.summary ? `- **摘要**：${input.summary}` : '',
    ].filter(Boolean);
    try {
      await this.graphql(
        `mutation SwitchboardCommentCreate($input: CommentCreateInput!) {
          commentCreate(input: $input) {
            success
            comment { id }
          }
        }`,
        { input: { issueId: input.issueId, body: lines.join('\n') } },
      );
      commentCreated = true;
    } catch (err) {
      errors.push(`追加评论失败：${this.redact(err instanceof Error ? err.message : String(err))}`);
    }

    const ok = attachmentLinked || commentCreated;
    return {
      ok,
      success: ok,
      attachmentLinked,
      commentCreated,
      ...(errors.length > 0 ? { error: errors.join('；') } : {}),
    };
  }
}
