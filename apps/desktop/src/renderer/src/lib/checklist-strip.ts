import {
  countResolvedChecklistItems,
  isChecklistResolved,
  type Checklist,
} from '@singularity/contracts';

export interface ChecklistStripSummary {
  totalCount: number;
  resolvedCount: number;
  isResolved: boolean;
  previewText: string;
}

export function buildChecklistStripSummary(
  checklist: Checklist | null | undefined,
): ChecklistStripSummary | null {
  if (!checklist || checklist.items.length === 0) {
    return null;
  }

  const totalCount = checklist.items.length;
  const resolvedCount = countResolvedChecklistItems(checklist);
  const isResolved = isChecklistResolved(checklist);

  let previewText: string;
  if (isResolved) {
    previewText = `All ${totalCount} done`;
  } else {
    const inProgress = checklist.items.find((item) => item.status === 'in_progress');
    const pendingOrFailed = checklist.items.find(
      (item) => item.status === 'pending' || item.status === 'failed',
    );
    previewText = (inProgress ?? pendingOrFailed ?? checklist.items[0]!).title;
  }

  return {
    totalCount,
    resolvedCount,
    isResolved,
    previewText,
  };
}

export function resolveChecklistExpanded(params: {
  manualExpanded: boolean | null;
  compact: boolean;
  isResolved: boolean;
}): boolean {
  if (params.manualExpanded !== null) {
    return params.manualExpanded;
  }
  if (params.compact) {
    return false;
  }
  if (params.isResolved) {
    return false;
  }
  return true;
}

export function shouldAutoCollapseOnUpdate(
  prevResolved: boolean | null,
  nextResolved: boolean,
): boolean {
  return prevResolved === false && nextResolved === true;
}

export function shouldResetChecklistManualExpanded(params: {
  prevResetKey: string | null;
  nextResetKey: string;
  prevHadChecklist: boolean;
  nextHadChecklist: boolean;
  prevResolved: boolean | null;
  nextResolved: boolean | null;
}): boolean {
  if (params.prevResetKey !== null && params.prevResetKey !== params.nextResetKey) {
    return true;
  }
  if (!params.prevHadChecklist && params.nextHadChecklist) {
    return true;
  }
  if (
    params.nextResolved !== null &&
    shouldAutoCollapseOnUpdate(params.prevResolved, params.nextResolved)
  ) {
    return true;
  }
  return false;
}

export function canDismissChecklist(params: {
  isRunning: boolean;
  hasOnDismiss: boolean;
}): boolean {
  return !params.isRunning && params.hasOnDismiss;
}
