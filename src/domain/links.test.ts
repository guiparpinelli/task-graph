import { describe, expect, it } from 'vitest';
import { extractExternalLinks } from './links';

describe('extractExternalLinks', () => {
  it('extracts and classifies GitHub issues, PRs, and generic URLs sorted with issues first', () => {
    const links = extractExternalLinks({
      description: 'Docs at https://docs.example.com/guide.',
      notes:
        'PR #325 aberto: https://github.com/acme/web-app/pull/325\nGitHub Issue #303: https://github.com/acme/web-app/issues/303,',
    });

    expect(links).toEqual([
      {
        kind: 'issue',
        label: 'GH #303',
        url: 'https://github.com/acme/web-app/issues/303',
      },
      {
        kind: 'pr',
        label: 'PR #325',
        url: 'https://github.com/acme/web-app/pull/325',
      },
      {
        kind: 'link',
        label: 'docs.example.com',
        url: 'https://docs.example.com/guide',
      },
    ]);
  });

  it('deduplicates repeated URLs and ignores non-http schemes', () => {
    const links = extractExternalLinks({
      description: 'javascript:alert(1) https://github.com/acme/web-app/issues/324',
      notes: 'https://github.com/acme/web-app/issues/324',
    });

    expect(links).toHaveLength(1);
    expect(links[0].label).toBe('GH #324');
  });
});
