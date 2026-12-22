import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentProfile } from '../../server/src/api-types.ts';
import { DefaultChange } from '../src/components/DefaultChange.tsx';

const profile: AgentProfile = {
  description: '',
  prompt: 'Mine.',
  defaultPrompt: 'Keep it focused.\nCommit for the Code reviewer.',
  customised: true,
  defaultBefore: null,
  defaultUnknown: false,
};
const render = (a: Partial<AgentProfile>) => renderToStaticMarkup(<DefaultChange profile={{ ...profile, ...a }} onDismiss={() => {}} onReset={() => {}} />);

describe('DefaultChange', () => {
  it("shows what changed in an out-of-date agent's default", () => {
    const html = render({ defaultBefore: 'Keep it focused.\nReview your own diff.' });
    expect(html).toContain('default instructions for this agent have changed since you customised them');
    expect(html).toContain('What changed in the default');
    expect(html).toContain('<div class="same">  Keep it focused.</div>');
    expect(html).toContain('<div class="removed">- Review your own diff.</div>');
    expect(html).toContain('<div class="added">+ Commit for the Code reviewer.</div>');
    expect(html).toContain('>Dismiss</button>');
    expect(html).toContain('>Reset to default</button>');
  });

  it("notes when Workshop can't tell", () => {
    const html = render({ defaultUnknown: true });
    expect(html).toContain("can&#x27;t tell whether the default has changed");
    expect(html).toContain('>Dismiss</button>');
    expect(html).not.toContain('Reset to default');
  });

  it('renders nothing for an up-to-date agent', () => {
    expect(render({})).toBe('');
  });
});
