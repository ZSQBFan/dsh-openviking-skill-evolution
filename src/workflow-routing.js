import { compareWorkflowEvidence, WORKFLOW_DEFAULTS } from './workflow-evidence.js';
import { isReviewObject, reviewIssue, reviewPath, reviewValidationError } from './review-correction.js';

export function validateWorkflowCoverage(catalog, coverage) {
  if (!Array.isArray(coverage) || coverage.length !== catalog.length) {
    throw reviewValidationError('reviewer_coverage_invalid', [reviewIssue('/coverage', coverage,
      `One coverage entry for each of the ${catalog.length} catalog bases, in their listed order.`, 'Supply the coverage array for the entire catalog.')]);
  }
  const issues = [];
  const extraFields = [];
  for (const [index, base] of catalog.entries()) {
    const entry = coverage[index];
    const path = reviewPath('coverage', index);
    if (!isReviewObject(entry)) {
      issues.push(reviewIssue(path, entry, 'An object with uri, relation, and quote.', 'Supply the coverage entry for this base.'));
      continue;
    }
    for (const key of Object.keys(entry).filter(key => !['uri', 'relation', 'quote'].includes(key))) {
      extraFields.push(reviewIssue(reviewPath('coverage', index, key), entry[key], 'Only uri, relation, and quote in a coverage entry.',
        'Map supported information to an allowed field where it fits, then remove the extra field.'));
    }
    if (entry.uri !== base.uri) issues.push(reviewIssue(`${path}/uri`, entry.uri, base.uri, 'Copy the URI of the base at this position.'));
    if (!['complete', 'variant', 'distinct', 'uncertain'].includes(entry.relation) ||
        (entry.relation === 'distinct' && (base.truncated || base.supportIncomplete))) {
      issues.push(reviewIssue(`${path}/relation`, entry.relation, 'A supported complete, variant, distinct, or uncertain relation.',
        'Select uncertain when the excerpts are insufficient. Distinct requires complete excerpts.'));
    }
    const validQuote = typeof entry.quote === 'string' && entry.quote.length <= 500 && (entry.relation === 'uncertain' ||
      (entry.quote.trim() && [base.bodyExcerpt, ...(base.support ?? []).map(file => file.excerpt)].some(text => text.includes(entry.quote))));
    if (!validQuote) issues.push(reviewIssue(`${path}/quote`, entry.quote, 'An exact excerpt of at most 500 characters. Empty is allowed for uncertain.',
      'Copy an exact excerpt from the listed base or a supplied support file.'));
  }
  if (extraFields.length || issues.length) throw reviewValidationError('reviewer_coverage_invalid', [...extraFields, ...issues],
    { mode: extraFields.length ? 'rewrite' : 'fields' });
}

export function resolveWorkflowCoverage(coverage, proposal, owner) {
  const hold = reason => ({ status: 'needs_review', reason });
  for (const match of coverage) {
    if (match.relation === 'uncertain') return hold('workflow_candidate_coverage_unresolved');
    if (match.relation === 'complete') return { status: 'no_change', reason: 'workflow_covered', uri: match.uri };
    if (match.relation === 'variant') {
      if (!owner || !match.uri.startsWith(`viking://user/${owner}/skills/`)) {
        return hold('workflow_candidate_read_only');
      }
      return proposal?.action === 'patch' && proposal.uri === match.uri ? null : hold('workflow_patch_required');
    }
  }
  return !proposal || proposal.action === 'create' ? null : hold('workflow_candidate_coverage_unresolved');
}

export function routeWorkflowSkill({ evidence, candidates = [], repeated = false, candidateLimit = WORKFLOW_DEFAULTS.semanticCandidateLimit } = {}) {
  if (!evidence || evidence.status !== 'completed' || !evidence.outcomeEvidence?.length) {
    return { action: 'needs_review', reason: 'success_evidence_required', candidates: [] };
  }
  const usable = candidates.filter(candidate => candidate && candidate.readStatus !== 'unusable' && candidate.body);
  if (!candidates.length && !repeated) return { action: 'needs_review', reason: 'repeated_threshold_not_reached', candidates: [] };
  if (candidates.some(candidate => candidate.readStatus === 'unusable' || candidate.status === 'needs_review')) {
    return { action: 'needs_review', reason: 'candidate_readback_incomplete', candidates: candidates.slice(0, candidateLimit) };
  }
  const comparisons = usable.slice(0, candidateLimit).map(candidate => ({
    candidate,
    comparison: candidate.evidence ? compareWorkflowEvidence(evidence, candidate.evidence) : { classification: 'uncertain', confidence: 0, reason: 'candidate_evidence_missing' },
  }));
  const same = comparisons.find(item => item.comparison.classification === 'same');
  if (same) {
    const missingVariant = same.candidate.coverage === 'variant' || same.candidate.missingVariant === true;
    return { action: missingVariant ? 'patch' : 'no_change', reason: 'existing_skill_covers_workflow', coveredBy: same.candidate.uri,
      confidence: same.comparison.confidence, comparisons };
  }
  if (comparisons.some(item => item.comparison.classification === 'uncertain')) {
    return { action: 'needs_review', reason: 'semantic_comparison_uncertain', candidates: comparisons };
  }
  if (!repeated) return { action: 'needs_review', reason: 'repeated_threshold_not_reached', candidates: comparisons };
  return { action: 'create', reason: 'no_existing_skill_covers_workflow', candidates: comparisons };
}
