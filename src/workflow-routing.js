import { compareWorkflowEvidence, WORKFLOW_DEFAULTS } from './workflow-evidence.js';

export function resolveWorkflowCoverage(catalog, coverage, proposal, owner) {
  const hold = reason => ({ status: 'needs_review', reason });
  if (!Array.isArray(coverage) || coverage.length !== catalog.length) return hold('workflow_candidate_coverage_unresolved');
  for (let index = 0; index < catalog.length; index++) {
    const base = catalog[index];
    const match = coverage[index];
    if (!match || Object.keys(match).length !== 3 || match.uri !== base.uri ||
        !['complete', 'variant', 'distinct', 'uncertain'].includes(match.relation) || typeof match.quote !== 'string' ||
        match.quote.length > 500 || (match.relation !== 'uncertain' && (!match.quote.trim() ||
          ![base.bodyExcerpt, ...(base.support ?? []).map(file => file.excerpt)].some(text => text.includes(match.quote)))) ||
        (match.relation === 'distinct' && (base.truncated || base.supportIncomplete))) {
      return hold('workflow_candidate_coverage_unresolved');
    }
  }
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
