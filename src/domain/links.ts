import type { Task } from './types';

export type ExternalLinkKind = 'issue' | 'pr' | 'link';

export interface ExternalLink {
  url: string;
  label: string;
  kind: ExternalLinkKind;
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const GH_ISSUE_RE = /^https?:\/\/github\.com\/[^/]+\/[^/]+\/issues\/(\d+)(?:[/?#].*)?$/i;
const GH_PR_RE = /^https?:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)(?:[/?#].*)?$/i;

const KIND_ORDER: Record<ExternalLinkKind, number> = {
  issue: 0,
  pr: 1,
  link: 2,
};

function sanitizeUrl(raw: string): string | null {
  const cleaned = raw.replace(/[.,;:!?)]+$/, '');
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function classifyLink(url: string): ExternalLink {
  const issueMatch = url.match(GH_ISSUE_RE);
  if (issueMatch) {
    return { url, label: `GH #${issueMatch[1]}`, kind: 'issue' };
  }
  const prMatch = url.match(GH_PR_RE);
  if (prMatch) {
    return { url, label: `PR #${prMatch[1]}`, kind: 'pr' };
  }
  const host = new URL(url).hostname.replace(/^www\./, '');
  return { url, label: host, kind: 'link' };
}

export function extractExternalLinks(
  task: Pick<Task, 'notes' | 'description'>,
): ExternalLink[] {
  const text = `${task.description ?? ''}\n${task.notes ?? ''}`;
  const matches = text.match(URL_RE);
  if (!matches) return [];

  const seen = new Set<string>();
  const links: ExternalLink[] = [];

  for (const raw of matches) {
    const url = sanitizeUrl(raw);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    links.push(classifyLink(url));
  }

  return links.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}
