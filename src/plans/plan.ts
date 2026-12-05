import { cap, conflict, missing, type Instant } from '../rules.js';
import type { Capability } from '../providers/catalog.js';
import type { Encumbrance } from '../delivery/funding.js';

/** 联合厂区必须同场的两类承担机构；独立厂区只含其中一方 */
export const partyKinds = ['equipment', 'process'] as const;
export type PartyKind = (typeof partyKinds)[number];

export const partyLabels: Record<PartyKind, string> = {
    equipment: '设备机构',
    process: '流程机构',
};

export interface SiteWindow {
    from: Instant;
    to: Instant;
}

export interface PartyRequirement {
    party: PartyKind;
    capability: Capability;
    title?: string;
}

export interface SiteInput {
    id: string;
    /** 厂区地点对应的地区键，资金计划与资质地区均按此回查 */
    district: string;
    /** 地点文字说明，例如“苏州工业园区一号厂区” */
    place?: string;
    windows: SiteWindow[];
    parties: PartyRequirement[];
}

export interface PlanInput {
    id: string;
    enterpriseId: string;
    /** 企业为整份多厂区计划确认的总额上限（分） */
    totalCap: number;
    summary: string;
    sites: SiteInput[];
}

/** 一个承担方的报价/履约轨道；重约时会追加新的底层转介单 */
export interface PartyTrack {
    party: PartyKind;
    capability: Capability;
    title?: string;
    /** 该承担方历次创建的底层转介单编号（含已取消的历史单） */
    legIds: string[];
    /** 当前可报价或已确认的履约单 */
    activeLegId?: string;
}

export interface OpinionAttempt {
    evidence: string;
    note: string;
    filedAt: Instant;
    decision?: 'accepted' | 'returned';
    decidedAt?: Instant;
    decisionNote?: string;
}

export interface JointOpinion {
    attempts: OpinionAttempt[];
}

export type SiteStatus =
    | 'coordinating'
    | 'booked'
    | 'in_service'
    | 'completed'
    | 'opinion_accepted'
    | 'rebooking';

export interface Site {
    id: string;
    district: string;
    place?: string;
    windows: SiteWindow[];
    /** 两方必到即为必须联合办理的厂区 */
    joint: boolean;
    tracks: Record<PartyKind, PartyTrack>;
    /** 已确认的实际会面窗口：联合厂区为双方时段交集，独立厂区为其时段 */
    meetingWindow?: SiteWindow;
    confirmedAt?: Instant;
    opinion?: JointOpinion;
    status: SiteStatus;
    updatedAt: Instant;
}

export interface SitePlan {
    id: string;
    enterpriseId: string;
    totalCap: number;
    summary: string;
    openedAt: Instant;
    status: 'active' | 'cancelled';
    cancelledAt?: Instant;
    cancelReason?: string;
    sites: Record<string, Site>;
    siteOrder: string[];
}

export interface PlanUsage {
    cap: number;
    /** 各厂区各承担方仍在承诺中的额度合计 */
    committed: number;
    /** 已审核付款的额度合计 */
    paid: number;
    /** committed + paid，用于对照企业确认上限 */
    used: number;
    remaining: number;
}

export function planById(plans: Record<string, SitePlan>, id: string): SitePlan {
    return plans[id] ?? missing('plan_missing', '没有查到该多厂区办理计划');
}

export function siteById(plan: SitePlan, siteId: string): Site {
    return plan.sites[siteId] ?? missing('site_missing', '没有查到该厂区');
}

export function trackOf(site: Site, party: PartyKind): PartyTrack {
    return site.tracks[party] ?? missing('party_missing', '该厂区未要求此承担方参加');
}

export function requiredParties(site: Site): PartyKind[] {
    return partyKinds.filter(party => Boolean(site.tracks[party]));
}

export function validateWindows(windows: SiteWindow[]): void {
    if (!windows.length || windows.length > 5) {
        cap('site_windows', '每个厂区须提供一到五个可用窗口');
    }
    for (const window of windows) {
        if (!window.from || !window.to || window.from >= window.to) {
            cap('site_window', '厂区可用窗口结束须晚于起始');
        }
        if (Date.parse(window.to) - Date.parse(window.from) > 90 * 24 * 60 * 60_000) {
            cap('site_window_long', '单个厂区可用窗口不可超过九十天');
        }
    }
}

export function validatePlanInput(input: PlanInput): void {
    if (!input.sites.length || input.sites.length > 12) {
        cap('plan_sites', '一份多厂区计划须包含一到十二个厂区');
    }
    const siteIds = new Set<string>();
    const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
    for (const site of input.sites) {
        if (siteIds.has(site.id)) {
            cap('site_exists_in_plan', '同一计划内厂区编号不可重复');
        }
        siteIds.add(site.id);
        validateWindows(site.windows);
        if (site.parties.length < 1 || site.parties.length > 2) {
            cap('site_parties', '每个厂区须有一到两个需参加的服务事项');
        }
        const kinds = new Set<PartyKind>();
        for (const requirement of site.parties) {
            if (kinds.has(requirement.party)) {
                cap('site_party_duplicate', '同一厂区的同一承担方不可重复');
            }
            kinds.add(requirement.party);
            const firstLegId = legIdFor(input.id, site.id, requirement.party, 1);
            if (!idPattern.test(firstLegId)) {
                cap('plan_identifier_too_long', '计划或厂区编号过长，组合后的履约单编号须不超过 64 字符');
            }
        }
        if (site.parties.length === 2 && !(kinds.has('equipment') && kinds.has('process'))) {
            cap('site_parties_invalid', '必须联合办理的厂区须同时包含设备机构与流程机构');
        }
    }
}

/** 底层转介单编号：首单为 计划-厂区-承担方，重约轨道追加 -rN */
export function legIdFor(planId: string, siteId: string, party: PartyKind, sequence: number): string {
    const base = `${planId}-${siteId}-${party}`;
    return sequence <= 1 ? base : `${base}-r${sequence}`;
}

export function windowSpan(windows: SiteWindow[]): SiteWindow {
    return {
        from: windows.map(window => window.from).sort()[0]!,
        to: windows.map(window => window.to).sort().at(-1)!,
    };
}

/** 两个时段的左闭右开交集；不相交返回 undefined */
export function intersectSlots(
    first: { start: Instant; end: Instant },
    second: { start: Instant; end: Instant },
): SiteWindow | undefined {
    const from = first.start > second.start ? first.start : second.start;
    const to = first.end < second.end ? first.end : second.end;
    return from < to ? { from, to } : undefined;
}

/** 多个时段的公共交集（联合厂区两方实际同场窗口） */
export function commonIntersection(slots: { start: Instant; end: Instant }[]): SiteWindow | undefined {
    if (!slots.length) {
        return undefined;
    }
    let from = slots[0]!.start;
    let to = slots[0]!.end;
    for (const slot of slots.slice(1)) {
        const nextFrom = from > slot.start ? from : slot.start;
        const nextTo = to < slot.end ? to : slot.end;
        if (!(nextFrom < nextTo)) {
            return undefined;
        }
        from = nextFrom;
        to = nextTo;
    }
    return { from, to };
}

export function planLegIds(plan: SitePlan): string[] {
    return plan.siteOrder.flatMap(siteId =>
        requiredParties(plan.sites[siteId]!).flatMap(party => trackOf(plan.sites[siteId]!, party).legIds));
}

export function planUsage(encumbrances: Record<string, Encumbrance>, plan: SitePlan): PlanUsage {
    let committed = 0;
    let paid = 0;
    for (const legId of planLegIds(plan)) {
        const record = encumbrances[legId];
        if (!record) {
            continue;
        }
        committed += record.committed;
        paid += record.paid;
    }
    const used = committed + paid;
    return { cap: plan.totalCap, committed, paid, used, remaining: plan.totalCap - used };
}

export function latestOpinionAttempt(opinion: JointOpinion | undefined): OpinionAttempt | undefined {
    return opinion?.attempts.at(-1);
}

export function assertPlanActive(plan: SitePlan): void {
    if (plan.status !== 'active') {
        conflict('plan_cancelled', '该多厂区计划已取消，不能继续办理');
    }
}
