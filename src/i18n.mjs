// @ts-check
// Server-side locale for strings that reach the user: connectivity-test
// reports, model-list labels, error messages and the vision transcription.
//
// The panel owns the authoritative locale (DSH's setting may be absent, in
// which case the browser decides), so it passes `lang` with every request and
// the hub calls setLang(). The host's durable setting seeds the initial value
// for paths with no request behind them, such as the pasted-image pre-step.

const SUPPORTED_LANGS = new Set(['en', 'zh']);
let LANG = 'en';

/**
 * Return the active server-side locale ('en' | 'zh').
 * Used by cache keys (e.g. multimodal model-list cache) to stay locale-aware.
 * @returns {'en' | 'zh'}
 */
export function getLang() {
  return /** @type {'en' | 'zh'} */ (LANG);
}

/**
 * Validate and set the default server-side locale ('en' | 'zh').
 * Unsupported values leave the active locale unchanged.
 * @param {unknown} lang
 * @returns {'en' | 'zh'}
 */
export function setLang(lang) {
  if (typeof lang === 'string' && SUPPORTED_LANGS.has(lang)) {
    LANG = /** @type {'en' | 'zh'} */ (lang);
  }
  return /** @type {'en' | 'zh'} */ (LANG);
}

/**
 * Run `fn` with a temporary locale override, restoring the previous locale
 * unconditionally so concurrent or failing calls cannot leak state.
 * @template T
 * @param {unknown} lang
 * @param {() => T} fn
 * @returns {T}
 */
export function withLang(lang, fn) {
  const prev = LANG;
  if (typeof lang === 'string' && SUPPORTED_LANGS.has(lang)) {
    LANG = /** @type {'en' | 'zh'} */ (lang);
  }
  try {
    return fn();
  } finally {
    LANG = prev;
  }
}

/**
 * Pick the string for the given (or active) locale. Both branches are cheap literals.
 * @param {string} zh
 * @param {string} en
 * @param {unknown} [lang]
 * @returns {string}
 */
export function tr(zh, en, lang) {
  const effective = (typeof lang === 'string' && SUPPORTED_LANGS.has(lang)) ? lang : LANG;
  return effective === 'zh' ? zh : en;
}
