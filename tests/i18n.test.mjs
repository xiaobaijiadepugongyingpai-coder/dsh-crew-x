import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as i18n from '../src/i18n.mjs';

beforeEach(() => {
  i18n.setLang('en');
});

test('getLang returns active validated locale and tracks setLang/withLang', () => {
  assert.equal(typeof i18n.getLang, 'function');
  assert.equal(i18n.getLang(), 'en');
  i18n.setLang('zh');
  assert.equal(i18n.getLang(), 'zh');
  i18n.setLang('invalid');
  assert.equal(i18n.getLang(), 'zh');
  const seenInside = i18n.withLang('en', () => i18n.getLang());
  assert.equal(seenInside, 'en');
  assert.equal(i18n.getLang(), 'zh');
});

test('setLang validates supported locales and ignores invalid input', () => {
  assert.equal(i18n.tr('中文', 'English'), 'English');
  assert.equal(i18n.setLang('zh'), 'zh');
  assert.equal(i18n.tr('中文', 'English'), '中文');

  for (const invalid of ['fr', 'zh-CN', '', null, undefined, 42, {}]) {
    assert.equal(i18n.setLang(invalid), 'zh', `invalid lang ${String(invalid)} must leave locale unchanged`);
  }
  assert.equal(i18n.setLang('en'), 'en');
  assert.equal(i18n.tr('中文', 'English'), 'English');
});

test('tr supports explicit per-call locale override without mutating global state', () => {
  i18n.setLang('en');
  assert.equal(i18n.tr('中文', 'English', 'zh'), '中文');
  assert.equal(i18n.tr('中文', 'English'), 'English');

  i18n.setLang('zh');
  assert.equal(i18n.tr('中文', 'English', 'en'), 'English');
  assert.equal(i18n.tr('中文', 'English'), '中文');

  // Invalid override falls back to current global locale.
  assert.equal(i18n.tr('中文', 'English', 'invalid'), '中文');
});

test('withLang scopes locale override and restores previous value even on throw', () => {
  i18n.setLang('en');
  const inside = i18n.withLang('zh', () => i18n.tr('中文', 'English'));
  assert.equal(inside, '中文');
  assert.equal(i18n.tr('中文', 'English'), 'English');

  assert.throws(() => {
    i18n.withLang('zh', () => {
      assert.equal(i18n.tr('中文', 'English'), '中文');
      throw new Error('boom');
    });
  }, /boom/);
  assert.equal(i18n.tr('中文', 'English'), 'English');

  // Invalid locale in withLang leaves active locale untouched.
  assert.equal(i18n.withLang('es', () => i18n.tr('中文', 'English')), 'English');
});
