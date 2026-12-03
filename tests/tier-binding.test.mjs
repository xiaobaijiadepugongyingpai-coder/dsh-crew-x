// Tier -> LLM route binding (src/tier-binding.mjs), issue #10.
//
// The contract these tests pin down is "a blank value is not a configuration".
// Every field here reaches a real dispatch: a tier that resolved to provider
// "" or model "" would not fall back, it would ask the host to route to
// nothing, and the failure would surface deep inside the agent runtime rather
// than at the config call that caused it.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TIER_BINDING,
  TIERS,
  configuredBindings,
  describeBindings,
  formatAllowedBindings,
  isBindingAllowed,
  isCustomBinding,
  resolveTierBinding,
} from '../src/tier-binding.mjs';

test('an empty config keeps the shipped DeepSeek routes', () => {
  assert.deepEqual(resolveTierBinding('flash', {}), { provider: 'deepseek-official', model: 'deepseek-v4-flash' });
  assert.deepEqual(resolveTierBinding('pro', {}), { provider: 'deepseek-official', model: 'deepseek-v4-pro' });
  assert.deepEqual(resolveTierBinding('flash'), { ...DEFAULT_TIER_BINDING.flash });
});

test('a bound tier dispatches to the named route', () => {
  const cfg = { flash_provider: 'ollama', flash_model: 'qwen3:8b' };
  assert.deepEqual(resolveTierBinding('flash', cfg), { provider: 'ollama', model: 'qwen3:8b' });
  // Binding one tier must not move the other.
  assert.deepEqual(resolveTierBinding('pro', cfg), { ...DEFAULT_TIER_BINDING.pro });
});

test('provider and model are independent', () => {
  // Same endpoint, different model: naming only the model keeps the provider.
  assert.deepEqual(
    resolveTierBinding('flash', { flash_model: 'deepseek-v4-pro' }),
    { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  );
  // A gateway serving the same model id: naming only the provider keeps the model.
  assert.deepEqual(
    resolveTierBinding('pro', { pro_provider: 'my-gateway' }),
    { provider: 'my-gateway', model: 'deepseek-v4-pro' },
  );
});

test('blank and whitespace are not configurations — they fall back, never dispatch to ""', () => {
  for (const blank of ['', '   ', '\t', '\n']) {
    const resolved = resolveTierBinding('flash', { flash_provider: blank, flash_model: blank });
    assert.deepEqual(resolved, { ...DEFAULT_TIER_BINDING.flash }, `blank ${JSON.stringify(blank)}`);
    assert.notEqual(resolved.provider, '');
    assert.notEqual(resolved.model, '');
  }
});

test('a configured value is trimmed, so a stray space cannot invent a route', () => {
  assert.deepEqual(
    resolveTierBinding('flash', { flash_provider: '  ollama  ', flash_model: ' qwen3:8b ' }),
    { provider: 'ollama', model: 'qwen3:8b' },
  );
});

test('non-string config values are ignored rather than coerced', () => {
  // A settings surface that writes null/0/false must not produce provider "null".
  for (const junk of [null, undefined, 0, false, 42, {}, []]) {
    assert.deepEqual(
      resolveTierBinding('pro', { pro_provider: junk, pro_model: junk }),
      { ...DEFAULT_TIER_BINDING.pro },
      `junk ${JSON.stringify(junk)}`,
    );
  }
});

test('an unknown tier is refused, not silently defaulted', () => {
  assert.throws(() => resolveTierBinding('turbo', {}), /unknown tier "turbo"/);
  assert.throws(() => resolveTierBinding(undefined, {}), /unknown tier/);
});

test('isCustomBinding reports only a real departure from the default', () => {
  assert.equal(isCustomBinding('flash', {}), false);
  assert.equal(isCustomBinding('flash', { flash_provider: '' }), false);
  assert.equal(isCustomBinding('flash', { flash_provider: 'ollama' }), true);
  assert.equal(isCustomBinding('flash', { flash_model: 'qwen3:8b' }), true);
  // Spelling the default out explicitly is still the default.
  assert.equal(
    isCustomBinding('pro', { pro_provider: 'deepseek-official', pro_model: 'deepseek-v4-pro' }),
    false,
  );
});

test('describeBindings covers every tier and flags the custom ones', () => {
  const view = describeBindings({ flash_provider: 'ollama', flash_model: 'qwen3:8b' });
  assert.deepEqual(Object.keys(view).sort(), [...TIERS].sort());
  assert.equal(view.flash.custom, true);
  assert.equal(view.pro.custom, false);
  assert.equal(view.pro.provider, 'deepseek-official');
});

// ---------- the configured-binding allow list (issue #1) ----------
//
// These helpers turn the user's flash/pro bindings into the ONE set of routes a
// worker may dispatch to. The negative cases are the point: a host DSH instance
// usually has many more models configured than this plugin does, and each of
// these is a way a caller could reach one of them.

test('configuredBindings lists both tiers, deduplicated onto exact pairs', () => {
  // Two distinct routes: both appear, in TIERS order.
  assert.deepEqual(
    configuredBindings({}),
    [
      { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
    ],
  );
  assert.deepEqual(
    configuredBindings({ flash_provider: 'ollama', flash_model: 'qwen3:8b', pro_provider: 'gw', pro_model: 'big' }),
    [{ provider: 'ollama', model: 'qwen3:8b' }, { provider: 'gw', model: 'big' }],
  );
  // The common setup: flash and pro both point at the SAME route. Deduplicated
  // to one entry, so an error message names one allowed route, not two copies.
  const collapsed = configuredBindings({
    flash_provider: 'workbuddy', flash_model: 'deepseek-v4.1-flash',
    pro_provider: 'workbuddy', pro_model: 'deepseek-v4.1-flash',
  });
  assert.equal(collapsed.length, 1, 'identical routes collapse into one entry');
  assert.deepEqual(collapsed[0], { provider: 'workbuddy', model: 'deepseek-v4.1-flash' });
});

test('isBindingAllowed matches the exact pair, never a cross-tier mixture', () => {
  const cfg = {
    flash_provider: 'alpha', flash_model: 'small',
    pro_provider: 'beta', pro_model: 'large',
  };
  // Both configured pairs are allowed.
  assert.equal(isBindingAllowed({ provider: 'alpha', model: 'small' }, cfg), true);
  assert.equal(isBindingAllowed({ provider: 'beta', model: 'large' }, cfg), true);

  // THE cross-product attack: flash's provider stapled onto pro's model.
  // Checking "provider is configured" and "model is configured" separately would
  // accept both of these; the pair check must not.
  assert.equal(isBindingAllowed({ provider: 'alpha', model: 'large' }, cfg), false);
  assert.equal(isBindingAllowed({ provider: 'beta', model: 'small' }, cfg), false);

  // A route nobody configured is refused even when BOTH halves are configured
  // pieces of other pairs.
  assert.equal(isBindingAllowed({ provider: 'alpha', model: 'medium' }, cfg), false);
  assert.equal(isBindingAllowed({ provider: 'gamma', model: 'small' }, cfg), false);

  // The shipped defaults are the allow list when nothing is configured.
  assert.equal(isBindingAllowed({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }, {}), true);
  assert.equal(isBindingAllowed({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }, {}), true);
  assert.equal(isBindingAllowed({ provider: 'codex', model: 'gpt-6.2-astra' }, {}), false);
});

test('isBindingAllowed trims and refuses blank / partial / malformed bindings', () => {
  const cfg = { flash_provider: 'ollama', flash_model: 'qwen3:8b' };
  // Whitespace around a configured value is not a different route.
  assert.equal(isBindingAllowed({ provider: '  ollama  ', model: ' qwen3:8b ' }, cfg), true);

  // Blank or missing halves are never a request (and never "allowed by default").
  for (const binding of [
    { provider: '', model: 'qwen3:8b' },
    { provider: 'ollama', model: '' },
    { provider: '   ', model: '   ' },
    { provider: 'ollama' },
    { model: 'qwen3:8b' },
    {},
    null,
    undefined,
  ]) {
    assert.equal(isBindingAllowed(binding, cfg), false, `blank/partial ${JSON.stringify(binding)}`);
  }
  // Non-string halves are not silently coerced into a route.
  for (const junk of [42, true, {}, [], () => {}]) {
    assert.equal(isBindingAllowed({ provider: junk, model: 'qwen3:8b' }, cfg), false, `junk provider ${typeof junk}`);
    assert.equal(isBindingAllowed({ provider: 'ollama', model: junk }, cfg), false, `junk model ${typeof junk}`);
  }
  // A config with no readable bindings still allows the shipped defaults.
  assert.equal(isBindingAllowed({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }, { flash_provider: '', flash_model: '' }), true);
});

test('formatAllowedBindings renders provider/model pairs for a refusal message', () => {
  assert.deepEqual(formatAllowedBindings({}), [
    'deepseek-official/deepseek-v4-flash',
    'deepseek-official/deepseek-v4-pro',
  ]);
  assert.deepEqual(formatAllowedBindings({ flash_provider: 'ollama', flash_model: 'qwen3:8b' }), [
    'ollama/qwen3:8b',
    'deepseek-official/deepseek-v4-pro',
  ]);
  // Deduplicated exactly like configuredBindings, since it IS that list rendered.
  assert.deepEqual(
    formatAllowedBindings({ flash_provider: 'w', flash_model: 'm', pro_provider: 'w', pro_model: 'm' }),
    ['w/m'],
  );
});
