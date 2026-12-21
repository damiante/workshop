import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script that also runs inside the agent container
import { dropNulls, effortOf, listCost, strictSchema } from '../src/providers/openai/codex-run.mjs';
import { CodexProvider } from '../src/providers/openai/index.ts';
import { schemaFor } from '../src/workflow/schemas.ts';

describe('the Codex adapter', () => {
  it('lists every property as required and lets the optional ones be null, at every depth', () => {
    const strict = strictSchema({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string', enum: ['x', 'y'] }, c: { type: 'array', items: { type: 'object', properties: { d: { type: 'integer' }, e: { type: 'string' } }, required: ['e'] } } },
      required: ['a'],
    });
    expect(strict.required).toEqual(['a', 'b', 'c']);
    expect(strict.additionalProperties).toBe(false);
    expect(strict.properties.a.type).toBe('string');
    expect(strict.properties.b).toMatchObject({ type: ['string', 'null'], enum: ['x', 'y', null] });
    expect(strict.properties.c.type).toEqual(['array', 'null']);
    expect(strict.properties.c.items).toMatchObject({ required: ['d', 'e'], properties: { d: { type: ['integer', 'null'] }, e: { type: 'string' } } });
  });

  it("leaves no optional property in Workshop's own schemas", () => {
    const optional = (s: any): string[] => {
      if (Array.isArray(s)) return s.flatMap(optional);
      if (!s || typeof s !== 'object') return [];
      const own = s.type === 'object' && s.properties ? Object.keys(s.properties).filter((k) => !s.required?.includes(k)) : [];
      return [...own, ...Object.values(s).flatMap(optional)];
    };
    for (const agent of ['classifier', 'design', 'design-review', 'implement', 'code-review', 'merge'] as const) {
      const schema = schemaFor(agent, { noticed: true, blockers: true });
      expect(optional(strictSchema(schema))).toEqual([]);
    }
  });

  it("prices a run at its model's list price: cached input at its own rate, and nothing for a model without one", () => {
    const env = { MODEL: 'gpt-6.2-sol', CODEX_PRICES: JSON.stringify(new CodexProvider({}).prices()) };
    expect(listCost({ input_tokens: 4_767_080, cached_input_tokens: 4_624_512, output_tokens: 18_907 }, env)).toBeCloseTo(1.3991, 4);
    expect(listCost({ input_tokens: 10, output_tokens: 10 }, { ...env, MODEL: 'gpt-unknown' })).toBeUndefined();
    expect(new CodexProvider({ prices: 'gpt-unknown=1/0.5/2, bad=1/2' }).prices()).toMatchObject({ 'gpt-unknown': [1, 0.5, 2], 'gpt-6.2-sol': [2, 0.2, 10] });
  });

  it("uses the Codex model of the agent's own class, and the agent's effort where Codex has it", () => {
    const codex = new CodexProvider({});
    expect(codex.model('claude-haiku-5-5')).toBe('gpt-6-luna');
    expect(codex.model('claude-sonnet-5-5')).toBe('gpt-6.2-sol');
    expect(codex.model('claude-opus-5-5[1m]')).toBe('gpt-6.2-astra');
    expect(codex.model('claude-fable-5-2')).toBe('gpt-6.2-astra');
    expect(codex.model(null)).toBe('gpt-6.2-sol');
    expect(new CodexProvider({ large: 'gpt-6.2-sol' }).model('claude-opus-5-5')).toBe('gpt-6.2-sol');
    expect(codex.models().map((m) => m.id)).toEqual(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']);
    const env = codex.launchEnv();
    expect(effortOf({ ...env, EFFORT: 'xhigh' })).toBe('xhigh');
    expect(effortOf({ ...env, EFFORT: 'ludicrous' })).toBe('high');
    expect(effortOf({ ...env, EFFORT: '' })).toBe('high');
  });

  it("offers the models its plan was found to have, under the built-in names, and the ones it is set to use", () => {
    const codex = new CodexProvider({ small: 'gpt-7-luna' }, { subscription: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }, { id: 'gpt-7-astra', label: 'GPT-7-Astra' }] });
    expect(codex.models()).toEqual([
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol (go-to)' },
      { id: 'gpt-7-astra', label: 'GPT-7-Astra' },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra (most capable)' },
      { id: 'gpt-7-luna', label: 'gpt-7-luna' },
    ]);
  });

  it('drops the nulls from a result', () => {
    expect(dropNulls({ a: 1, b: null, c: [{ d: null, e: 'x' }], f: { g: null } })).toEqual({ a: 1, c: [{ e: 'x' }], f: {} });
  });
});
