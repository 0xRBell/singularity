import { z } from 'zod';

export const ChecklistItemStatusSchema = z.enum([
  'pending',
  'in_progress',
  'completed',
  'skipped',
  'failed',
]);
export type ChecklistItemStatus = z.infer<typeof ChecklistItemStatusSchema>;

export const ChecklistItemSchema = z.object({
  title: z.string().min(1),
  status: ChecklistItemStatusSchema,
});
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

export const ChecklistSchema = z.object({
  items: z.array(ChecklistItemSchema).min(1),
  actorBotId: z.string().nullable().default(null),
  actorBotSlug: z.string().nullable().default(null),
  turnId: z.string().nullable().default(null),
  updatedAt: z.string().datetime(),
});
export type Checklist = z.infer<typeof ChecklistSchema>;

export function isChecklistItemResolved(status: ChecklistItemStatus): boolean {
  return status === 'completed' || status === 'skipped';
}

export function isChecklistResolved(checklist: Checklist | null | undefined): boolean {
  return Boolean(
    checklist &&
      checklist.items.length > 0 &&
      checklist.items.every((item) => isChecklistItemResolved(item.status)),
  );
}

export function countResolvedChecklistItems(checklist: Checklist): number {
  let count = 0;
  for (const item of checklist.items) {
    if (isChecklistItemResolved(item.status)) {
      count += 1;
    }
  }
  return count;
}

export function finalizeChecklistInFlight(
  checklist: Checklist,
  terminal: 'pending' | 'failed',
  nowIso: string,
): Checklist | null {
  let changed = false;
  const nextItems = checklist.items.map((item): ChecklistItem => {
    if (item.status === 'in_progress') {
      changed = true;
      return { ...item, status: terminal };
    }
    return { ...item };
  });
  if (!changed) {
    return null;
  }
  return {
    ...checklist,
    items: nextItems,
    updatedAt: nowIso,
  };
}

export function areChecklistItemsEqual(
  a: readonly ChecklistItem[],
  b: readonly ChecklistItem[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.title !== b[i]!.title || a[i]!.status !== b[i]!.status) {
      return false;
    }
  }
  return true;
}
