import type { ToolStatus } from '../../lib/bindings';

export type ToolActivityStatus = ToolStatus | 'denied';

export type ToolTone = 'running' | 'pending' | 'succeeded' | 'failed';

export type ToolLabel = {
  server: string | null;
  title: string;
};

const DUNDER = '__';

export type ToolApprovalMatch = {
  nodeId?: string;
  serverId: string;
  toolName: string;
};

type ParsedToolName = {
  server: string | null;
  tool: string;
};

export function formatToolLabel(toolName: string, serverId?: string): ToolLabel {
  const trimmed = toolName.trim();
  const parsed = parseToolName(trimmed);
  const explicit = serverId?.trim() ?? '';
  let action = parsed.tool;
  if (explicit && parsed.server && sameToken(explicit, parsed.server)) {
    action = stripServerPrefix(action, explicit);
  }
  const server = explicit || parsed.server || '';
  const showServer = server.length > 0 && (explicit.length > 0 || parsed.server !== null);
  return {
    server: showServer ? humanizeToken(server) : null,
    title: humanizeToken(action || trimmed),
  };
}

export function matchesToolApproval(
  invocation: { status: ToolActivityStatus; toolName: string; serverId?: string },
  approval: ToolApprovalMatch,
  nodeId: string,
): boolean {
  if (invocation.status !== 'running' && invocation.status !== 'pending') return false;
  if (approval.nodeId !== nodeId) return false;
  return toolNamesMatch(invocation.toolName, invocation.serverId, approval.serverId, approval.toolName);
}

function parseToolName(toolName: string): ParsedToolName {
  const trimmed = toolName.trim();
  if (!trimmed) return { server: null, tool: '' };
  return splitMcpName(trimmed) ?? splitOnce(trimmed, '/') ?? splitOnce(trimmed, ':') ?? splitOnce(trimmed, DUNDER) ?? { server: null, tool: trimmed };
}

function splitMcpName(trimmed: string): ParsedToolName | null {
  const parts = trimmed.split(DUNDER);
  if (parts.length < 3 || parts[0]?.toLowerCase() !== 'mcp') return null;
  const server = parts[1]?.trim() ?? '';
  const tool = parts.slice(2).join(DUNDER).trim();
  if (!server || !tool) return null;
  return { server, tool };
}

function splitOnce(trimmed: string, separator: string): ParsedToolName | null {
  const index = trimmed.indexOf(separator);
  if (index <= 0) return null;
  const server = trimmed.slice(0, index).trim();
  const tool = trimmed.slice(index + separator.length).trim();
  if (!server || !tool) return null;
  return { server, tool };
}

function sameToken(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function stripServerPrefix(action: string, server: string): string {
  const foldedAction = action.toLowerCase();
  const foldedServer = server.trim().toLowerCase();
  const heads = [`${foldedServer}/`, `${foldedServer}:`, `mcp__${foldedServer}__`, `${foldedServer}__`];
  for (const head of heads) {
    if (!foldedAction.startsWith(head)) continue;
    const rest = action.slice(head.length).trim();
    if (rest) return rest;
  }
  return action;
}

function toolNamesMatch(toolName: string, invocationServer: string | undefined, approvalServer: string, approvalTool: string): boolean {
  const name = toolName.trim();
  const server = approvalServer.trim();
  const tool = approvalTool.trim();
  if (name === tool) {
    const own = invocationServer?.trim();
    if (!own) return true;
    return own === server;
  }
  if (name === `${server}/${tool}` || name === `${server}:${tool}` || name === `mcp__${server}__${tool}`) return true;
  const parsed = parseToolName(name);
  return parsed.server !== null && parsed.server === server && parsed.tool === tool;
}

export function humanizeToken(raw: string): string {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(DUNDER, ' ')
    .replaceAll('_', ' ')
    .replaceAll('-', ' ')
    .replaceAll(':', ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!spaced) return 'Tool';
  return spaced
    .split(' ')
    .map((word) => {
      if (word.length <= 4 && word === word.toUpperCase() && /[A-Z]/.test(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

export function toolTone(status: ToolActivityStatus, awaitingApproval = false): ToolTone {
  if (status === 'failed' || status === 'denied') return 'failed';
  if (awaitingApproval || status === 'pending') return 'pending';
  if (status === 'running') return 'running';
  return 'succeeded';
}

export function toolBadge(status: ToolActivityStatus, awaitingApproval = false): string {
  if (status === 'denied') return 'Denied';
  if (awaitingApproval || status === 'pending') return 'Pending';
  if (status === 'running') return 'Running';
  if (status === 'succeeded') return 'Succeeded';
  return 'Failed';
}
