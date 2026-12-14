export interface GroupCadenceInfo {
  id: number;
  name: string;
  intervalDays: number;
  pausedUntil?: string | null;
}

export interface ContactCadenceInput {
  id: number;
  fullName: string;
  keepInTouch: boolean;
  customIntervalDays?: number | null;
  lastContactedAt?: string | null;
  snoozedUntil?: string | null;
  pausedUntil?: string | null;
  createdAt: string;
  groups: GroupCadenceInfo[];
}

export type CadenceStatus = 'overdue' | 'due_today' | 'due_soon' | 'on_track' | 'paused' | 'untracked';

export interface EvaluatedContactCadence {
  contactId: number;
  effectiveIntervalDays: number;
  daysSinceContact: number;
  daysUntilDue: number;
  nextDueDate: string; // YYYY-MM-DD
  progressPercent: number; // 0 to 100
  warmthRatio?: number; // daysSinceContact / effectiveIntervalDays
  status: CadenceStatus;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function isGloballyPaused(
  globalPausedUntil?: string | null,
  referenceDate: Date = new Date()
): boolean {
  if (!globalPausedUntil || !globalPausedUntil.trim()) return false;
  const parsed = new Date(globalPausedUntil);
  if (Number.isNaN(parsed.getTime())) return false;
  return toStartOfDayUTC(parsed) > toStartOfDayUTC(referenceDate);
}

export function toStartOfDayUTC(dateStrOrDate: string | Date): Date {
  const d = typeof dateStrOrDate === 'string' ? new Date(dateStrOrDate) : dateStrOrDate;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export function formatDateYYYYMMDD(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Calculates the effective reminder interval in days:
 * 1. Per-contact custom override takes priority.
 * 2. Otherwise, shortest interval among assigned active groups.
 * 3. Fallback default is 30 days.
 */
export function calculateEffectiveIntervalDays(
  customIntervalDays: number | null | undefined,
  groups: GroupCadenceInfo[],
  referenceDate: Date = new Date()
): number {
  if (customIntervalDays && customIntervalDays > 0) {
    return customIntervalDays;
  }

  const refDay = toStartOfDayUTC(referenceDate);
  const activeGroups = groups.filter((g) => {
    if (!g.pausedUntil) return true;
    return toStartOfDayUTC(g.pausedUntil) <= refDay;
  });

  const candidateGroups = activeGroups.length > 0 ? activeGroups : groups;
  const groupsWithCadence = candidateGroups.filter((g) => g.intervalDays && g.intervalDays > 0);
  if (groupsWithCadence.length > 0) {
    return Math.min(...groupsWithCadence.map((g) => g.intervalDays));
  }

  return 30;
}

export interface CadenceFuzzinessConfig {
  enabled: boolean;
  percent?: number;
}

export function computeFuzzyJitter(seed: string, maxJitterDays: number): number {
  if (maxJitterDays <= 0) return 0;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash |= 0;
  }
  const span = maxJitterDays * 2 + 1;
  return (Math.abs(hash) % span) - maxJitterDays;
}

/**
 * Evaluates a contact's cadence status, progress ring percentage, and next due date.
 */
export function evaluateContactCadence(
  contact: ContactCadenceInput,
  referenceDate: Date = new Date(),
  globalPausedUntil?: string | null,
  fuzziness?: CadenceFuzzinessConfig
): EvaluatedContactCadence {
  const refDay = toStartOfDayUTC(referenceDate);
  const effectiveIntervalDays = calculateEffectiveIntervalDays(
    contact.customIntervalDays,
    contact.groups,
    referenceDate
  );

  const anchorDateStr = contact.lastContactedAt || contact.createdAt;
  const anchorDay = toStartOfDayUTC(anchorDateStr);

  const daysSinceContact = Math.max(
    0,
    Math.floor((refDay.getTime() - anchorDay.getTime()) / MS_PER_DAY)
  );

  let intervalDaysWithFuzziness = effectiveIntervalDays;
  if (fuzziness?.enabled && effectiveIntervalDays >= 4) {
    const pct = Math.max(5, Math.min(50, fuzziness.percent ?? 15));
    const maxJitter = Math.max(1, Math.round(effectiveIntervalDays * (pct / 100)));
    const seed = `${contact.id}-${anchorDateStr}`;
    const jitter = computeFuzzyJitter(seed, maxJitter);
    intervalDaysWithFuzziness = Math.max(1, effectiveIntervalDays + jitter);
  }

  let rawNextDue = new Date(anchorDay.getTime() + intervalDaysWithFuzziness * MS_PER_DAY);

  if (contact.snoozedUntil) {
    const snoozeDay = toStartOfDayUTC(contact.snoozedUntil);
    rawNextDue = snoozeDay;
  }

  const daysUntilDue = Math.floor((rawNextDue.getTime() - refDay.getTime()) / MS_PER_DAY);
  const effectiveElapsed = Math.max(0, intervalDaysWithFuzziness - Math.max(0, daysUntilDue));
  const progressPercent =
    daysUntilDue <= 0
      ? 100
      : Math.min(100, Math.max(0, Math.round((effectiveElapsed / intervalDaysWithFuzziness) * 100)));
  const warmthRatio = Number((daysSinceContact / Math.max(1, effectiveIntervalDays)).toFixed(2));

  if (!contact.keepInTouch) {
    return {
      contactId: contact.id,
      effectiveIntervalDays,
      daysSinceContact,
      daysUntilDue,
      nextDueDate: formatDateYYYYMMDD(rawNextDue),
      progressPercent,
      warmthRatio,
      status: 'untracked',
    };
  }

  // Check global, contact-level, or all-group pause
  const isGlobalPaused = isGloballyPaused(globalPausedUntil, refDay);
  const isContactPaused =
    contact.pausedUntil && toStartOfDayUTC(contact.pausedUntil) > refDay;
  const areAllGroupsPaused =
    contact.groups.length > 0 &&
    contact.groups.every((g) => g.pausedUntil && toStartOfDayUTC(g.pausedUntil) > refDay);

  if (isGlobalPaused || isContactPaused || areAllGroupsPaused) {
    return {
      contactId: contact.id,
      effectiveIntervalDays,
      daysSinceContact,
      daysUntilDue,
      nextDueDate: formatDateYYYYMMDD(rawNextDue),
      progressPercent,
      warmthRatio,
      status: 'paused',
    };
  }

  let status: CadenceStatus = 'on_track';
  if (daysUntilDue < 0) {
    status = 'overdue';
  } else if (daysUntilDue === 0) {
    status = 'due_today';
  } else if (daysUntilDue <= 3 || progressPercent >= 80) {
    status = 'due_soon';
  }

  return {
    contactId: contact.id,
    effectiveIntervalDays,
    daysSinceContact,
    daysUntilDue,
    nextDueDate: formatDateYYYYMMDD(rawNextDue),
    progressPercent,
    warmthRatio,
    status,
  };
}

/**
 * Daily Calm Budget & Warmth Ranking:
 * - Ranks ready contacts (overdue + due_today) by warmth drift (warmthRatio descending,
 *   then daysSinceContact descending) so higher-frequency relationships that have drifted
 *   proportionally further surface first.
 * - Enforces a strict daily budget (strictCap defaults to true) so backlogs never flood
 *   the user after busy weeks or vacation.
 */
export function applySmartSpreading(
  evaluated: EvaluatedContactCadence[],
  maxDailyDue: number,
  options?: {
    strictCap?: boolean;
    excludeContactIds?: Set<number> | number[];
    offset?: number;
  }
): {
  surfacedToday: EvaluatedContactCadence[];
  deferredToTomorrow: EvaluatedContactCadence[];
  totalReadyCount: number;
} {
  const excluded =
    options?.excludeContactIds instanceof Set
      ? options.excludeContactIds
      : new Set(options?.excludeContactIds ?? []);

  const compareByWarmth = (a: EvaluatedContactCadence, b: EvaluatedContactCadence) => {
    const ratioA =
      typeof a.warmthRatio === 'number'
        ? a.warmthRatio
        : a.daysSinceContact / Math.max(1, a.effectiveIntervalDays);
    const ratioB =
      typeof b.warmthRatio === 'number'
        ? b.warmthRatio
        : b.daysSinceContact / Math.max(1, b.effectiveIntervalDays);
    if (ratioB !== ratioA) return ratioB - ratioA;
    if (b.daysSinceContact !== a.daysSinceContact) return b.daysSinceContact - a.daysSinceContact;
    return a.contactId - b.contactId;
  };

  const ready = evaluated
    .filter((c) => (c.status === 'overdue' || c.status === 'due_today') && !excluded.has(c.contactId))
    .sort(compareByWarmth);

  const safeCap = Math.max(1, maxDailyDue || 2);
  const strictCap = options?.strictCap ?? true;
  const startOffset = Math.max(0, options?.offset ?? 0);

  if (strictCap) {
    const surfacedToday = ready.slice(startOffset, startOffset + safeCap);
    const deferredToTomorrow = [
      ...ready.slice(0, startOffset),
      ...ready.slice(startOffset + safeCap),
    ];
    return {
      surfacedToday,
      deferredToTomorrow,
      totalReadyCount: ready.length,
    };
  }

  const overdue = ready.filter((c) => c.status === 'overdue');
  const dueToday = ready.filter((c) => c.status === 'due_today');
  const remainingSlots = Math.max(0, safeCap - overdue.length);
  const acceptedDueToday = dueToday.slice(0, remainingSlots);
  const deferredToTomorrow = dueToday.slice(remainingSlots);

  return {
    surfacedToday: [...overdue, ...acceptedDueToday],
    deferredToTomorrow,
    totalReadyCount: ready.length,
  };
}

/**
 * Relationship Health Score (%):
 * Percentage of active tracked contacts that are not overdue.
 */
export function calculateRelationshipHealthScore(evaluated: EvaluatedContactCadence[]): {
  scorePercent: number;
  onTrackCount: number;
  totalTrackedCount: number;
  overdueCount: number;
} {
  const active = evaluated.filter((c) => c.status !== 'untracked' && c.status !== 'paused');
  const totalTrackedCount = active.length;
  if (totalTrackedCount === 0) {
    return { scorePercent: 100, onTrackCount: 0, totalTrackedCount: 0, overdueCount: 0 };
  }

  const overdueCount = active.filter((c) => c.status === 'overdue').length;
  const onTrackCount = totalTrackedCount - overdueCount;
  const scorePercent = Math.round((onTrackCount / totalTrackedCount) * 100);

  return {
    scorePercent,
    onTrackCount,
    totalTrackedCount,
    overdueCount,
  };
}
