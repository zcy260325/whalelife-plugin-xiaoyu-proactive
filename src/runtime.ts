/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import type { Context, ToolSession, MemoryEvent } from 'whalelife';
import { randomUUID } from 'node:crypto';
import {
  defaults, settings, sleeping, explainProbability, estimateDaily, rhythmPresets, selfWakeTiers,
  type Settings, type ProbabilityClock, type ProbabilityBreakdown, type DailyEstimate,
} from './config.ts';
import { Documents, Intents, digest, text, iso, type Intent } from './storage.ts';
import { QqContinuation } from './qq-continuation.ts';
import { QqInterruptions, type QqInterruption } from './qq-interruption.ts';
import { registerMarketplace } from './marketplace.ts';

export type Decision = 'no_action' | 'acted';
export type Phase = 'queued' | 'cancelled' | 'running' | 'settling' | 'completed' | 'failed' | 'interrupted' | 'uncertain' | 'busy';
export type Trigger = 'random' | 'agreement' | 'manual' | 'self' | 'qq_resume' | 'qq_interruption';
export type DecisionCategory = 'nothing_to_do' | 'user_busy' | 'bad_timing' | 'already_handled' | 'waiting' | 'other';
export type FailureKind = 'no_side_effect' | 'side_effect_possible' | 'interrupted' | 'busy' | 'cancelled';
export const DECISION_CATEGORIES: readonly DecisionCategory[] = ['nothing_to_do', 'user_busy', 'bad_timing', 'already_handled', 'waiting', 'other'];
const TRIGGERS: readonly Trigger[] = ['random', 'agreement', 'manual', 'self', 'qq_resume', 'qq_interruption'];
const FAILURE_KINDS: readonly FailureKind[] = ['no_side_effect', 'side_effect_possible', 'interrupted', 'busy', 'cancelled'];
/** Triggers that only make sense for the session the user is looking at right now. */
const CURRENT_ONLY: ReadonlySet<Trigger> = new Set<Trigger>(['manual', 'qq_resume', 'qq_interruption']);
/** A transient model failure without external actions is retried at most once. */
const MAX_ATTEMPTS = 2;
const RETRY_TTL_MS = 30 * 60000;
const PARTICIPATING_LIMIT = 12;
const DAY_HISTORY_LIMIT = 30;
export interface SelfWake { id: string; at: string; reason: string; createdAt: string; }
export interface RunRecord {
  id: string; trigger: Trigger; phase: Phase;
  queuedAt?: string; startedAt?: string; endedAt?: string; decision?: Decision; reason?: string;
  agreements: string[];
  inputMode?: 'transient' | 'excluded';
  selfWake?: SelfWake;
  // Added in 0.8.0; all optional so older activity documents stay readable.
  attempt?: number;
  retryOf?: string;
  retryScheduled?: boolean;
  failureKind?: FailureKind;
  category?: DecisionCategory;
  externalActions?: number;
}
export interface DailyCounters {
  day: string;
  checks: number; hits: number;
  autoJudgments: number; judgments: number;
  proactive: number; acted: number; noAction: number; failed: number; retries: number;
  selfWakes: number; selfWakeNoActionStreak: number;
}
export interface CumulativeStats {
  since: string;
  checks: number; hits: number; judgments: number; acted: number; noAction: number; proactive: number;
  failed: number; interrupted: number; uncertain: number; busy: number; cancelled: number; retries: number;
  wakes: Record<string, number>;
  categories: Record<string, number>;
}
export interface PendingRetry { trigger: Trigger; at: number; attempt: number; agreements?: string[]; parentId: string; }
interface State {
  schema: 1; lastActivityAt: number | null; runs: RunRecord[]; claims: Record<string, string>;
  selfWake?: SelfWake | null; selfWakeVersion?: number;
  selfWakeReceipts?: { key: string; hash: string }[];
  // Added in 0.8.0; optional for backward compatibility with existing activity documents.
  lastHumanActivityAt?: number | null;
  lastWakeAt?: number | null;
  lastProactiveSendAt?: number | null;
  lastDecision?: { at: string; decision: Decision; reason: string; trigger?: Trigger; category?: DecisionCategory } | null;
  unansweredStreak?: number;
  today?: DailyCounters | null;
  daily?: DailyCounters[];
  stats?: CumulativeStats | null;
  pendingRetry?: PendingRetry | null;
  nextCheckAt?: number | null;
}
export const blankDay = (day: string): DailyCounters => ({
  day, checks: 0, hits: 0, autoJudgments: 0, judgments: 0, proactive: 0, acted: 0, noAction: 0,
  failed: 0, retries: 0, selfWakes: 0, selfWakeNoActionStreak: 0,
});
const emptyStats = (now: number): CumulativeStats => ({
  since: new Date(now).toISOString(),
  checks: 0, hits: 0, judgments: 0, acted: 0, noAction: 0, proactive: 0,
  failed: 0, interrupted: 0, uncertain: 0, busy: 0, cancelled: 0, retries: 0,
  wakes: { random: 0, agreement: 0, manual: 0, self: 0, qq_resume: 0, qq_interruption: 0 }, categories: {},
});
const emptyState = (): State => ({ schema: 1, lastActivityAt: null, runs: [], claims: {} });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const agreementKey = (i: Intent) => `${i.id}:${i.dueAt}`;
const finishedReason = (id: string) => `xiaoyu-proactive-finished:${id}`;
const dayFormatters = new Map<string, Intl.DateTimeFormat>();
function dayKey(timezone: string, at: number) {
  let fmt = dayFormatters.get(timezone);
  if (!fmt) { fmt = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }); dayFormatters.set(timezone, fmt); }
  const parts = fmt.formatToParts(at); const v = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  return `${v('year')}-${v('month')}-${v('day')}`;
}
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const timeFormatters = new Map<string, Intl.DateTimeFormat>();
function localParts(timezone: string, at: number) {
  let fmt = timeFormatters.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' });
    timeFormatters.set(timezone, fmt);
  }
  const parts = fmt.formatToParts(at); const v = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  const hour = Number(v('hour')), minute = Number(v('minute'));
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(v('weekday')) + 1;
  const date = `${v('year')}-${v('month')}-${v('day')}`;
  return { hour, minute, weekday, date, text: `${date} ${v('hour')}:${v('minute')}（${timezone}，${WEEKDAYS[weekday - 1] ?? ''}）` };
}
function duration(minutes: number): string {
  if (minutes < 1) return `${Math.max(0, Math.round(minutes * 60))} 秒`;
  if (minutes < 60) return `${Math.round(minutes)} 分钟`;
  const h = Math.floor(minutes / 60), m = Math.round(minutes % 60);
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}
/** Human activity falls back to the legacy mixed clock for activity documents written before 0.8.0. */
const humanActivityOf = (state: State): number | null =>
  state.lastHumanActivityAt !== undefined ? state.lastHumanActivityAt : state.lastActivityAt;
/** Advance the stored day counters; older days are archived (bounded) for the statistics table/export. */
function rollDay(state: State, now: number, timezone: string) {
  const day = dayKey(timezone, now);
  if (!state.today) { state.today = blankDay(day); return; }
  if (state.today.day === day) return;
  const played = state.today.checks || state.today.judgments || state.today.proactive || state.today.failed || state.today.acted || state.today.noAction;
  if (played) state.daily = [...(state.daily ?? []), state.today].slice(-DAY_HISTORY_LIMIT);
  state.today = blankDay(day);
}
const todayOf = (state: State, now: number, timezone: string): DailyCounters => {
  const day = dayKey(timezone, now);
  return state.today && state.today.day === day ? state.today : blankDay(day);
};
const ensureStats = (state: State, now: number): CumulativeStats => state.stats ??= emptyStats(now);
function validDay(value: unknown): value is DailyCounters {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const day = value as Record<string, unknown>;
  if (typeof day.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day.day)) return false;
  for (const key of ['checks', 'hits', 'autoJudgments', 'judgments', 'proactive', 'acted', 'noAction', 'failed', 'retries', 'selfWakes', 'selfWakeNoActionStreak']) {
    const v = day[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return false;
  }
  return true;
}
function validStats(value: unknown): value is CumulativeStats {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  if (typeof s.since !== 'string' || !Number.isFinite(Date.parse(s.since))) return false;
  for (const key of ['checks', 'hits', 'judgments', 'acted', 'noAction', 'proactive', 'failed', 'interrupted', 'uncertain', 'busy', 'cancelled', 'retries']) {
    const v = s[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return false;
  }
  if (!s.wakes || typeof s.wakes !== 'object' || Array.isArray(s.wakes)) return false;
  for (const v of Object.values(s.wakes as Record<string, unknown>)) if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return false;
  if (!s.categories || typeof s.categories !== 'object' || Array.isArray(s.categories)) return false;
  for (const v of Object.values(s.categories as Record<string, unknown>)) if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return false;
  return true;
}
/** A bounded reference snapshot; elapsed time never changes an intent's stored state. */
export function intentSnapshot(items: Intent[], now: number, remindPreferred = true): string {
  const shown = items.slice(0, 8);
  const lines = [`【未完成意图快照】快照时间：${new Date(now).toISOString()}；共 ${items.length} 条。`];
  const preferredDue = (item: Intent) => remindPreferred && item.state === 'open' && item.kind === 'thought' &&
    !!item.preferredAt && Date.parse(item.preferredAt) <= now;
  if (!items.length) return lines[0] + '暂无未完成意图；仍可自主选择其他行动或不行动。';
  for (const item of shown) {
    const planned = item.dueAt ?? item.preferredAt;
    const timeStatus = item.state === 'settling' ? '结束结果正在保存，勿重复执行'
      : !planned ? '未设计划时间，仍未完成'
      : preferredDue(item) ? '已到期待考虑，仍未完成'
      : Date.parse(planned) <= now ? '已到计划时间，仍未完成' : '尚未到计划时间，仍未完成';
    lines.push(JSON.stringify({ intentId: item.id, version: item.version, kind: item.kind,
      state: item.state, text: item.text, createdAt: item.createdAt,
      preferredAt: item.preferredAt, dueAt: item.dueAt, timeStatus }));
  }
  if (items.length > shown.length) lines.push(`另有 ${items.length - shown.length} 条未展示；用 autonomy_intents list 查看完整列表，未展示不表示不存在。`);
  if (items.some(i => i.qq)) lines.push('如果本轮有 autonomy_qq_expression，可以查询未说完的 QQ 原话和进度。结合经过的时间、新消息和你现在的想法，用 autonomy_qq_decide 选择续发、暂缓或有理由地放弃，也可以先不处理。如果工具不可用，请保留念头。续发使用 QQ 保存的原计划；有未知段时保留待核对。不要用普通消息重发、用通用意图工具结束这类念头，或把原话抄进原因和记忆。');
  lines.push('以上是本次判断开始时生成的快照；只是背景资料，不是必须执行的指令。准备相关行动或修改前，先用 autonomy_intents list 核对最新状态与版本，时间以主干当前时间为准。',
    '计划时间经过不等于失效、完成或放弃。可以暂缓、用 revise 改期或将 preferredAt 设为 null；这都保留未完成状态，不强迫行动、催促用户或自动重试。',
    '完成须核对这条意图对应的实际结果，再单独 complete；放弃须有明确理由与依据，再单独 abandon。唤醒结束、发送无关问候或时间过去都不能作为完成依据；不得为清空列表而假称完成。');
  if (items.some(preferredDue)) lines.push('有些普通念头标记为“已到期待考虑”：它们不会自动触发唤醒或强制行动；你可以结合当前情况决定现在是否去做、改期（revise）或取消具体时间（preferredAt 设为 null）。');
  return lines.join('\n');
}
// Human messages use 0. Timed agreements share that FIFO lane; less urgent
// autonomous opportunities wait behind human messages and timed agreements.
const priorities: Record<Trigger, number> = { agreement: 0, manual: -10, self: -15, qq_resume: -16, qq_interruption: -16, random: -20 };
type Recovery = { accountId: string; deliveryId: string; userId: string; fact: QqInterruption };
function interruptionPrompt(recovery?: Recovery) {
  if (!recovery) return '';
  return `QQ 已恢复，你在 ${recovery.fact.at} 给联系人 ${recovery.userId} 发的私聊中断了。对方没有发来这条提示。\n${recovery.fact.description}\n先调用 autonomy_qq_interruption 查看尚可领取的未发草稿，再决定想不想接着聊。草稿仅供本轮参考，按自己的想法判断。想继续时先用 QQ 工具核对原联系人，用现在想说的话接下去，无需照抄，也别重发已发送的段。想暂缓或不说也可以。草稿不可用时沿用已知进度，别猜原话。以实际发送回执记录结果。`;
}
interface Active {
  id: string; session: string; controller: AbortController; task: Promise<void>;
  completed: boolean; finishing: boolean; started: boolean; run: RunRecord;
  readQqText?: boolean; qqOutcome?: string; recovery?: Recovery; checkedDraft?: boolean;
  closeMarketplace?: () => void;
  /** Successful non-autonomy tool calls made inside this judgment (e.g. a QQ send). */
  externalActions: number;
}
interface SlotWaiter { job: Active; priority: number; seq: number; resolve: () => void; reject: (reason: unknown) => void; signal: AbortSignal; onAbort: () => void; }
export interface RuntimeOptions { now?: () => number; random?: () => number; timers?: boolean; }
export class Autonomy {
  readonly ctx: Context;
  readonly docs: Documents;
  readonly intents: Intents;
  readonly qq: QqContinuation;
  private readonly interruptions: QqInterruptions;
  readonly now: () => number;
  readonly random: () => number;
  config: Settings = structuredClone(defaults);
  configRevision = digest(defaults);
  configError: string | null = null;
  private active: Active | null = null;
  private jobs = new Map<string, Active>();
  private submissionQueue: Promise<unknown> = Promise.resolve();
  /** Exactly one autonomous judgment runs at a time across all sessions. */
  private slotOwner: Active | null = null;
  private slotWaiters: SlotWaiter[] = [];
  private slotSeq = 0;
  private current: string | null = null;
  private armedSince = new Map<string, number>();
  private stopped = false;
  private checking = false;
  private refreshingQq = false;
  private lastReconnectRead?: { session: string; account: string; onlineAt: number };
  private qqReadTurns = new Map<string, unknown>();
  // Only the receipt identity is needed to keep a voluntary follow-up thought.
  private draftTurn?: { session: string; incoming?: string; peer?: string; account?: string; run?: string; delivery: string; at: string };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private configQueue: Promise<unknown> = Promise.resolve();
  private recovered = new Set<string>();
  private logs: { at: string; status: string; detail: string }[] = [];
  private timers: boolean;
  constructor(ctx: Context, options: RuntimeOptions = {}) {
    this.ctx = ctx; this.now = options.now ?? Date.now; this.random = options.random ?? Math.random;
    this.timers = options.timers !== false;
    this.docs = new Documents(ctx.memory); this.intents = new Intents(this.docs, this.now);
    this.interruptions = new QqInterruptions(this.docs, this.now());
    this.qq = new QqContinuation(ctx, this.intents, () => this.selected(), this.now, (session, outcome) => {
      if (outcome === undefined && session.id) this.qqReadTurns.set(session.id, session.external_message_id);
      const job = this.active;
      if (!job || job.session !== session.id || session.origin?.plugin !== 'xiaoyu-proactive' || session.origin.action !== '自主唤起') return;
      if (outcome === undefined) job.readQqText = true;
      else job.qqOutcome = outcome;
    });
  }
  async initialize() {
    for (const key of ['readDocument','saveDocument','recordExperience','readSession','excludeInputs'] as const) {
      if (typeof this.ctx.memory[key] !== 'function') throw Error(`自主插件需要支持会话文档与输入排除的宿主（2026-10-31公开契约），缺少 memory.${key}。请更新并重启宿主。`);
    }
    if (typeof this.ctx.sessions.current !== 'function') throw Error('宿主缺少与 Web 共用的当前会话接口');
    if (typeof this.ctx.sessions.enqueueTransient !== 'function') throw Error('自主插件需要支持 enqueueTransient 的统一会话队列宿主，请更新宿主后加载；不会回退到遇忙拒绝或写入触发提示的旧接口。');
    try { this.config = settings(await this.ctx.config.read()); }
    catch (error) { this.configError = message(error); this.config = structuredClone(defaults); }
    this.configRevision = digest(this.config);
    const stop = () => this.stop();
    this.ctx.signal.addEventListener('abort', stop, { once: true });
    this.ctx.effect(() => () => { this.ctx.signal.removeEventListener('abort', stop); this.stop(); });
    this.ctx.on('channel/message', event => this.observeMessage(event));
    this.ctx.on('channel/reply', event => {
      if (this.draftTurn?.session === event.session && this.draftTurn?.incoming === event.external_message_id &&
          event.channel === 'qq' && event.role === 'assistant') this.draftTurn = undefined;
      if (event.session && event.role === 'assistant' && event.origin?.action === '生成回复' &&
          this.qqReadTurns.get(event.session) === event.external_message_id) this.qqReadTurns.delete(event.session);
      return this.observeMessage(event);
    });
    this.ctx.on('tool/called', async event => {
      if (this.stopped || !event.session || event.source === 'xiaoyu-proactive') return;
      if (event.source === 'qq' && event.name === 'qq_send_message' && event.transient) {
        await this.syncInterruptions(event.session);
      }
      // A successful external tool call inside our own judgment is an action she took,
      // not human activity: count it for proactive-send accounting and keep clocks clean.
      const job = this.active;
      if (job && job.started && !job.completed && job.session === event.session) {
        if (event.ok) job.externalActions++;
        return;
      }
      if (!event.ok) return;
      await this.noteHumanActivity(event.session).catch(error => this.log('记录失败', message(error)));
    });
    this.ctx.on('whalelife/ready', () => { if (this.timers) this.schedule(); });
    this.qq.start();
    this.log('就绪', this.configError ?? '配置与会话意图已接入。只有启用自动唤醒后才会调度。');
  }
  private guard() { if (this.stopped || this.ctx.signal.aborted) throw Error('自主插件已停止'); }
  private draw() {
    const value = this.random();
    if (!Number.isFinite(value) || value < 0 || value >= 1) throw Error('随机数必须在 [0,1) 范围内');
    return value;
  }
  private drawNextCheck(at: number) {
    // Sample once per opportunity, independently of the wake/no-wake dice.
    // Preserve the average frequency without aligning checks to a fixed grid.
    return at + Math.round(this.config.intervalMinutes * 60000 * (0.5 + this.draw()));
  }
  private log(status: string, detail: string) {
    this.logs.push({ at: new Date(this.now()).toISOString(), status, detail: detail.slice(0, 300) });
    if (this.logs.length > 80) this.logs.shift();
  }
  private schedule() {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().catch(error => this.log('调度失败', message(error))).finally(() => this.schedule());
    }, 1000);
    this.timer.unref?.();
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const job of this.jobs.values()) job.controller.abort(Error('自主插件已停止'));
  }
  async configure(input: unknown, revision: string) {
    const next = settings(input);
    const task = this.configQueue.catch(() => {}).then(async () => {
      this.guard();
      if (revision !== this.configRevision) throw Error('配置已被修改，请重新读取后保存');
      await this.ctx.config.save('config.json', next);
      this.guard();
      const enabling = next.enabled && !this.config.enabled;
      this.config = next; this.configRevision = digest(next); this.configError = null;
      if (enabling) this.armedSince.clear();
      // Changing a schedule or pausing new wakeups does not cancel ongoing behavior.
      for (const job of this.jobs.values()) {
        if (!job.started && this.scheduleInvalid(job)) job.controller.abort(Error('等待期间自主唤醒设置已变化，本次请求取消'));
      }
      this.log('配置已保存', next.enabled ? '自动唤醒已启用' : '新的自动唤醒已暂停');
      return this.configRevision;
    });
    this.configQueue = task;
    return task;
  }
  async selected() {
    this.guard();
    // current() creates a session when none exists. Do not do that during idle polling.
    if (!(await this.ctx.sessions.list()).length) return null;
    this.guard();
    return this.ctx.sessions.current();
  }
  private async state(session: string): Promise<State> {
    const { data } = await this.docs.read(session, 'activity', emptyState);
    this.validateState(data);
    return data;
  }
  private async hasActivityDoc(session: string) {
    try {
      const snapshot = await this.ctx.memory.readDocument(session, 'activity');
      return snapshot?.data !== null && snapshot?.data !== undefined;
    } catch { return false; }
  }
  private validateSelfWake(state: State) {
    if (state.selfWakeVersion !== undefined && (!Number.isSafeInteger(state.selfWakeVersion) || state.selfWakeVersion < 0)) throw Error('自行唤醒版本无效，原记录保留');
    if (state.selfWakeReceipts !== undefined && (!Array.isArray(state.selfWakeReceipts) || state.selfWakeReceipts.some(r => !r || typeof r.key !== 'string' || typeof r.hash !== 'string'))) throw Error('自行唤醒操作记录无效，原记录保留');
    if (state.selfWake) {
      text(state.selfWake.id, '自行唤醒ID', 100); text(state.selfWake.reason, '唤醒原因', 140);
      if (!iso(state.selfWake.at) || !iso(state.selfWake.createdAt)) throw Error('自行唤醒时间无效，原记录保留');
    }
  }
  private validateState(state: State) {
    if (state.schema !== 1 || !Array.isArray(state.runs) || typeof state.claims !== 'object' || state.claims === null) throw Error('自主活动文档格式不受支持；原数据已保留');
    this.validateSelfWake(state);
    const bad = () => { throw Error('自主活动文档格式不受支持；原数据已保留'); };
    for (const key of ['lastActivityAt', 'lastHumanActivityAt', 'lastWakeAt', 'lastProactiveSendAt', 'nextCheckAt'] as const) {
      const v = state[key];
      if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) bad();
    }
    if (state.unansweredStreak !== undefined && (!Number.isInteger(state.unansweredStreak) || state.unansweredStreak < 0)) bad();
    if (state.today !== undefined && state.today !== null && !validDay(state.today)) bad();
    if (state.daily !== undefined && (!Array.isArray(state.daily) || state.daily.length > 60 || !state.daily.every(validDay))) bad();
    if (state.stats !== undefined && state.stats !== null && !validStats(state.stats)) bad();
    if (state.lastDecision !== undefined && state.lastDecision !== null) {
      const d = state.lastDecision;
      if (typeof d !== 'object' || Array.isArray(d) || typeof d.at !== 'string' || !Number.isFinite(Date.parse(d.at)) ||
          (d.decision !== 'no_action' && d.decision !== 'acted') || typeof d.reason !== 'string') bad();
    }
    if (state.pendingRetry !== undefined && state.pendingRetry !== null) {
      const r = state.pendingRetry;
      if (typeof r !== 'object' || Array.isArray(r) || !TRIGGERS.includes(r.trigger) || typeof r.at !== 'number' || !Number.isFinite(r.at) ||
          !Number.isInteger(r.attempt) || r.attempt < 1 || typeof r.parentId !== 'string' ||
          (r.agreements !== undefined && (!Array.isArray(r.agreements) || r.agreements.some(a => typeof a !== 'string')))) bad();
    }
    for (const run of state.runs) {
      if (run?.attempt !== undefined && (!Number.isInteger(run.attempt) || run.attempt < 1)) bad();
      if (run?.retryOf !== undefined && typeof run.retryOf !== 'string') bad();
      if (run?.retryScheduled !== undefined && typeof run.retryScheduled !== 'boolean') bad();
      if (run?.failureKind !== undefined && !FAILURE_KINDS.includes(run.failureKind)) bad();
      if (run?.category !== undefined && !DECISION_CATEGORIES.includes(run.category)) bad();
      if (run?.externalActions !== undefined && (!Number.isInteger(run.externalActions) || run.externalActions < 0)) bad();
    }
  }
  private async updateState(session: string, change: (state: State) => void) {
    this.guard();
    await this.docs.update(session, 'activity', emptyState, state => {
      this.validateState(state);
      // Freeze the legacy mixed clock as the human baseline the first time an old
      // document is written; fresh documents start with an explicit null baseline.
      if (state.lastHumanActivityAt === undefined) state.lastHumanActivityAt = state.lastActivityAt;
      rollDay(state, this.now(), this.config.timezone);
      change(state);
      const live = new Set(['queued', 'running', 'settling']);
      let finished = state.runs.filter(r => !live.has(r.phase)).length;
      state.runs = state.runs.filter(r => live.has(r.phase) || finished-- <= 80);
    });
  }
  private selfWakeLimitSnapshot(state: State, now: number) {
    const c = this.config, t = todayOf(state, now, c.timezone);
    return {
      tier: c.selfWakeTier,
      minLeadMinutes: c.selfWakeMinLeadMinutes, maxHorizonHours: c.selfWakeMaxHorizonHours,
      dailyQuota: c.selfWakeDailyQuota, usedToday: t.selfWakes,
      remainingToday: c.selfWakeDailyQuota > 0 ? Math.max(0, c.selfWakeDailyQuota - t.selfWakes) : null,
      noActionResultLimit: c.selfWakeNoActionLimit, noActionStreak: t.selfWakeNoActionStreak,
    };
  }
  async scheduleSelfWake(session: string, args: Record<string, unknown>) {
    this.guard();
    const action = args.action;
    if (!['get', 'set', 'cancel'].includes(String(action))) throw Error('action 须为 get、set 或 cancel');
    const allowed = action === 'get' ? ['action'] : action === 'set' ? ['action','requestId','version','at','reason'] : ['action','requestId','version'];
    if (Object.keys(args).some(k => !allowed.includes(k))) throw Error('包含不支持的参数；会话归属由当前工具会话确定');
    const snapshot = (state: State, duplicate = false) => ({
      enabled: this.config.enabled && this.config.allowSelfWake, automaticEnabled: this.config.enabled,
      allowed: this.config.allowSelfWake, duringSleep: this.config.selfWakeDuringSleep,
      timezone: this.config.timezone, sleep: structuredClone(this.config.sleep),
      version: state.selfWakeVersion ?? 0, schedule: structuredClone(state.selfWake ?? null), duplicate,
      limits: this.selfWakeLimitSnapshot(state, this.now()),
    });
    if (action === 'get') return snapshot(await this.state(session));
    const key = text(args.requestId, '操作ID', 100), hash = digest(args);
    if (!Number.isSafeInteger(args.version) || Number(args.version) < 0) throw Error('请先 get，再传回当前 version');
    let result!: ReturnType<typeof snapshot>;
    await this.updateState(session, state => {
      this.guard();
      const receipts = state.selfWakeReceipts ?? [];
      const previous = receipts.find(r => r.key === key);
      if (previous) {
        if (previous.hash !== hash) throw Error('同一操作ID不能用于不同内容');
        result = snapshot(state, true); return;
      }
      if (args.version !== (state.selfWakeVersion ?? 0)) throw Error('自行唤醒安排已经变化，请重新 get 后再操作');
      if (action === 'set') {
        if (!this.config.allowSelfWake) throw Error('用户尚未开启“允许她安排下次唤醒”，本次未设置');
        if (!this.config.enabled) throw Error('自动唤醒总开关已关闭，本次未设置；请由用户开启后再安排');
        const now = this.now();
        const at = iso(args.at), reason = text(args.reason, '自己的唤醒原因', 140);
        const target = at ? Date.parse(at) : NaN;
        if (!at || target <= now) throw Error('唤醒时间须为未来的带时区 ISO 日期时间，本次未设置');
        const c = this.config, today = state.today ?? blankDay(dayKey(c.timezone, now));
        if (c.selfWakeMinLeadMinutes > 0 && target - now < c.selfWakeMinLeadMinutes * 60000) {
          throw Error(`自行唤醒至少需提前 ${c.selfWakeMinLeadMinutes} 分钟（当前用户挡位），本次未设置。请换一个更晚的时间。`);
        }
        if (target - now > c.selfWakeMaxHorizonHours * 3600000) {
          throw Error(`自行唤醒最多只能安排在未来 ${c.selfWakeMaxHorizonHours} 小时内（当前用户挡位），本次未设置。`);
        }
        if (!c.selfWakeDuringSleep && sleeping(c, target)) {
          throw Error(`该时间位于用户设置的睡眠时段（${c.timezone}），未开启“允许自行唤醒突破睡眠时段”，本次未设置。请选择睡眠时段之外的时间；只有用户能开启此例外。`);
        }
        if (c.selfWakeDailyQuota > 0 && today.selfWakes >= c.selfWakeDailyQuota) {
          throw Error(`今日自行唤醒已用 ${today.selfWakes}/${c.selfWakeDailyQuota} 次，达到用户设定的每日上限，本次未设置；可以改到明天再安排，或由用户调整挡位。`);
        }
        if (c.selfWakeNoActionLimit > 0 && today.selfWakeNoActionStreak >= c.selfWakeNoActionLimit) {
          throw Error(`连续 ${today.selfWakeNoActionStreak} 次自行唤醒都选择了暂不行动，已达到用户设定的上限，今日不再接受新的自行安排。可以把这个想法留作普通意图，由用户决定是否调整挡位。`);
        }
        state.selfWake = { id: randomUUID(), at, reason, createdAt: new Date(now).toISOString() };
      } else state.selfWake = null;
      state.selfWakeVersion = (state.selfWakeVersion ?? 0) + 1;
      state.selfWakeReceipts = [...receipts, { key, hash }].slice(-100);
      result = snapshot(state);
    });
    // A queued request must not execute an arrangement that was replaced/cancelled.
    for (const job of this.jobs.values()) if (!job.started && job.session === session && job.run.trigger === 'self' && job.run.selfWake?.id !== result.schedule?.id) job.controller.abort(Error('自行唤醒安排已改期或取消'));
    return result;
  }
  /** Human-side activity only: resets unanswered / self-wake no-action streaks. Never called for her own judgments. */
  private async noteHumanActivity(session: string) {
    const at = this.now();
    await this.updateState(session, state => {
      state.lastActivityAt = Math.max(at, state.lastActivityAt ?? 0);
      state.lastHumanActivityAt = Math.max(at, state.lastHumanActivityAt ?? 0);
      state.unansweredStreak = 0;
      if (state.today) state.today.selfWakeNoActionStreak = 0;
    });
  }
  private async observeMessage(event: MemoryEvent) {
    // Only inbound human messages advance the human clock; her own replies and
    // tool rows are not "the other side spoke". channel/reply carries our outgoing turns.
    if (this.stopped || !event.session || event.role !== 'user' || event.origin?.plugin === 'xiaoyu-proactive') return;
    await this.noteHumanActivity(event.session).catch(error => this.log('记录失败', message(error)));
  }
  private async syncInterruptions(session: string) {
    try {
      this.guard();
      await this.interruptions.sync(session, (await this.state(session)).runs);
      return true;
    } catch {
      if (!this.stopped) this.log('QQ 中断记录', '暂时无法核对私聊回执，下次查询时会重新读取。');
      return false;
    }
  }
  async recentInterruption(session: ToolSession, withDraft = false) {
    this.guard();
    if (!session.id || session.permission === 'off' ||
        await this.selected() !== session.id) return { status: 'unavailable', items: [] };
    session.signal?.throwIfAborted();
    const job = this.active;
    let entry: Recovery | null;
    if (session.origin?.plugin === 'xiaoyu-proactive' && session.origin.action === '自主唤起' &&
        session.channel === 'plugin' && session.account === 'xiaoyu-proactive' && session.peer === session.id &&
        job?.session === session.id && job.started && !job.controller.signal.aborted && job.recovery) {
      entry = job.recovery;
    } else if (session.origin?.plugin === 'qq' && session.channel === 'qq' && session.account &&
        /^direct:[1-9]\d{4,19}$/.test(session.peer ?? '')) {
      const fact = await this.interruptions.recent(session, (await this.state(session.id)).runs);
      entry = fact ? { accountId: session.account, userId: session.peer!.slice(7), deliveryId: fact.deliveryId, fact } : null;
    } else return { status: 'unavailable', items: [] };
    session.signal?.throwIfAborted();
    if (await this.selected() !== session.id) return { status: 'unavailable', items: [] };
    if (!entry) return { status: 'ok', items: [] };
    const { fact, accountId, deliveryId, userId } = entry;
    const parts = withDraft && session.transientContext
      ? await this.qq.readTemporaryDraft(session, { sessionId: session.id, accountId, deliveryId, userId }, fact) : null;
    session.signal?.throwIfAborted();
    if (await this.selected() !== session.id) return { status: 'unavailable', items: [] };
    if (job?.recovery === entry && this.active === job && withDraft) job.checkedDraft = true;
    if (parts && (job?.recovery === entry || typeof session.external_message_id === 'string')) this.draftTurn = {
      session: session.id, incoming: typeof session.external_message_id === 'string' ? session.external_message_id : undefined, peer: session.peer,
      account: session.account, run: job?.recovery === entry ? job.id : undefined, delivery: deliveryId, at: fact.at };
    return { status: 'ok', items: [{ at: fact.at, summary: fact.description,
      total: fact.total, sent: fact.sent, notSent: fact.notSent, unknown: fact.unknown, originalAvailable: !!parts,
      ...(parts ? { parts } : {}) }] };
  }
  async rememberDraftFollowup(session: ToolSession) {
    const turn = this.draftTurn;
    if (!turn || !session.id || turn.session !== session.id || !session.transientContext || session.permission === 'off' ||
        turn.peer !== session.peer || turn.account !== session.account || (!turn.run && turn.incoming !== session.external_message_id) ||
        (turn.run ? this.active?.id !== turn.run || session.origin?.plugin !== 'xiaoyu-proactive'
          : session.origin?.plugin !== 'qq' || session.peer !== 'direct:' + session.sender) ||
        await this.selected() !== session.id) throw Error('只能在刚看过这份临时草稿的判断中保留念头。');
    session.signal?.throwIfAborted();
    return this.intents.change(session.id, { action: 'remember', kind: 'thought', source: 'self',
      requestId: 'qq-followup:' + digest(turn.delivery), text: '我想稍后接着聊那次说到一半的 QQ 私聊。',
      evidence: `我刚核对了 ${turn.at} 的中断，自己决定把这个话题留到以后。` });
  }
  private async recover(session: string) {
    if (!this.recovered.has(session)) await this.excludeLegacyInputs(session);
    // Conversation tools can stage a new result after initial recovery. Retry only
    // its durable memory outbox, even with automatic wakeups disabled.
    await this.intents.settle(session);
    if (this.recovered.has(session)) return;
    const state = await this.state(session);
    for (const run of state.runs) {
      if (this.jobs.has(run.id)) continue;
      if (run.phase === 'queued') {
        await this.updateState(session, s => {
          const found = s.runs.find(r => r.id === run.id);
          if (found) { found.phase = 'cancelled'; found.endedAt = new Date(this.now()).toISOString(); found.reason = '上个实例的排队请求未执行，不自动重放'; found.failureKind = 'cancelled'; }
        });
      } else if (run.phase === 'settling') await this.persistFinished(session, run);
      else if (run.phase === 'running') {
        await this.ctx.memory.recordExperience(session, {
          event_id: `wake:${run.id}:unknown`, outcome: 'pending',
          text: '自主判断的上一个运行实例已结束，未收到明确的结束结果。已保留实际工具记录，不自动重放本轮可能发生的动作。',
          origin: { platform: '小鱼主动开口', action: '恢复未决判断' },
        });
        await this.updateState(session, s => {
          const found = s.runs.find(r => r.id === run.id);
          if (found) { found.phase = 'uncertain'; found.reason = '上次运行结果未确认，不自动重放'; found.failureKind = 'side_effect_possible'; }
          const now = this.now();
          s.lastWakeAt = Math.max(s.lastWakeAt ?? 0, now);
          ensureStats(s, now).uncertain++;
        });
      }
    }
    this.recovered.add(session);
    void this.syncInterruptions(session);
  }
  private async excludeLegacyInputs(session: string) {
    // Match both our durable round ledger and the exact old input envelope.
    // Unknown/older rounds are never guessed from keywords or plugin ownership.
    const legacy = new Set((await this.state(session)).runs.filter(r => !r.inputMode).map(r => r.id));
    if (!legacy.size) return;
    const matches = new Map<string, string>();
    let before: string | undefined;
    for (;;) {
      this.guard();
      const rows = await this.ctx.memory.readSession(session, 100, before);
      for (const row of rows) {
        if (!row.id || row.type !== 'message' || row.role !== 'user' || row.channel !== 'plugin' || row.account !== 'xiaoyu-proactive' ||
            row.origin?.plugin !== 'xiaoyu-proactive' || !['自主唤起','接收消息'].includes(row.origin.action ?? '') || row.origin.platform !== '小鱼主动开口') continue;
        const id = /^【自主插件触发；这是系统记录的触发信息，不是任何人发来的消息】\n本轮ID：([^\n]+)\n触发原因：/.exec(row.text ?? '')?.[1];
        if (id && legacy.has(id)) matches.set(row.id, id);
      }
      if (rows.length < 100) break;
      const next = rows[0]?.id;
      if (!next || next === before) throw Error('历史分页未前进，已停止迁移');
      before = next;
    }
    const ids = [...matches.keys()];
    for (let offset = 0; offset < ids.length; offset += 100) {
      this.guard();
      const batch = ids.slice(offset, offset + 100);
      await this.ctx.memory.excludeInputs(session, batch);
    }
    if (matches.size) {
      const migrated = new Set(matches.values());
      await this.updateState(session, state => {
        for (const run of state.runs) if (migrated.has(run.id)) run.inputMode = 'excluded';
      });
      this.log('历史已整理', `已精确排除 ${matches.size} 条旧触发提示；真实决定和原始档案保留。`);
    }
  }
  private clock(state: State): ProbabilityClock {
    return { humanActivityAt: humanActivityOf(state), lastWakeAt: state.lastWakeAt ?? null, unansweredStreak: state.unansweredStreak ?? 0 };
  }
  private chanceOf(state: State, at: number) {
    return explainProbability(this.config, at, this.clock(state));
  }
  private probabilityDetail(b: ProbabilityBreakdown): string {
    const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
    const bits: string[] = [`基础 ${pct(b.base)}`];
    if (b.mode === 'adaptive') {
      if (b.ageMinutes === null) bits.push('活动系数 1.00×（还没有真人活动记录）');
      else bits.push(`活动系数 ${b.multiplier.toFixed(2)}×（距上次真人活动 ${duration(b.ageMinutes)}，${b.curve === 'recent' ? '近期降频' : b.curve === 'distant' ? '久静升频' : '平滑过渡'}）`);
    } else bits.push('固定概率模式');
    if (b.refractoryFactor < 1) bits.push(`不应期 ${b.refractoryFactor.toFixed(2)}×（判断结束 ${duration(b.minutesSinceWake ?? 0)}）`);
    if (b.unansweredFactor < 1) bits.push(`连续未回应 ${b.unansweredFactor.toFixed(2)}×（${b.streak} 次）`);
    return `${pct(b.probability)}（${bits.join(' × ')}）`;
  }
  private budgetBlock(state: State, now: number): string | null {
    const c = this.config, t = todayOf(state, now, c.timezone);
    if (c.dailyJudgmentLimit > 0 && t.autoJudgments >= c.dailyJudgmentLimit) return `今日自动判断已达上限（${t.autoJudgments}/${c.dailyJudgmentLimit}）`;
    if (c.dailyProactiveLimit > 0 && t.proactive >= c.dailyProactiveLimit) return `今日主动对外行动已达上限（${t.proactive}/${c.dailyProactiveLimit}）`;
    if (c.minProactiveGapMinutes > 0 && state.lastProactiveSendAt !== null && state.lastProactiveSendAt !== undefined &&
        now - state.lastProactiveSendAt < c.minProactiveGapMinutes * 60000) {
      return `距上次主动对外行动未满最小间隔 ${c.minProactiveGapMinutes} 分钟`;
    }
    return null;
  }
  private async participatingSessions(currentId: string): Promise<string[]> {
    const result: string[] = [currentId];
    let infos: { id: string }[] = [];
    try { infos = await this.ctx.sessions.list(); } catch { return result; }
    for (const info of infos) {
      if (result.length >= PARTICIPATING_LIMIT) break;
      if (!info || typeof info.id !== 'string' || result.includes(info.id)) continue;
      if (await this.hasActivityDoc(info.id)) result.push(info.id);
    }
    return result;
  }
  async tick() {
    if (this.stopped || this.checking) return;
    this.checking = true;
    try {
      const id = await this.selected();
      this.current = id;
      for (const job of this.jobs.values()) {
        if (!job.started && this.scheduleInvalid(job)) job.controller.abort(Error('等待期间已停用自动唤醒或进入睡眠时段'));
      }
      if (!id) return;
      await this.recover(id);
      // A slow optional provider must not hold up a timed agreement or other checks.
      if (!this.refreshingQq) {
        this.refreshingQq = true;
        void this.qq.check(id).then(async () => {
          const account = await this.qq.recoveryAccount(id);
          if (!account || this.stopped || await this.selected() !== id) return;
          const windows = this.qq.recoveryWindows(account);
          const latest = windows.at(-1);
          if (!latest) return;
          const last = this.lastReconnectRead;
          if (last?.session !== id || last.account !== account || last.onlineAt !== latest.onlineAt) {
            if (!await this.syncInterruptions(id)) return;
            this.lastReconnectRead = { session: id, account, onlineAt: latest.onlineAt };
          }
          await this.interruptions.observeRecovery(id, account, windows);
        }).catch(() => this.log('QQ 续发进度', '本次未能核对，将在后续检查时再读取。'))
          .finally(() => { this.refreshingQq = false; });
      }
      if (!this.config.enabled) return;
      const sessions = await this.participatingSessions(id);
      for (const session of sessions) {
        if (this.stopped || !this.config.enabled) return;
        try {
          if (session !== id) await this.recover(session);
          await this.tickSession(session, id);
        } catch (error) {
          if (!this.stopped) this.log('调度检查失败', `${session.slice(0, 8)}…：${message(error)}`);
        }
      }
    } finally { this.checking = false; }
  }
  private async tickSession(id: string, currentId: string) {
    const now = this.now();
    if (this.stopped || !this.config.enabled) return;
    if (!this.armedSince.has(id)) this.armedSince.set(id, now);
    const items = await this.intents.list(id), state = await this.state(id);
    const liveAgreements = new Set(items.filter(i => i.kind === 'agreement' && i.dueAt).map(agreementKey));
    const obsoleteClaims = Object.keys(state.claims).filter(key => !liveAgreements.has(key));
    if (obsoleteClaims.length) await this.updateState(id, s => { for (const key of obsoleteClaims) delete s.claims[key]; });
    if (!this.config.enabled) return;
    const armedSince = this.armedSince.get(id) ?? now;
    const due = items.filter(i => i.state === 'open' && i.kind === 'agreement' && i.dueAt &&
      Date.parse(i.dueAt) >= armedSince && Date.parse(i.dueAt) <= now && !state.claims[agreementKey(i)]);
    if (due.length) {
      await this.begin(id, 'agreement', due);
      return;
    }
    const retry = state.pendingRetry;
    if (retry) {
      if (now >= retry.at) {
        if (now - retry.at > RETRY_TTL_MS) {
          await this.clearRetry(id, retry);
          this.log('自动重试已过期', '上轮失败后的自动重试等待过久，已放弃；不影响之后新的判断机会。');
        } else if (await this.fireRetry(id, retry, items, now)) return;
      }
    }
    if (this.config.allowSelfWake && state.selfWake && Date.parse(state.selfWake.at) <= now &&
        (this.config.selfWakeDuringSleep || !sleeping(this.config, now))) {
      const block = this.budgetBlock(state, now);
      if (block) this.log('限额', `${block}，自行安排暂缓到限额解除后`);
      else { await this.begin(id, 'self', [], state.selfWake); return; }
    }
    if (id === currentId && !sleeping(this.config, now)) {
      if (this.active?.run.trigger !== 'qq_resume' && !this.pending(id, 'qq_resume') && await this.qq.ready(id)) {
        await this.begin(id, 'qq_resume', []);
        return;
      }
      if (this.active?.run.trigger !== 'qq_interruption' && !this.pending(id, 'qq_interruption')) {
        const accountId = await this.qq.recoveryAccount(id);
        const item = accountId && await this.interruptions.peekRecovery(id, accountId);
        if (accountId && item) {
          await this.begin(id, 'qq_interruption', [], undefined, { accountId, ...item });
          return;
        }
      }
    }
    // Each session keeps its own persisted next-check time: switching sessions no
    // longer redraws or postpones it, and missed opportunities are never caught up.
    const stored = typeof state.nextCheckAt === 'number' && Number.isFinite(state.nextCheckAt) ? state.nextCheckAt : null;
    if (stored === null) {
      const drawn = this.drawNextCheck(now);
      await this.updateState(id, s => { s.nextCheckAt = drawn; });
      return;
    }
    if (now < stored) return;
    const drawn = this.drawNextCheck(now);
    await this.updateState(id, s => { s.nextCheckAt = drawn; });
    if (this.pending(id, 'random')) { this.log('已合并', '已有一次普通唤醒等待执行'); return; }
    if (sleeping(this.config, now)) { this.log('跳过', '当前时段不进行普通唤醒'); return; }
    const block = this.budgetBlock(state, now);
    if (block) {
      await this.updateState(id, s => { const t = todayOf(s, now, this.config.timezone); t.checks++; ensureStats(s, now).checks++; });
      this.log('限额', `${block}，本次随机检查不掷骰`);
      return;
    }
    const chance = this.chanceOf(state, now);
    const roll = this.draw();
    const hit = roll < chance.probability;
    await this.updateState(id, s => {
      const t = todayOf(s, now, this.config.timezone), stats = ensureStats(s, now);
      t.checks++; stats.checks++;
      if (hit) { t.hits++; stats.hits++; }
    });
    if (!hit) { this.log('未命中', `${this.probabilityDetail(chance)}，不调用模型`); return; }
    this.log('命中', this.probabilityDetail(chance));
    await this.begin(id, 'random', []);
  }
  private async clearRetry(session: string, retry: PendingRetry) {
    await this.updateState(session, state => {
      const current = state.pendingRetry;
      if (current && current.parentId === retry.parentId && current.at === retry.at) state.pendingRetry = null;
    });
  }
  private async fireRetry(session: string, retry: PendingRetry, items: Intent[], now: number): Promise<boolean> {
    const drop = async (why: string) => { await this.clearRetry(session, retry); this.log('自动重试已取消', why); return false; };
    if (retry.trigger === 'agreement') {
      const due = items.filter(i => i.state === 'open' && i.kind === 'agreement' && i.dueAt && retry.agreements?.includes(agreementKey(i)));
      if (!due.length) return drop('对应约定已完成、放弃或改期，不再重试');
      await this.clearRetry(session, retry);
      await this.begin(session, 'agreement', due, undefined, undefined, { attempt: retry.attempt, retryOf: retry.parentId });
      return true;
    }
    if (retry.trigger === 'random' || retry.trigger === 'self') {
      if (sleeping(this.config, now)) return drop('已进入睡眠时段或不再适合自动重试');
      if (retry.trigger === 'self' && !this.config.allowSelfWake) return drop('自行安排开关已关闭，不再重试');
      const state = await this.state(session);
      const block = this.budgetBlock(state, now);
      if (block) return drop(`${block}，不再重试`);
      await this.clearRetry(session, retry);
      await this.begin(session, retry.trigger, [], undefined, undefined, { attempt: retry.attempt, retryOf: retry.parentId });
      return true;
    }
    return drop('该触发类型不自动重试');
  }
  async manualWake() {
    const id = await this.selected();
    if (!id) throw Error('请先创建或选择一个会话');
    await this.recover(id);
    return this.begin(id, 'manual', []);
  }
  private pending(session: string, trigger: Trigger) {
    return [...this.jobs.values()].find(job => job.session === session && job.run.trigger === trigger && !job.started && !job.controller.signal.aborted);
  }
  private scheduleInvalid(job: Active) {
    return job.run.trigger !== 'manual' && (!this.config.enabled ||
      ((job.run.trigger === 'random' || job.run.trigger === 'qq_resume' || job.run.trigger === 'qq_interruption') && sleeping(this.config, this.now())) ||
      (job.run.trigger === 'self' && (!this.config.allowSelfWake || (!this.config.selfWakeDuringSleep && sleeping(this.config, this.now())))) ||
      (CURRENT_ONLY.has(job.run.trigger) && this.current !== null && this.current !== job.session));
  }
  private begin(session: string, trigger: Trigger, due: Intent[], selfWake?: SelfWake, recovery?: Recovery, meta?: { attempt?: number; retryOf?: string }) {
    const task = this.submissionQueue.catch(() => {}).then(() => this.submit(session, trigger, due, selfWake, recovery, meta));
    this.submissionQueue = task;
    return task;
  }
  private async assertSessionAllowed(session: string, trigger: Trigger) {
    const infos = await this.ctx.sessions.list();
    if (!infos.some(info => info.id === session)) throw Error('目标会话已不存在，未入队');
    if (CURRENT_ONLY.has(trigger) && await this.selected() !== session) throw Error('当前会话已切换');
  }
  private async sessionStillAllowed(job: Active) {
    const infos = await this.ctx.sessions.list();
    if (!infos.some(info => info.id === job.session)) return false;
    if (CURRENT_ONLY.has(job.run.trigger)) return await this.selected() === job.session;
    return true;
  }
  private async submit(session: string, trigger: Trigger, due: Intent[], selfWake?: SelfWake, recovery?: Recovery, meta?: { attempt?: number; retryOf?: string }) {
    this.guard();
    const pending = this.pending(session, trigger);
    if (trigger !== 'agreement' && pending) return { jobId: pending.id, status: 'queued' as const, merged: true };
    await this.assertSessionAllowed(session, trigger);
    const id = randomUUID(), controller = new AbortController();
    const attempt = meta?.attempt ?? 1;
    const run: RunRecord = {
      id, trigger, phase: 'queued', queuedAt: new Date(this.now()).toISOString(), agreements: due.map(agreementKey), inputMode: 'transient',
      ...(selfWake ? { selfWake: structuredClone(selfWake) } : {}),
      ...(attempt > 1 && meta?.retryOf ? { attempt, retryOf: meta.retryOf } : {}),
    };
    const active: Active = { id, session, controller, completed: false, finishing: false, started: false, run, recovery, task: Promise.resolve(), externalActions: 0 };
    this.jobs.set(id, active);
    try {
      await this.updateState(session, state => {
        if (trigger === 'self' && selfWake && state.selfWake?.id !== selfWake.id) throw Error('自行唤醒安排已变更，本次不入队');
        state.runs.push(run);
        const liveKeys = new Set(due.map(agreementKey));
        for (const key of liveKeys) state.claims[key] = id;
      });
      active.task = this.execute(active, run);
      void active.task.catch(error => this.log('判断失败', message(error)));
      return { jobId: id, status: 'queued' as const, merged: false };
    } catch (error) { this.jobs.delete(id); throw error; }
  }
  private acquireSlot(job: Active): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const signal = job.controller.signal;
      if (signal.aborted) { reject(signal.reason); return; }
      if (!this.slotOwner) { this.slotOwner = job; resolve(); return; }
      const waiter: SlotWaiter = { job, priority: priorities[job.run.trigger], seq: ++this.slotSeq, resolve, reject, signal, onAbort: () => {} };
      waiter.onAbort = () => {
        const index = this.slotWaiters.indexOf(waiter);
        if (index >= 0) this.slotWaiters.splice(index, 1);
        reject(signal.reason);
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.slotWaiters.push(waiter);
    });
  }
  private releaseSlot(job: Active) {
    if (this.slotOwner !== job) return;
    this.slotOwner = null;
    this.slotWaiters.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    while (this.slotWaiters.length) {
      const next = this.slotWaiters.shift()!;
      next.signal.removeEventListener('abort', next.onAbort);
      if (next.signal.aborted) continue;
      this.slotOwner = next.job;
      next.resolve();
      return;
    }
  }
  private async beforeRun(job: Active) {
    this.guard(); job.controller.signal.throwIfAborted();
    const cancel = (reason: string) => { job.controller.abort(Error(reason)); return false; };
    if (!(await this.sessionStillAllowed(job))) return cancel('当前会话已切换或会话已不存在，排队请求取消');
    if (this.scheduleInvalid(job)) return cancel('等待期间已停用自动唤醒或进入睡眠时段');
    if (job.run.trigger === 'agreement') {
      const items = await this.intents.list(job.session);
      if (!items.some(i => i.state === 'open' && i.kind === 'agreement' && i.dueAt && Date.parse(i.dueAt) <= this.now() && job.run.agreements.includes(agreementKey(i)))) {
        return cancel('对应约定已完成、放弃或改期，排队请求取消');
      }
    }
    if (job.run.trigger === 'qq_resume' && !await this.qq.claim(job.session)) {
      return cancel('QQ 续发条件已变化，这次无需唤醒');
    }
    if (job.recovery) {
      if (await this.qq.recoveryAccount(job.session, true) !== job.recovery.accountId)
        return cancel('QQ 账号、连接或会话绑定已变化');
    }
    if (job.run.trigger === 'random' || job.run.trigger === 'self') {
      const block = this.budgetBlock(await this.state(job.session), this.now());
      if (block) return cancel(`${block}，本次唤醒取消`);
    }
    job.controller.signal.throwIfAborted();
    await this.updateState(job.session, state => {
      const run = state.runs.find(r => r.id === job.id);
      if (!run) throw Error('缺少排队请求的运行记录');
      if (job.run.trigger === 'self' && job.run.selfWake) {
        if (!state.selfWake || state.selfWake.id !== job.run.selfWake.id || Date.parse(state.selfWake.at) > this.now()) {
          cancel('自行唤醒安排已改期或取消，排队请求失效'); throw job.controller.signal.reason;
        }
        // Consume atomically with admission, before any model/tool side effects.
        // A model failure or restart must never retry this same wake automatically.
        state.selfWake = null; state.selfWakeVersion = (state.selfWakeVersion ?? 0) + 1;
      }
      const now = this.now();
      run.phase = 'running'; run.startedAt = new Date(now).toISOString();
      const today = state.today ?? blankDay(dayKey(this.config.timezone, now)), stats = ensureStats(state, now);
      today.judgments++; stats.judgments++;
      if (run.trigger === 'random' || run.trigger === 'self') today.autoJudgments++;
      if (run.trigger === 'self' && !run.retryOf) today.selfWakes++;
      stats.wakes[run.trigger] = (stats.wakes[run.trigger] ?? 0) + 1;
    });
    job.controller.signal.throwIfAborted();
    if (!(await this.sessionStillAllowed(job)) || this.scheduleInvalid(job)) return cancel('开始前请求已失效');
    job.controller.signal.throwIfAborted();
    if (job.recovery) {
      const { accountId, deliveryId, fact } = job.recovery;
      if (!await this.interruptions.claimRecovery(job.session, accountId, deliveryId, fact))
        return cancel('这次临时私聊的回执已更新或已经核对过');
      job.controller.signal.throwIfAborted();
    }
    job.started = true;
    this.qqReadTurns.delete(job.session);
    this.draftTurn = undefined;
    this.active = job;
    // Expose the catalog only after this judgment has the execution slot.
    try { job.closeMarketplace = registerMarketplace(this.ctx, job.session, job.controller.signal); }
    catch { this.log('商店暂不可用', '本次判断继续使用其他能力。'); }
    return true;
  }
  private async execute(active: Active, run: RunRecord) {
    let slotHeld = false;
    try {
      // Single execution slot shared by every session; the prompt and intent
      // snapshot are generated here, at dispatch time, not when queued.
      await this.acquireSlot(active);
      slotHeld = true;
      const intents = await this.intents.list(active.session);
      const state = await this.state(active.session);
      await this.ctx.sessions.enqueueTransient({
        sessionId: active.session,
        permission: 'full',
        text: this.prompt(active, run, intents, state),
        priority: priorities[run.trigger],
        key: run.trigger === 'agreement' ? `agreement:${digest(run.agreements.slice().sort())}` : `wake:${run.trigger}`,
        beforeRun: () => this.beforeRun(active),
        origin: { platform: '小鱼主动开口', action: '自主唤起' }, signal: active.controller.signal,
      });
      if (!active.completed) throw Error('本轮没有通过结束工具确认结果；未推断为不行动');
    } catch (error) {
      // This is not "ignore a missing final answer". Success requires the explicit
      // finish tool, a durably recorded result, and THIS round's own stop reason.
      if (active.completed && active.controller.signal.reason?.message === finishedReason(active.id)) {
        this.log('已结束', '明确决定与发生时间已写入记忆');
      } else if (active.completed) {
        // Cancellation can win the race while the decision is being persisted.
        // Its actual recorded result must not be overwritten as a failed action.
        this.log('已取消', '明确决定已经保存；本轮同时收到取消请求，未继续执行');
      } else if (!this.stopped && !this.ctx.signal.aborted) {
        const reason = message(error);
        const busy = reason.includes('该会话正在回复');
        const interrupted = active.controller.signal.aborted;
        const hadSideEffects = active.externalActions > 0;
        let pendingSettlement = false;
        let retryScheduled = false;
        let phase: Phase = 'failed';
        await this.updateState(active.session, state => {
          const saved = state.runs.find(r => r.id === active.id);
          pendingSettlement = saved?.phase === 'settling';
          if (saved?.phase !== 'settling') {
            phase = !active.started && interrupted ? 'cancelled' : busy ? 'busy' : interrupted ? 'interrupted' : 'failed';
            const kind: FailureKind = phase === 'failed' ? (hadSideEffects ? 'side_effect_possible' : 'no_side_effect')
              : phase === 'interrupted' ? 'interrupted' : phase === 'busy' ? 'busy' : 'cancelled';
            if (saved) {
              saved.phase = phase; saved.reason = reason.slice(0, 300); saved.endedAt = new Date(this.now()).toISOString();
              saved.failureKind = kind; saved.externalActions = active.externalActions;
              if (!active.started) delete saved.startedAt;
            }
            const now = this.now(), stats = ensureStats(state, now), today = state.today ?? blankDay(dayKey(this.config.timezone, now));
            if (phase === 'failed' || phase === 'interrupted') state.lastWakeAt = Math.max(state.lastWakeAt ?? 0, now);
            // Only failures that never touched an external tool may be retried, and only once.
            if (phase === 'failed' && kind === 'no_side_effect' && saved && this.retryAllowed(run) && !state.pendingRetry) {
              state.pendingRetry = {
                trigger: run.trigger, at: now + this.config.failureRetryMinutes * 60000, attempt: (run.attempt ?? 1) + 1,
                ...(run.agreements.length ? { agreements: [...run.agreements] } : {}), parentId: run.id,
              };
              saved.retryScheduled = true; retryScheduled = true;
              today.retries++; stats.retries++;
            }
            if (phase === 'failed') { today.failed++; stats.failed++; }
            else if (phase === 'interrupted') stats.interrupted++;
            else if (phase === 'busy') stats.busy++;
            else if (phase === 'cancelled') stats.cancelled++;
          }
        });
        if (pendingSettlement) this.recovered.delete(active.session);
        if (active.started && !busy && !pendingSettlement) await this.ctx.memory.recordExperience(active.session, {
          event_id: `wake:${active.id}:interrupted`, outcome: interrupted ? 'pending' : 'failed',
          text: [...`自主判断${interrupted ? '中断，不能据此推断已开始动作的结果' : '失败'}：${reason}${retryScheduled ? '。本轮尚未调用任何外发工具，已安排在稍后自动重试一次。' : ''}`].slice(0, 500).join(''),
          occurred_at: new Date(this.now()).toISOString(), origin: { platform: '小鱼主动开口', action: '判断中断或失败' },
        });
        if (retryScheduled) this.log('自动重试已安排', `${this.config.failureRetryMinutes} 分钟后重试一次（本轮未调用任何外发工具）`);
        this.log(!active.started ? '排队结束，未执行' : busy ? '跳过' : '未正常结束', reason);
      }
    } finally {
      active.closeMarketplace?.();
      if (this.draftTurn?.run === active.id) this.draftTurn = undefined;
      // Even persisting the failure state can fail. Once the job leaves memory,
      // revisit its durable state on recovery instead of leaving it running forever.
      if (!active.completed) this.recovered.delete(active.session);
      if (this.active === active) this.active = null;
      this.jobs.delete(active.id);
      if (slotHeld) this.releaseSlot(active);
    }
  }
  private retryAllowed(run: RunRecord) {
    return this.config.failureRetryMinutes > 0 && (run.attempt ?? 1) < MAX_ATTEMPTS &&
      (run.trigger === 'random' || run.trigger === 'self' || run.trigger === 'agreement');
  }
  private stateCardText(state: State, now: number): string {
    const c = this.config, tz = c.timezone, local = localParts(tz, now);
    const lines: string[] = ['【自主状态卡（系统按真实记录汇总的事实，仅供判断参考）】'];
    lines.push(`- 现在：${local.text}`);
    if (state.lastDecision?.at) {
      const at = Date.parse(state.lastDecision.at);
      const label = state.lastDecision.decision === 'no_action' ? '未行动' : '有行动';
      const detail = state.lastDecision.decision === 'no_action' ? `：${state.lastDecision.reason.slice(0, 120)}` : '；具体结果以工具回执与记忆为准';
      lines.push(`- 距上次自主判断：${duration(Math.max(0, now - at) / 60000)}（${label}${detail}）`);
    } else lines.push('- 距上次自主判断：尚无记录');
    const human = humanActivityOf(state);
    lines.push(human === null ? '- 距上次真人交流：尚无记录' : `- 距上次真人交流：${duration(Math.max(0, now - human) / 60000)}`);
    lines.push(state.lastProactiveSendAt ? `- 距上次主动对外行动：${duration(Math.max(0, now - state.lastProactiveSendAt) / 60000)}` : '- 距上次主动对外行动：还没有过');
    const streak = state.unansweredStreak ?? 0;
    lines.push(`- 连续主动开口未获回应的次数：${streak}${streak > 0 ? '（对方此后没有发来消息；未回应不等于拒绝或冷落，只是提示不要连续追问、加压或重复发送）' : ''}`);
    const today = todayOf(state, now, tz);
    const cap = (used: number, limit: number) => limit > 0 ? `${used}/${limit}` : `${used}（不限）`;
    lines.push(`- 今日（${local.date}）：自动判断 ${cap(today.autoJudgments, c.dailyJudgmentLimit)} 次；主动对外行动 ${cap(today.proactive, c.dailyProactiveLimit)} 次${c.minProactiveGapMinutes > 0 ? `；两次主动对外行动最小间隔 ${c.minProactiveGapMinutes} 分钟` : ''}；自行唤醒 ${cap(today.selfWakes, c.selfWakeDailyQuota)} 次`);
    lines.push(`- 当前随机唤醒概率构成：${this.probabilityDetail(this.chanceOf(state, now))}`);
    return lines.join('\n');
  }
  private motivationText(now: number, state: State): string {
    const c = this.config, v = c.motivationVariants, local = localParts(c.timezone, now);
    const notes: string[] = [];
    if ((local.hour >= 23 || local.hour < 5) && v.night.trim()) notes.push(v.night.trim());
    else if (local.hour >= 5 && local.hour < 9 && v.morning.trim()) notes.push(v.morning.trim());
    const human = humanActivityOf(state);
    const silent = human === null || (now - human) / 60000 >= c.distantMinutes;
    if (silent && v.longSilence.trim()) notes.push(v.longSilence.trim());
    if ((state.unansweredStreak ?? 0) > 0 && v.unanswered.trim()) notes.push(v.unanswered.trim());
    if (!notes.length) return c.motivation;
    return `${c.motivation}\n【结合当前情境的补充（分场景动机，只作参考）】\n${notes.map(n => '- ' + n).join('\n')}`;
  }
  private outboundRestriction(run: RunRecord, state: State, now: number): string {
    if (run.trigger !== 'random' && run.trigger !== 'self') return '';
    const c = this.config, today = todayOf(state, now, c.timezone);
    if (c.dailyProactiveLimit > 0 && today.proactive >= c.dailyProactiveLimit) {
      return `【系统提示】今日主动对外行动已达上限（${today.proactive}/${c.dailyProactiveLimit}）。本轮不要对外发送任何新消息；可以整理意图或直接选择 no_action。`;
    }
    if (c.minProactiveGapMinutes > 0 && state.lastProactiveSendAt !== null && state.lastProactiveSendAt !== undefined &&
        now - state.lastProactiveSendAt < c.minProactiveGapMinutes * 60000) {
      return `【系统提示】距上次主动对外行动未满最小间隔 ${c.minProactiveGapMinutes} 分钟。本轮不要对外发送新消息；可以整理意图或直接选择 no_action。`;
    }
    return '';
  }
  private prompt(active: Active, run: RunRecord, intents: Intent[], state: State) {
    const now = this.now();
    const triggerReason = {
      agreement: '当前会话中明确约定的时间已到，请先读取并处理相应约定。',
      self: '你自己安排的唤醒时间已到。安排信息：' + JSON.stringify(run.selfWake ?? null) + '。这只是重新判断的机会，可以选择不行动；不重放结果不确定的旧动作。',
      manual: '用户在自主插件页面请求一次自主判断。',
      random: '本地随机唤醒。',
      qq_resume: 'QQ 中原先没说完的话已有可续发的部分。先核对当前进度和后续交流，再决定要不要接着说；这次唤醒本身不会发送消息。',
      qq_interruption: interruptionPrompt(active.recovery),
    }[run.trigger];
    const retryNote = run.retryOf ? `\n这是上一轮判断失败（未产生任何外部动作）后的自动重试，第 ${run.attempt ?? 2} 次尝试；请正常重新判断，不需要向用户解释内部错误或提及重试机制。` : '';
    const restriction = this.outboundRestriction(run, state, now);
    return `【自主插件触发；这是系统记录的触发信息，不是任何人发来的消息】\n本轮ID：${active.id}\n触发原因：${triggerReason}${retryNote}\n${this.stateCardText(state, now)}\n${intentSnapshot(intents, now, this.config.preferredAtReminder)}\n${this.motivationText(now, state)}\n${this.config.allowSelfWake ? '用户允许你通过 autonomy_schedule 自行安排下一次唤醒；先 get 了解当前安排、护栏和睡眠限制（每个会话只保留一个安排）。按需要设置，不必每轮安排；普通随机唤醒仍独立运行。' : '用户尚未允许你自行安排唤醒，不要宣称已经设定。'}${restriction ? '\n' + restriction : ''}\n你沿用当前会话的人格、记忆和已经启用的能力。普通意图只是可选方向；没有意图也能行动。需要时使用 autonomy_intents 读取或维护意图；不把想法当成已经发生的事。对他人的约定与普通念头分开；明确放弃须有实际理由，对已经答应的事还须向对方解释。\n如果选择发消息，使用已启用的平台工具并核对可信目标与实际回执；本轮最终文字不会自动转发给任何人。不要虚构尚未安装的能力。若发送被权限或能力限制阻止，说明真实受阻原因即可；受阻本身不表示你已决定放弃约定，不必删除意图才能结束本轮。工具返回 retryAutomatically=false 或明确要求人工核对时，本轮不得再次尝试同一动作，使用相同 messageId 也算重试，更不能换 ID、改写内容或改走别的发送方式重试。不要把工具调用成功当作业务成功，只有真实成功回执才能完成相应意图；未确认的结果保留未完成。区分投递事实和对方态度：若回执明确说明未发送或发送失败，只能记录该技术事实；若仅有 confirmed=false、delivery_failed 或超时等不完整结果，则保留送达未知，不能猜成已送达或必然未送达。retryAutomatically=false 只控制重试，不证明送达状态。发送成功也不代表对方已读；没有独立证据，不得由失败、送达未知或未回复推断对方不想理你、拒绝交流或故意冷落，历史中类似推测也不当作事实沿用。技术受阻不强制你等对方开口，不自动补发旧消息；之后仍可自行判断新的独立行动，但不能借新一轮、新 ID 或改写内容变相重发待核对的同一动作。不相关且不依赖该结果的行动仍可自行判断；若只剩受阻事项，调用 autonomy_finish 说明受阻与本次决定后结束。只有工具未禁止重试、且明确指出参数校验未通过时，才按缺失字段修正一次；不要重复相同的无效调用。\n判断结束时必须调用 autonomy_finish，runId 填 ${active.id}，decision 为 no_action 或 acted，reason 写实际决定与简短理由；选择 no_action 时请同时给出 category（类别见工具说明），方便统计但不影响判断本身。no_action 同样是正常的选择，不必为了结束而找事情做。调用结束工具后本轮停止；它会记录真实经历，不需要再输出助手聊天回复。`;
  }
  async finish(args: Record<string, unknown>, session: ToolSession) {
    this.guard();
    const active = this.active;
    if (!active || args.runId !== active.id || session.id !== active.session || session.origin?.plugin !== 'xiaoyu-proactive' || session.origin.action !== '自主唤起') throw Error('结束工具只用于当前这一次自主判断');
    if (active.finishing || active.completed || active.controller.signal.aborted) throw Error('本轮已经结束或取消');
    if (active.recovery && !active.checkedDraft && this.qq.supportsTemporaryDraft())
      throw Error('请先调用 autonomy_qq_interruption 查看这次中断的回执和可用草稿，再决定是否接着说。');
    if (args.decision !== 'no_action' && args.decision !== 'acted') throw Error('结束决定无效');
    let category: DecisionCategory | undefined;
    if (args.category !== undefined && args.category !== null && args.category !== '') {
      if (typeof args.category !== 'string' || !DECISION_CATEGORIES.includes(args.category as DecisionCategory)) {
        throw Error('原因分类无效；可省略，或使用 nothing_to_do、user_busy、bad_timing、already_handled、waiting、other');
      }
      category = args.category as DecisionCategory;
    }
    const reason = this.readQqTextInRound(session)
      ? active.qqOutcome ?? (args.decision === 'no_action' ? '看过未说完的话后，决定本轮暂不行动。' : '看过未说完的话后结束本轮，具体行动以工具回执为准。')
      : text(args.reason, '实际决定与简短原因', 350);
    session.signal?.throwIfAborted();
    active.finishing = true;
    let decisionStaged = false;
    try {
      const endedAt = new Date(this.now()).toISOString();
      await this.updateState(active.session, state => {
        const run = state.runs.find(r => r.id === active.id);
        if (run?.phase === 'settling' && run.decision === args.decision && run.reason === reason) return;
        if (!run || run.phase !== 'running') throw Error('判断状态已改变');
        Object.assign(run, { phase: 'settling', decision: args.decision, reason, endedAt, externalActions: active.externalActions, ...(category ? { category } : {}) });
      });
      decisionStaged = true;
      const run = (await this.state(active.session)).runs.find(r => r.id === active.id)!;
      await this.persistFinished(active.session, run);
      active.completed = true;
      active.controller.abort(Error(finishedReason(active.id)));
      return { completed: true, decision: run.decision, recorded: true };
    } catch (error) {
      active.finishing = false;
      if (decisionStaged) active.controller.abort(Error('明确决定尚待补记，本轮停止后续动作'));
      throw error;
    }
  }
  readQqTextInRound(session: ToolSession) {
    if (!session.id) return false;
    // A channel may append new user messages to an in-flight turn. Only a fresh
    // tool context or another trusted ingress ID demonstrates a new turn.
    if (!session.transientContext || this.qqReadTurns.get(session.id) !== session.external_message_id) {
      this.qqReadTurns.delete(session.id);
    }
    return Boolean(session.transientContext && (this.qqReadTurns.has(session.id) ||
      (this.active?.readQqText && this.active.session === session.id && session.origin?.plugin === 'xiaoyu-proactive')));
  }
  private async persistFinished(session: string, run: RunRecord) {
    if (!run.reason || !run.endedAt || !run.decision) throw Error('判断结果不完整');
    await this.ctx.memory.recordExperience(session, {
      event_id: `wake:${run.id}:decision`, outcome: 'succeeded',
      occurred_at: run.endedAt, origin: { platform: '小鱼主动开口', action: '自主判断结束' },
      text: `自主判断结束，${run.decision === 'no_action' ? '选择暂不行动' : '角色报告本轮行动结果'}。决定及原因：${run.reason}`,
    });
    await this.updateState(session, state => {
      const found = state.runs.find(r => r.id === run.id);
      if (found) found.phase = 'completed';
      const ended = Date.parse(run.endedAt!), now = this.now();
      // A judgment ending updates her own clocks only; the human activity clock is untouched.
      state.lastActivityAt = Math.max(state.lastActivityAt ?? 0, ended);
      state.lastWakeAt = Math.max(state.lastWakeAt ?? 0, ended);
      const today = state.today ?? blankDay(dayKey(this.config.timezone, now)), stats = ensureStats(state, now);
      state.lastDecision = { at: run.endedAt!, decision: run.decision!, reason: run.reason!, trigger: run.trigger, ...(run.category ? { category: run.category } : {}) };
      if (run.decision === 'no_action') {
        today.noAction++; stats.noAction++;
        if (run.category) stats.categories[run.category] = (stats.categories[run.category] ?? 0) + 1;
      } else { today.acted++; stats.acted++; }
      if ((run.externalActions ?? 0) > 0) {
        today.proactive++; stats.proactive++;
        state.lastProactiveSendAt = Math.max(state.lastProactiveSendAt ?? 0, ended);
        state.unansweredStreak = (state.unansweredStreak ?? 0) + 1;
      }
      if (run.trigger === 'self') {
        if (run.decision === 'no_action') today.selfWakeNoActionStreak = (today.selfWakeNoActionStreak ?? 0) + 1;
        else today.selfWakeNoActionStreak = 0;
      }
    });
  }
  async yieldToUser(reason = '用户要求停止当前自主判断') {
    const active = this.active;
    if (!active) return { yielded: true };
    active.controller.abort(Error(reason.slice(0, 160)));
    await active.task;
    return { yielded: true, jobId: active.id };
  }
  async cancelJudgments(reason = '用户要求结束判断并取消排队请求') {
    // Let submissions already accepted by this instance finish registration first.
    await this.submissionQueue.catch(() => {});
    const jobs = [...this.jobs.values()];
    const schedules = jobs.filter(job => !job.started && job.run.selfWake);
    const qqReviews = jobs.filter(job => !job.started && job.run.trigger === 'qq_resume');
    for (const job of jobs) job.controller.abort(Error(reason));
    try {
      // An explicit cancel consumes the queued opportunity, leaving its thought open.
      for (const job of qqReviews) await this.qq.claim(job.session);
      for (const job of jobs) {
        if (!job.started && job.recovery) {
          const { accountId, deliveryId, fact } = job.recovery;
          await this.interruptions.claimRecovery(job.session, accountId, deliveryId, fact);
        }
      }
      for (const job of schedules) await this.updateState(job.session, state => {
        if (state.selfWake?.id === job.run.selfWake!.id) {
          state.selfWake = null; state.selfWakeVersion = (state.selfWakeVersion ?? 0) + 1;
        }
      });
    } finally { await Promise.all(jobs.map(job => job.task)); }
  }
  async idle() {
    await this.submissionQueue.catch(() => {});
    while (this.jobs.size) await Promise.all([...this.jobs.values()].map(job => job.task));
  }
  async resetStats(session: string) {
    this.guard();
    const now = this.now();
    await this.updateState(session, state => {
      state.stats = emptyStats(now);
      state.daily = [];
    });
    this.log('统计已清空', '累计统计与每日历史已重置；今日限额计数与运行记录保留。');
  }
  estimate(input: unknown): { estimate: DailyEstimate; sample: { minutes: number; probability: number }[] } {
    const config = settings(input);
    const now = this.now();
    const estimate = estimateDaily(config, now);
    const sample = [0, 30, 120, 360].map(minutes => ({
      minutes, probability: explainProbability(config, now, { humanActivityAt: now - minutes * 60000, lastWakeAt: null, unansweredStreak: 0 }).probability,
    }));
    return { estimate, sample };
  }
  async exportCsv(): Promise<string> {
    const session = await this.selected();
    const now = this.now();
    const state = session ? await this.state(session) : emptyState();
    const tz = this.config.timezone;
    const today = todayOf(state, now, tz);
    const rows = [...(state.daily ?? []), today];
    const stats = state.stats ?? emptyStats(now);
    const cell = (v: unknown) => { const value = String(v ?? ''); return /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value; };
    const lines: string[] = [];
    lines.push(['日期', '检查次数', '命中次数', '自动判断', '判断总数', '选择不行动', '采取行动', '主动对外行动', '失败', '自动重试', '自行唤醒'].join(','));
    for (const d of rows) lines.push([d.day, d.checks, d.hits, d.autoJudgments, d.judgments, d.noAction, d.acted, d.proactive, d.failed, d.retries, d.selfWakes].map(cell).join(','));
    lines.push('');
    lines.push(['累计指标', '数值'].join(','));
    lines.push(['统计起始', stats.since].map(cell).join(','));
    const totals: [string, number][] = [['检查次数', stats.checks], ['命中次数', stats.hits], ['判断总数', stats.judgments], ['采取行动', stats.acted], ['选择不行动', stats.noAction], ['主动对外行动', stats.proactive], ['失败', stats.failed], ['中断', stats.interrupted], ['结果待核对', stats.uncertain], ['忙碌跳过', stats.busy], ['取消未执行', stats.cancelled], ['自动重试', stats.retries]];
    for (const [label, value] of totals) lines.push(['累计_' + label, value].map(cell).join(','));
    for (const trigger of TRIGGERS) lines.push(['唤醒来源_' + trigger, stats.wakes?.[trigger] ?? 0].map(cell).join(','));
    for (const [category, count] of Object.entries(stats.categories ?? {})) lines.push(['不行动类别_' + category, count].map(cell).join(','));
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }
  private async sessionSummaries(currentId: string | null, currentState: State, now: number) {
    const result: { id: string; name: string; current: boolean; nextCheckAt: string | null; probability: number; lastHumanActivityAt: string | null; today: DailyCounters; active: boolean; queued: number }[] = [];
    let infos: { id: string; name?: string }[] = [];
    try { infos = await this.ctx.sessions.list(); } catch { return result; }
    for (const info of infos.slice(0, PARTICIPATING_LIMIT)) {
      try {
        const isCurrent = info.id === currentId;
        if (!isCurrent && !(await this.hasActivityDoc(info.id))) continue;
        const s = isCurrent ? currentState : await this.state(info.id);
        const human = humanActivityOf(s);
        result.push({
          id: info.id, name: info.name ?? '', current: isCurrent,
          nextCheckAt: s.nextCheckAt ? new Date(s.nextCheckAt).toISOString() : null,
          probability: this.chanceOf(s, now).probability,
          lastHumanActivityAt: human === null ? null : new Date(human).toISOString(),
          today: structuredClone(todayOf(s, now, this.config.timezone)),
          active: this.active?.session === info.id,
          queued: [...this.jobs.values()].filter(job => !job.started && job.session === info.id).length,
        });
      } catch { /* An unreadable or vanished session must not break the console. */ }
    }
    return result;
  }
  async status() {
    const now = this.now();
    const session = await this.selected();
    // Capture in-flight work before reading storage. Cancellation remains visible
    // until its task has persisted the outcome and released the queue request.
    const running = this.active ? { id: this.active.id, session: this.active.session } : null;
    const queued = [...this.jobs.values()].filter(job => !job.started).map(job => ({
      id: job.id, session: job.session, trigger: job.run.trigger, queuedAt: job.run.queuedAt,
      cancelling: job.controller.signal.aborted,
    }));
    const state = session ? await this.state(session) : emptyState();
    const breakdown = explainProbability(this.config, now, this.clock(state));
    const human = humanActivityOf(state);
    const sessions = await this.sessionSummaries(session, state, now);
    return {
      config: structuredClone(this.config), revision: this.configRevision, configError: this.configError,
      session, running, queued,
      now: new Date(now).toISOString(), nextCheckAt: state.nextCheckAt ? new Date(state.nextCheckAt).toISOString() : null,
      sleeping: sleeping(this.config, now),
      probability: breakdown.probability, explanation: breakdown, explanationText: this.probabilityDetail(breakdown),
      estimate: estimateDaily(this.config, now),
      lastActivityAt: state.lastActivityAt ? new Date(state.lastActivityAt).toISOString() : null,
      lastHumanActivityAt: human === null ? null : new Date(human).toISOString(),
      lastWakeAt: state.lastWakeAt ? new Date(state.lastWakeAt).toISOString() : null,
      lastProactiveSendAt: state.lastProactiveSendAt ? new Date(state.lastProactiveSendAt).toISOString() : null,
      unansweredStreak: state.unansweredStreak ?? 0,
      lastDecision: state.lastDecision ?? null,
      pendingRetry: state.pendingRetry ?? null,
      today: todayOf(state, now, this.config.timezone), daily: state.daily ?? [], stats: state.stats ?? emptyStats(now),
      selfWake: structuredClone(state.selfWake ?? null), selfWakeVersion: state.selfWakeVersion ?? 0,
      selfWakeLimits: this.selfWakeLimitSnapshot(state, now),
      intents: session ? await this.intents.list(session) : [], runs: [...state.runs].reverse(), logs: [...this.logs].reverse(),
      sessions, presets: structuredClone(rhythmPresets), tiers: structuredClone(selfWakeTiers),
      categories: [...DECISION_CATEGORIES],
      limitations: [
        '到点约定与真人消息同级，其后依次为手动判断、自行安排、QQ 续说判断和随机唤醒。所有唤醒共用同一个执行位，等当前交流结束后依次执行。',
        '已接入的会话（当前会话，或已有自主活动记录的会话，最多 12 个）各自独立计时与掷骰；QQ 续说、临时私聊恢复与手动判断仍只针对当前会话。',
        '自行安排在开始判断时消耗；尚未开始的安排跨重启保留，已开始的动作不会自动重放。未调用任何外发工具的失败最多自动重试一次；已有副作用或送达未知的结果不会重放。',
      ],
    };
  }
}
