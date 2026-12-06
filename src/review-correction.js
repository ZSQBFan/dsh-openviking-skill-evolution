import { isDeepStrictEqual } from 'node:util';
import { reviewDiagnosticDetail, reviewDiagnosticError, reviewStreamErrorCode } from './review-errors.js';

export const MAX_REVIEW_CORRECTIONS = 3;
export const isReviewObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const reviewPath = (...parts) => parts.map(part => `/${String(part).replaceAll('~', '~0').replaceAll('/', '~1')}`).join('');

// Feedback is only sent to the reviewer. The trace uses separate, content-free diagnostics.
const feedbackByError = new WeakMap();

export function reviewIssue(path, value, expected, correction) {
  const text = JSON.stringify(value);
  const actual = text === undefined ? 'missing' : text.length <= 240 ? text : `${text.slice(0, 240)}… (${text.length} characters)`;
  return { path, actual, expected, correction };
}

export function reviewValidationError(code, issues, { mode = 'fields', detail } = {}) {
  const error = reviewDiagnosticError(code, detail);
  feedbackByError.set(error, { mode, issues: issues.map(issue => ({ ...issue, code })) });
  return error;
}

export function validateReviewChecks(checks) {
  let firstError;
  const issues = [];
  let mode = 'fields';
  for (const check of checks) {
    try { check(); }
    catch (error) {
      const feedback = feedbackByError.get(error);
      if (!feedback) throw error;
      firstError ??= error;
      issues.push(...feedback.issues);
      if (feedback.mode === 'rewrite') mode = 'rewrite';
    }
  }
  if (firstError) {
    feedbackByError.set(firstError, { mode, issues });
    throw firstError;
  }
}

export function reviewCorrection(error, draft, output, previous) {
  const feedback = feedbackByError.get(error);
  if (!feedback) return;
  const { mode, issues } = feedback;
  // An invalid repair response must not replace the draft or expand its allowed paths.
  if (previous && (mode === 'retry' || (previous.repair_mode !== 'regenerate' && mode === 'regenerate'))) {
    return { ...previous, validation_feedback: [...previous.validation_feedback.filter(issue => issue.code !== 'reviewer_correction_invalid' &&
      !['reviewer_output_not_json', 'reviewer_output_not_object', 'reviewer_output_too_large', 'reviewer_output_truncated'].includes(issue.code)), ...issues] };
  }
  const repairMode = draft === undefined ? 'regenerate' : mode;
  return { repair_mode: repairMode, original_decision: draft ?? output ?? '', validation_feedback: issues,
    allowed_paths: repairMode === 'fields' ? [...new Set(issues.map(issue => issue.path))] : [] };
}

const owns = (node, key) => node != null && typeof node === 'object' && Object.hasOwn(node, key);

function invalidCorrection(path, value, expected, correction) {
  return reviewValidationError('reviewer_correction_invalid', [reviewIssue(path, value, expected, correction)], { mode: 'retry' });
}

function applyPatches(draft, response, allowed) {
  if (Object.keys(response).length !== 1 || !Array.isArray(response.patches) || !response.patches.length) {
    throw invalidCorrection('', response, 'A JSON object containing only a nonempty patches array, or a complete corrected result.',
      'Use {"patches":[{"path":"/field","value":...}]} or return the complete corrected result.');
  }
  const merged = structuredClone(draft);
  const paths = [];
  for (const [index, patch] of response.patches.entries()) {
    const location = reviewPath('patches', index);
    if (!isReviewObject(patch) || Object.keys(patch).length !== 2 || !Object.hasOwn(patch, 'value')) {
      throw invalidCorrection(location, patch, 'An object containing path and value.', 'Supply both keys and remove any other keys.');
    }
    const { path, value } = patch;
    if (!allowed.includes(path) || paths.some(other => path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`))) {
      throw invalidCorrection(`${location}/path`, path, `One unique, non-overlapping path from ${JSON.stringify(allowed)}.`,
        'Use a path from allowed_paths once.');
    }
    paths.push(path);
    const keys = path.slice(1).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
    const key = keys.pop();
    const parent = keys.reduce((node, part) => owns(node, part) ? node[part] : undefined, merged);
    if (!isReviewObject(parent) && !(Array.isArray(parent) && /^(0|[1-9]\d*)$/.test(key) && Number(key) <= parent.length)) {
      throw invalidCorrection(`${location}/path`, path, 'An existing parent object or array and a valid array index.',
        'Use a valid target in the original draft.');
    }
    Object.defineProperty(parent, key, { value, writable: true, enumerable: true, configurable: true });
  }
  return merged;
}

function checkWholeResult(before, after, allowed, parts = [], insideAllowed = false) {
  if (isDeepStrictEqual(before, after)) return;
  const path = reviewPath(...parts);
  const mayChange = insideAllowed || allowed.includes(path);
  const sameContainer = (isReviewObject(before) && isReviewObject(after)) || (Array.isArray(before) && Array.isArray(after));
  if (sameContainer) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (!owns(after, key)) throw invalidCorrection(reviewPath(...parts, key), undefined, 'The original field to remain present.',
        'Keep the original field, or replace an allowed parent explicitly with a field patch.');
      checkWholeResult(owns(before, key) ? before[key] : undefined, after[key], allowed, [...parts, key], mayChange);
    }
    return;
  }
  if (!mayChange) throw invalidCorrection(path, after, 'The original value at a path outside allowed_paths.',
    'Restore this field to its value in original_decision.');
}

export function applyReviewCorrection(draft, response, allowed) {
  if (Object.hasOwn(response, 'patches') || !Object.hasOwn(response, 'decision')) return applyPatches(draft, response, allowed);
  checkWholeResult(draft, response, allowed);
  return response;
}

export function reviewAttemptSummary(trace, attempt, correction, error, signal) {
  const { finish, output } = trace.snapshot();
  return { attempt, mode: correction?.repair_mode, finish, output, ...(error && { errorCode: reviewStreamErrorCode(error, signal) }) };
}
