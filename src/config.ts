/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
export interface SleepWindow {
  start: string;
  end: string;
  // ISO weekdays, Monday=1 through Sunday=7. Omitted means every day (legacy).
  // Both ends are inclusive; a reversed range wraps across Sunday.
  startDay?: number;
  endDay?: number;
}
export type MotivationVariantKey = 'night' | 'morning' | 'longSilence' | 'unanswered';
export const motivationVariantKeys: MotivationVariantKey[] = ['night', 'morning', 'longSilence', 'unanswered'];
export type SelfWakeTier = 'strict' | 'standard' | 'loose' | 'custom';
export type RhythmPreset = 'eco' | 'balanced' | 'active' | 'unlimited';
export interface SelfWakeGuard {
  minLeadMinutes: number;
  maxHorizonHours: number;
  dailyQuota: number;
  noActionResultLimit: number;
}
/** Fixed tiers; `custom` uses the four numeric fields stored on Settings as-is. */
export const selfWakeTiers: Record<Exclude<SelfWakeTier, 'custom'>, SelfWakeGuard> = {
  strict: { minLeadMinutes: 30, maxHorizonHours: 12, dailyQuota: 2, noActionResultLimit: 1 },
  standard: { minLeadMinutes: 10, maxHorizonHours: 24, dailyQuota: 4, noActionResultLimit: 2 },
  loose: { minLeadMinutes: 5, maxHorizonHours: 72, dailyQuota: 8, noActionResultLimit: 3 },
};
export interface Settings {
  schema: 1;
  enabled: boolean;
  allowSelfWake: boolean;
  selfWakeDuringSleep: boolean;
  mode: 'fixed' | 'adaptive';
  intervalMinutes: number;
  probability: number;
  recentMinutes: number;
  recentMultiplier: number;
  distantMinutes: number;
  distantMultiplier: number;
  // 0 disables the post-judgment refractory window.
  refractoryMinutes: number;
  refractoryMultiplier: number;
  // 0 means unlimited / disabled for each budget knob.
  dailyJudgmentLimit: number;
  dailyProactiveLimit: number;
  minProactiveGapMinutes: number;
  // unansweredBackoff = 1 or steps = 0 disables the unanswered damping.
  unansweredBackoff: number;
  unansweredBackoffSteps: number;
  failureRetryMinutes: number;
  selfWakeTier: SelfWakeTier;
  selfWakeMinLeadMinutes: number;
  selfWakeMaxHorizonHours: number;
  selfWakeDailyQuota: number;
  selfWakeNoActionLimit: number;
  preferredAtReminder: boolean;
  motivationVariants: Record<MotivationVariantKey, string>;
  timezone: string;
  sleep: SleepWindow[];
  motivation: string;
}
type RhythmSettings = Pick<Settings,
  'mode' | 'intervalMinutes' | 'probability' | 'recentMinutes' | 'recentMultiplier' | 'distantMinutes' | 'distantMultiplier' |
  'refractoryMinutes' | 'refractoryMultiplier' | 'dailyJudgmentLimit' | 'dailyProactiveLimit' | 'minProactiveGapMinutes' |
  'unansweredBackoff' | 'unansweredBackoffSteps'>;
/** One-click rhythm presets. `unlimited` removes every cap, gap, backoff and refractory window. */
export const rhythmPresets: Record<RhythmPreset, RhythmSettings> = {
  eco: {
    mode: 'adaptive', intervalMinutes: 60, probability: 0.1, recentMinutes: 30, recentMultiplier: 0.1, distantMinutes: 360, distantMultiplier: 1.5,
    refractoryMinutes: 20, refractoryMultiplier: 0.1,
    dailyJudgmentLimit: 6, dailyProactiveLimit: 1, minProactiveGapMinutes: 240, unansweredBackoff: 0.5, unansweredBackoffSteps: 3,
  },
  balanced: {
    mode: 'adaptive', intervalMinutes: 30, probability: 0.2, recentMinutes: 20, recentMultiplier: 0.15, distantMinutes: 360, distantMultiplier: 1.5,
    refractoryMinutes: 10, refractoryMultiplier: 0.15,
    dailyJudgmentLimit: 12, dailyProactiveLimit: 3, minProactiveGapMinutes: 60, unansweredBackoff: 0.5, unansweredBackoffSteps: 3,
  },
  active: {
    mode: 'adaptive', intervalMinutes: 15, probability: 0.35, recentMinutes: 15, recentMultiplier: 0.2, distantMinutes: 240, distantMultiplier: 1.6,
    refractoryMinutes: 5, refractoryMultiplier: 0.2,
    dailyJudgmentLimit: 24, dailyProactiveLimit: 6, minProactiveGapMinutes: 20, unansweredBackoff: 0.6, unansweredBackoffSteps: 3,
  },
  unlimited: {
    mode: 'adaptive', intervalMinutes: 30, probability: 0.2, recentMinutes: 20, recentMultiplier: 0.15, distantMinutes: 360, distantMultiplier: 1.5,
    refractoryMinutes: 0, refractoryMultiplier: 1,
    dailyJudgmentLimit: 0, dailyProactiveLimit: 0, minProactiveGapMinutes: 0, unansweredBackoff: 1, unansweredBackoffSteps: 0,
  },
};
export const defaults: Settings = {
  schema: 1, enabled: false, allowSelfWake: false, selfWakeDuringSleep: false,
  mode: 'fixed', intervalMinutes: 30, probability: 0.2,
  recentMinutes: 20, recentMultiplier: 0.15, distantMinutes: 360, distantMultiplier: 1.5,
  refractoryMinutes: 10, refractoryMultiplier: 0.15,
  dailyJudgmentLimit: 0, dailyProactiveLimit: 0, minProactiveGapMinutes: 0,
  unansweredBackoff: 0.5, unansweredBackoffSteps: 3,
  failureRetryMinutes: 3,
  selfWakeTier: 'standard', selfWakeMinLeadMinutes: 10, selfWakeMaxHorizonHours: 24, selfWakeDailyQuota: 4, selfWakeNoActionLimit: 2,
  preferredAtReminder: true,
  motivationVariants: { night: '', morning: '', longSilence: '', unanswered: '' },
  timezone: 'Asia/Shanghai', sleep: [],
  motivation: '我现在要不要做点什么？结合当前情况、人格和记忆，自行决定。已有意图只是可选方向，没有意图也可以行动，也可以选择暂不行动。',
};
const bounded = (v: unknown, lo: number, hi: number, name: string) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw Error(`${name}应在 ${lo}–${hi} 之间`);
  return v;
};
const integer = (v: unknown, lo: number, hi: number, name: string) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) throw Error(`${name}应为 ${lo}–${hi} 的整数`);
  return v;
};
export function settings(input: unknown): Settings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('配置必须是对象');
  // 0.1.2 briefly exposed a separate permission selector. It no longer controls
  // autonomous calls; discard the obsolete field while retaining other settings.
  const stored = { ...input } as Record<string, unknown>;
  delete stored.permission;
  // Selecting a fixed self-wake tier without explicit numbers applies that tier.
  const tier = stored.selfWakeTier;
  if (typeof tier === 'string' && tier in selfWakeTiers) {
    const guard = selfWakeTiers[tier as keyof typeof selfWakeTiers];
    if (stored.selfWakeMinLeadMinutes === undefined) stored.selfWakeMinLeadMinutes = guard.minLeadMinutes;
    if (stored.selfWakeMaxHorizonHours === undefined) stored.selfWakeMaxHorizonHours = guard.maxHorizonHours;
    if (stored.selfWakeDailyQuota === undefined) stored.selfWakeDailyQuota = guard.dailyQuota;
    if (stored.selfWakeNoActionLimit === undefined) stored.selfWakeNoActionLimit = guard.noActionResultLimit;
  }
  const x = { ...defaults, ...stored } as Settings;
  if (x.schema !== 1) throw Error('不支持的配置版本');
  if (typeof x.enabled !== 'boolean' || !['fixed', 'adaptive'].includes(x.mode)) throw Error('唤醒开关或模式无效');
  if (typeof x.allowSelfWake !== 'boolean' || typeof x.selfWakeDuringSleep !== 'boolean') throw Error('自行安排唤醒和睡眠例外必须是开关');
  bounded(x.intervalMinutes, 1, 1440, '平均检查间隔（分钟）');
  bounded(x.probability, 0, 1, '基础概率');
  bounded(x.recentMinutes, 0, 10080, '近期阈值');
  bounded(x.distantMinutes, 1, 43200, '长时间阈值');
  if (x.distantMinutes <= x.recentMinutes) throw Error('长时间阈值必须大于近期阈值');
  bounded(x.recentMultiplier, 0, 1, '近期概率系数');
  bounded(x.distantMultiplier, 1, 10, '长时间概率系数');
  bounded(x.refractoryMinutes, 0, 1440, '判断后不应期（分钟）');
  bounded(x.refractoryMultiplier, 0, 1, '不应期概率系数');
  integer(x.dailyJudgmentLimit, 0, 500, '每日自动判断上限');
  integer(x.dailyProactiveLimit, 0, 100, '每日主动消息上限');
  integer(x.minProactiveGapMinutes, 0, 10080, '两次主动消息最小间隔（分钟）');
  bounded(x.unansweredBackoff, 0.05, 1, '未回应退避系数');
  integer(x.unansweredBackoffSteps, 0, 10, '未回应退避步数');
  if (x.unansweredBackoffSteps > 0 && x.unansweredBackoff >= 1) throw Error('未回应退避系数须小于 1 才会生效；要关闭请把步数设为 0');
  bounded(x.failureRetryMinutes, 0, 60, '失败重试延迟（分钟）');
  if (!['strict', 'standard', 'loose', 'custom'].includes(x.selfWakeTier)) throw Error('自行唤醒挡位无效');
  integer(x.selfWakeMinLeadMinutes, 0, 1440, '自行唤醒最小提前量（分钟）');
  integer(x.selfWakeMaxHorizonHours, 1, 720, '自行唤醒最长前瞻（小时）');
  integer(x.selfWakeDailyQuota, 0, 50, '每日自行唤醒上限');
  integer(x.selfWakeNoActionLimit, 0, 10, '连续未行动上限');
  if (x.selfWakeMinLeadMinutes >= x.selfWakeMaxHorizonHours * 60) throw Error('自行唤醒最小提前量须小于最长前瞻');
  if (typeof x.preferredAtReminder !== 'boolean') throw Error('计划时间提醒必须是开关');
  if (typeof x.motivationVariants !== 'object' || x.motivationVariants === null || Array.isArray(x.motivationVariants)) throw Error('分场景动机文案格式无效');
  const variants = {} as Record<MotivationVariantKey, string>;
  for (const key of motivationVariantKeys) {
    const value = (x.motivationVariants as Record<string, unknown>)[key] ?? '';
    if (typeof value !== 'string' || [...value].length > 500) throw Error('分场景动机文案须为不超过 500 字的字符串');
    variants[key] = value;
  }
  x.motivationVariants = variants;
  if (typeof x.timezone !== 'string' || x.timezone.length > 100) throw Error('时区无效');
  try { new Intl.DateTimeFormat('en', { timeZone: x.timezone }).format(0); } catch { throw Error('时区无效'); }
  if (!Array.isArray(x.sleep) || x.sleep.length > 16) throw Error('睡眠时段最多16组');
  x.sleep = x.sleep.map(w => {
    if (!w || typeof w !== 'object' || typeof w.start !== 'string' || typeof w.end !== 'string' ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(w.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(w.end)) throw Error('睡眠时间请填写 HH:mm');
    if (w.start === w.end) throw Error('入睡和醒来时间不能相同；不设睡眠请移除此时段');
    if (w.startDay === undefined && w.endDay === undefined) return { start: w.start, end: w.end };
    if (!Number.isInteger(w.startDay) || !Number.isInteger(w.endDay) || w.startDay! < 1 || w.startDay! > 7 || w.endDay! < 1 || w.endDay! > 7)
      throw Error('星期范围需同时选择开始和结束星期（周一至周日）');
    return { start: w.start, end: w.end, startDay: w.startDay, endDay: w.endDay };
  });
  if (typeof x.motivation !== 'string' || !x.motivation.trim() || [...x.motivation].length > 1500) throw Error('动机文案须为1–1500字');
  return structuredClone(x);
}
export function sleeping(config: Settings, at: number) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: config.timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const value = (type: string) => Number(parts.find(p => p.type === type)?.value);
  const minute = value('hour') * 60 + value('minute');
  const day = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].indexOf(parts.find(p => p.type === 'weekday')!.value) + 1;
  const minutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  return config.sleep.some(w => {
    const a = minutes(w.start), b = minutes(w.end);
    // Early hours belong to the previous evening, not today's weekly rule.
    const sleepDay = a > b && minute < b ? (day === 1 ? 7 : day - 1) : day;
    const from = w.startDay ?? 1, to = w.endDay ?? 7;
    const inDays = from <= to ? sleepDay >= from && sleepDay <= to : sleepDay >= from || sleepDay <= to;
    return inDays && (a < b ? minute >= a && minute < b : minute >= a || minute < b);
  });
}
export interface ProbabilityClock {
  /** Last human-side activity (message, reply or user-driven tool use). Never the plugin's own judgment. */
  humanActivityAt: number | null;
  /** When the previous autonomous judgment ended, including no_action and failures. */
  lastWakeAt: number | null;
  /** Consecutive proactive contacts without any human reply. */
  unansweredStreak?: number;
}
export interface ProbabilityBreakdown {
  probability: number;
  base: number;
  mode: Settings['mode'];
  ageMinutes: number | null;
  multiplier: number;
  curve: 'flat' | 'recent' | 'ramp' | 'distant';
  minutesSinceWake: number | null;
  refractoryFactor: number;
  unansweredFactor: number;
  streak: number;
}
/**
 * Effective random-wake probability at `at`.
 * adaptive: smoothstep between recentMultiplier (age <= recentMinutes) and
 * distantMultiplier (age >= distantMinutes) over time since HUMAN activity.
 * A post-judgment refractory window and unanswered-proactive damping multiply on top.
 */
export function explainProbability(config: Settings, at: number, clock: ProbabilityClock): ProbabilityBreakdown {
  const base = config.probability;
  let multiplier = 1, curve: ProbabilityBreakdown['curve'] = 'flat', ageMinutes: number | null = null;
  if (config.mode === 'adaptive' && clock.humanActivityAt !== null) {
    ageMinutes = Math.max(0, at - clock.humanActivityAt) / 60000;
    if (ageMinutes <= config.recentMinutes) { multiplier = config.recentMultiplier; curve = 'recent'; }
    else if (ageMinutes >= config.distantMinutes) { multiplier = config.distantMultiplier; curve = 'distant'; }
    else {
      const t = (ageMinutes - config.recentMinutes) / (config.distantMinutes - config.recentMinutes);
      const s = t * t * (3 - 2 * t);
      multiplier = config.recentMultiplier + (config.distantMultiplier - config.recentMultiplier) * s;
      curve = 'ramp';
    }
  }
  let refractoryFactor = 1, minutesSinceWake: number | null = null;
  if (clock.lastWakeAt !== null && config.refractoryMinutes > 0) {
    minutesSinceWake = Math.max(0, at - clock.lastWakeAt) / 60000;
    if (minutesSinceWake < config.refractoryMinutes) refractoryFactor = config.refractoryMultiplier;
  }
  let unansweredFactor = 1;
  const streak = Math.max(0, Math.floor(clock.unansweredStreak ?? 0));
  if (streak > 0 && config.unansweredBackoffSteps > 0 && config.unansweredBackoff < 1) {
    unansweredFactor = Math.pow(config.unansweredBackoff, Math.min(streak, config.unansweredBackoffSteps));
  }
  return {
    probability: Math.min(1, Math.max(0, base * multiplier * refractoryFactor * unansweredFactor)),
    base, mode: config.mode, ageMinutes, multiplier, curve, minutesSinceWake, refractoryFactor, unansweredFactor, streak,
  };
}
export function probability(config: Settings, at: number, clock: ProbabilityClock) {
  return explainProbability(config, at, clock).probability;
}
export interface DailyEstimate {
  checksPerDay: number;
  awakeHours: number;
  awakeRatio: number;
  effectiveChecksPerDay: number;
  pLow: number;
  pHigh: number;
  wakesLowPerDay: number;
  wakesHighPerDay: number;
}
/**
 * Rough expectation for one session, ignoring the refractory window and unanswered damping:
 * uniform random checks gated by awake time (sampled over the next week), times the probability range.
 */
export function estimateDaily(config: Settings, at: number): DailyEstimate {
  const checksPerDay = 1440 / config.intervalMinutes;
  const step = 10 * 60000, samples = 7 * 144;
  let awake = 0;
  for (let i = 0; i < samples; i++) if (!sleeping(config, at + i * step + step / 2)) awake++;
  const awakeRatio = awake / samples;
  let pLow: number, pHigh: number;
  if (config.mode === 'adaptive') {
    pLow = Math.min(1, config.probability * Math.min(config.recentMultiplier, config.distantMultiplier));
    pHigh = Math.min(1, config.probability * config.distantMultiplier);
  } else pLow = pHigh = config.probability;
  const effectiveChecksPerDay = checksPerDay * awakeRatio;
  return {
    checksPerDay, awakeHours: Math.round(awakeRatio * 24 * 10) / 10, awakeRatio,
    effectiveChecksPerDay, pLow, pHigh,
    wakesLowPerDay: effectiveChecksPerDay * pLow, wakesHighPerDay: effectiveChecksPerDay * pHigh,
  };
}
