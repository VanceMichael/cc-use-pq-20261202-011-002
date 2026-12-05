import { cap, conflict, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as catalog from '../providers/catalog.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from '../referrals/case.js';
import * as referralTransfers from '../referrals/transfers.js';
import type { OfferInput } from '../referrals/transfers.js';
import type { State } from '../storage/journal.js';
import { siteCompletion } from './views.js';
import {
    assertPlanActive, commonIntersection, legIdFor, partyLabels, planUsage, requiredParties,
    trackOf, validatePlanInput, windowSpan,
    type PartyKind, type PlanInput, type Site, type SitePlan,
} from './plan.js';

export interface SiteSelection {
    party: PartyKind;
    offerId: string;
}

interface BookingEntry {
    party: PartyKind;
    leg: referrals.Case;
    offer: referrals.Offer;
    providerId: string;
    selected: boolean;
}

/** 建立多厂区计划，并为每个厂区的每个承担方开立一条标准转介单（履约轨道首单） */
export function openPlan(state: State, input: PlanInput, now: Instant): SitePlan {
    validatePlanInput(input);
    if (state.plans[input.id]) {
        conflict('plan_exists', '该多厂区计划编号已使用');
    }
    const plan: SitePlan = {
        id: input.id,
        enterpriseId: input.enterpriseId,
        totalCap: input.totalCap,
        summary: input.summary,
        openedAt: now,
        status: 'active',
        sites: {},
        siteOrder: [],
    };
    for (const siteInput of input.sites) {
        const span = windowSpan(siteInput.windows);
        const site: Site = {
            id: siteInput.id,
            district: siteInput.district,
            place: siteInput.place,
            windows: siteInput.windows.map(window => ({ ...window })),
            joint: siteInput.parties.length === 2,
            tracks: {} as Site['tracks'],
            status: 'coordinating',
            updatedAt: now,
        };
        for (const requirement of siteInput.parties) {
            const legId = legIdFor(input.id, siteInput.id, requirement.party, 1);
            const leg = referrals.openCase(state.cases, {
                id: legId,
                enterpriseId: input.enterpriseId,
                district: siteInput.district,
                capability: requirement.capability,
                summary: `${input.summary}｜${siteInput.place ?? siteInput.id}｜${partyLabels[requirement.party]}${requirement.title ? `：${requirement.title}` : ''}`,
                openFrom: span.from,
                openUntil: span.to,
                maximumQuote: input.totalCap,
            }, now);
            leg.windows = siteInput.windows.map(window => ({ ...window }));
            leg.planLink = { planId: input.id, siteId: siteInput.id, party: requirement.party };
            site.tracks[requirement.party] = {
                party: requirement.party,
                capability: requirement.capability,
                title: requirement.title,
                legIds: [legId],
                activeLegId: legId,
            };
        }
        plan.sites[site.id] = site;
        plan.siteOrder.push(site.id);
    }
    state.plans[plan.id] = plan;
    return plan;
}

/** 为承担方轨道开立下一条重约履约单 */
function rotateLeg(state: State, plan: SitePlan, site: Site, party: PartyKind, now: Instant): referrals.Case {
    const track = trackOf(site, party);
    const sequence = track.legIds.length + 1;
    const legId = legIdFor(plan.id, site.id, party, sequence);
    if (state.cases[legId]) {
        conflict('leg_exists', '重约履约单编号已使用');
    }
    const span = windowSpan(site.windows);
    const leg = referrals.openCase(state.cases, {
        id: legId,
        enterpriseId: plan.enterpriseId,
        district: site.district,
        capability: track.capability,
        summary: `${plan.summary}｜${site.place ?? site.id}｜${partyLabels[party]}（重约第 ${sequence} 次）`,
        openFrom: span.from,
        openUntil: span.to,
        maximumQuote: plan.totalCap,
    }, now);
    leg.windows = site.windows.map(window => ({ ...window }));
    leg.planLink = { planId: plan.id, siteId: site.id, party };
    track.legIds.push(legId);
    track.activeLegId = legId;
    site.updatedAt = now;
    return leg;
}

/** 当前可报价的履约单；原单已取消/结束或轨道已清空时为同一承担方开立重约新单 */
function quotableLeg(state: State, plan: SitePlan, site: Site, party: PartyKind, now: Instant): referrals.Case {
    const track = trackOf(site, party);
    const current = track.activeLegId ? state.cases[track.activeLegId] : undefined;
    if (current && current.status === 'looking' && current.openUntil > now) {
        return current;
    }
    if (current && (current.status === 'cancelled' || current.status === 'ended')) {
        return rotateLeg(state, plan, site, party, now);
    }
    if (current) {
        // 已确认/办理中的轨道不能再报价，由 issue 给出标准状态冲突
        return current;
    }
    return rotateLeg(state, plan, site, party, now);
}

/** 机构为计划中某厂区的某承担方报价；底层复用标准邀约占位与资质/资金校验 */
export function issuePartyOffer(
    state: State,
    plan: SitePlan,
    site: Site,
    party: PartyKind,
    provider: catalog.Provider,
    input: OfferInput,
    now: Instant,
): referrals.Offer {
    assertPlanActive(plan);
    const leg = quotableLeg(state, plan, site, party, now);
    return referralTransfers.issue(state, leg, provider, input, now);
}

/**
 * 确认厂区：
 * - 联合厂区首次确认必须同时选中设备、流程两方的有效报价，事务内全部预检后一次性确认；
 *   任一方名额/资质/额度失效则整体失败，不产生只承诺另一方的半张预约。
 * - 已有确认方的联合厂区在一方缺席重约后，只需选择新承担方报价，并与幸存时段求交校验。
 * - 独立厂区选择一条报价即可确认，不受同计划其他厂区协调进度影响。
 */
export function confirmSite(
    state: State,
    plan: SitePlan,
    site: Site,
    selections: SiteSelection[],
    now: Instant,
) {
    assertPlanActive(plan);
    const required = requiredParties(site);
    const selectionByParty = new Map<PartyKind, string>();
    for (const selection of selections) {
        if (!site.tracks[selection.party]) {
            cap('party_not_required', '该厂区没有要求此承担方参加，不能按此选择确认');
        }
        if (selectionByParty.has(selection.party)) {
            cap('duplicate_party_selection', '同一承担方只能选择一条报价');
        }
        selectionByParty.set(selection.party, selection.offerId);
    }

    const entries: BookingEntry[] = [];
    const actionable: BookingEntry[] = [];
    for (const party of required) {
        const track = trackOf(site, party);
        const leg = track.activeLegId ? state.cases[track.activeLegId] : undefined;
        if (!leg) {
            conflict('party_leg_missing', `${partyLabels[party]}的履约单不存在，请先报价`);
        }
        if (leg.status === 'looking') {
            const offerId = selectionByParty.get(party);
            if (!offerId) {
                cap('joint_selection_incomplete', `确认${site.joint ? '联合' : ''}厂区须同时选择${partyLabels[party]}的有效报价`);
            }
            const offer = referrals.offerById(leg, offerId);
            if (!referrals.offerIsLive(offer, now)) {
                conflict('offer_not_live', `${partyLabels[party]}的报价已过期或被处理，请重新报价后再确认`);
            }
            const slot = calendar.slotById(state.calendar, offer.slotId);
            const provider = catalog.byProvider(state.providers, offer.providerId);
            const eligibility = referrals.eligibilityFor(leg, provider, state.calendar, offer.slotId);
            if (!eligibility || eligibility.accreditationId !== offer.eligibility.accreditationId) {
                conflict('offer_evidence_changed', `${partyLabels[party]}的资质或时段覆盖已变化，请重新办理报价`);
            }
            const hold = calendar.holdById(state.calendar, referralTransfers.holdKeyFor(leg.id, offer.id));
            if (hold.state !== 'held' || hold.expiresAt <= now
                || slot.status !== 'available' || slot.start <= now) {
                conflict('slot_commitment_lost',
                    `${partyLabels[party]}的名额刚被其他办理订走或保留已失效，联合厂区不能只承诺另一方`);
            }
            const entry: BookingEntry = { party, leg, offer, providerId: offer.providerId, selected: true };
            entries.push(entry);
            actionable.push(entry);
        } else if (leg.status === 'booked' || leg.status === 'in_service'
            || leg.status === 'ended' || leg.status === 'settled') {
            const offer = referrals.signedOffer(leg);
            entries.push({ party, leg, offer, providerId: offer.providerId, selected: false });
        } else {
            conflict('party_not_bookable', `${partyLabels[party]}当前没有可确认的预约，请先重新报价`);
        }
    }

    if (!actionable.length) {
        conflict('site_already_booked', '该厂区所有必到机构的时段均已确认，无需重复确认');
    }

    const slots = entries.map(entry => calendar.slotById(state.calendar, entry.offer.slotId));
    if (site.joint) {
        if (entries.length !== 2) {
            conflict('joint_parties_required', '联合厂区必须有设备机构与流程机构两方');
        }
        if (new Set(entries.map(entry => entry.providerId)).size !== entries.length) {
            conflict('joint_requires_two_providers', '联合厂区须由两家不同机构分别承担设备与流程事项');
        }
        const meeting = commonIntersection(slots);
        if (!meeting) {
            conflict('meeting_not_intersecting', '两家机构的实际会面时段没有相交，无法形成同场看线窗口');
        }
        for (const entry of entries) {
            const track = trackOf(site, entry.party);
            const provider = catalog.byProvider(state.providers, entry.providerId);
            const coverage = catalog.evidenceFor(provider, {
                district: site.district,
                capability: track.capability,
                from: meeting.from,
                to: meeting.to,
            });
            if (!coverage) {
                conflict('joint_window_uncovered',
                    `${partyLabels[entry.party]}的资质未覆盖所承担事项与相交的实际会面窗口`);
            }
        }
        site.meetingWindow = meeting;
    } else {
        const only = slots[0]!;
        site.meetingWindow = { from: only.start, to: only.end };
    }

    // 企业确认的计划总额上限：已占用（承诺+已付）+ 本批新确认报价
    const usage = planUsage(state.ledger.encumbrances, plan);
    const newQuote = actionable.reduce((sum, entry) => sum + entry.offer.quote, 0);
    if (usage.used + newQuote > plan.totalCap) {
        conflict('plan_cap_exceeded',
            `确认后占用 ${usage.used + newQuote} 分，超出企业确认的多厂区计划上限 ${plan.totalCap} 分`);
    }

    // 各地区资金计划与单企业额度的批内预检（与随后 reserve 的顺序核算一致）
    const batchReserved = new Map<string, number>();
    for (const entry of actionable) {
        const key = `${entry.offer.fundingId}|${plan.enterpriseId}`;
        const available = funding.totals(state.ledger, entry.offer.fundingId, plan.enterpriseId).available
            - (batchReserved.get(key) ?? 0);
        if (entry.offer.quote > available) {
            conflict('limit_exceeded', `${partyLabels[entry.party]}的报价超出该地区年度资金或企业额度，联合确认整体未生效`);
        }
        batchReserved.set(key, (batchReserved.get(key) ?? 0) + entry.offer.quote);
    }

    // 全部预检通过后才逐方确认；Journal 快照只在整个 mutate 成功后提交，失败即无任何半张预约
    const confirmed: unknown[] = [];
    for (const entry of actionable) {
        const outcome = referralTransfers.confirmAcceptedOffer(state, entry.leg, entry.offer, now, {
            enterpriseOverlap: false,
        });
        confirmed.push({
            party: entry.party,
            label: partyLabels[entry.party],
            legId: entry.leg.id,
            offerId: entry.offer.id,
            providerId: entry.providerId,
            quote: entry.offer.quote,
            appointmentState: outcome.appointment.state,
        });
    }

    site.confirmedAt ??= now;
    site.status = 'booked';
    site.updatedAt = now;
    return {
        planId: plan.id,
        siteId: site.id,
        joint: site.joint,
        status: site.status,
        meetingWindow: site.meetingWindow,
        confirmed,
        usage: planUsage(state.ledger.encumbrances, plan),
    };
}

/**
 * 某机构临时无法赴约：只释放该承担方当前已确认未开始的预约、履约单与额度，
 * 轨道回到待重约；同厂区幸存方、其他厂区的证据与款项一律不动。
 */
export function reportAbsence(
    state: State,
    plan: SitePlan,
    site: Site,
    party: PartyKind,
    reason: string,
    now: Instant,
) {
    assertPlanActive(plan);
    const track = trackOf(site, party);
    const leg = track.activeLegId ? state.cases[track.activeLegId] : undefined;
    if (!leg || leg.status !== 'booked') {
        conflict('party_not_booked', '该承担方当前没有已确认且尚未开始的预约，不能登记临时无法赴约');
    }
    const offer = referrals.signedOffer(leg);
    const holdId = referralTransfers.holdKeyFor(leg.id, offer.id);
    calendar.release(state.calendar, holdId, now, reason);
    work.closeWork(work.workById(state.work, leg.id), now, reason);
    funding.discard(state.ledger, leg.id, now, reason);
    referrals.endCase(leg, now, reason);
    track.activeLegId = undefined;
    site.meetingWindow = undefined;
    site.status = 'rebooking';
    site.updatedAt = now;
    return {
        planId: plan.id,
        siteId: site.id,
        party,
        label: partyLabels[party],
        legId: leg.id,
        holdId,
        releasedFunding: leg.id,
        reason,
        note: '仅该承担方厂区轨道回到重约，其他厂区与幸存方的证据和款项保留',
    };
}

/** 登记联合意见凭证；只有联合厂区所有必到机构全部完成且事项均被接受后才可提交 */
export function fileJointOpinion(
    state: State,
    plan: SitePlan,
    site: Site,
    evidence: string,
    note: string,
    now: Instant,
) {
    assertPlanActive(plan);
    if (!site.joint) {
        cap('opinion_joint_only', '只有设备与流程必到的联合厂区需要提交联合意见');
    }
    const completion = siteCompletion(state, site);
    if (!completion.allComplete) {
        const missing = completion.parties
            .filter(item => !item.complete)
            .map(item => `${item.label}(${item.stagesAccepted}/${item.stagesTotal} 事项已接受)`)
            .join('、');
        conflict('joint_parties_incomplete', `联合厂区所有必到机构完成全部事项并经企业接受后才能提交联合意见；尚未完成：${missing}`);
    }
    site.opinion ??= { attempts: [] };
    const latest = site.opinion.attempts.at(-1);
    if (latest && !latest.decision) {
        conflict('opinion_pending', '已有待企业接受的联合意见，不能重复提交');
    }
    if (latest?.decision === 'accepted') {
        conflict('opinion_accepted', '该厂区联合意见已被企业接受');
    }
    if (site.opinion.attempts.some(attempt => attempt.evidence === evidence)) {
        conflict('evidence_used', '该联合意见凭证已登记，请更换补齐凭证编号');
    }
    site.opinion.attempts.push({ evidence, note, filedAt: now });
    site.status = 'completed';
    site.updatedAt = now;
    return site.opinion;
}

/** 企业接受或退回联合意见；退回只保留意见历史，不撤销任何已接受的履约材料或款项 */
export function reviewJointOpinion(
    state: State,
    plan: SitePlan,
    site: Site,
    evidence: string,
    decision: 'accepted' | 'returned',
    note: string,
    now: Instant,
) {
    assertPlanActive(plan);
    const opinion = site.opinion;
    const attempt = opinion?.attempts.at(-1);
    if (!opinion || !attempt || attempt.evidence !== evidence || attempt.decision) {
        conflict('opinion_attempt_changed', '当前待审查的联合意见凭证已变更，请回读后确认');
    }
    attempt.decision = decision;
    attempt.decidedAt = now;
    attempt.decisionNote = note;
    if (decision === 'accepted') {
        // 接受时再次确认联合厂区所有必到机构均已完成全部事项验收
        const completion = siteCompletion(state, site);
        if (!completion.allComplete) {
            conflict('joint_parties_incomplete', '联合厂区所有必到机构完成后才能接受联合意见');
        }
        site.status = 'opinion_accepted';
    } else {
        site.status = 'completed';
    }
    site.updatedAt = now;
    return opinion;
}

/** 取消整份计划：逐单走既有终止流程，已验收材料与已付款项按既有规则保留 */
export function cancelPlan(state: State, plan: SitePlan, reason: string, now: Instant) {
    if (plan.status === 'cancelled') {
        conflict('plan_cancelled', '该多厂区计划已经取消');
    }
    const terminated: string[] = [];
    for (const siteId of plan.siteOrder) {
        const site = plan.sites[siteId]!;
        for (const party of requiredParties(site)) {
            const track = trackOf(site, party);
            for (const legId of track.legIds) {
                const record = state.cases[legId];
                if (record && ['looking', 'booked', 'in_service'].includes(record.status)) {
                    referralTransfers.terminate(state, record, reason, now);
                    terminated.push(legId);
                }
            }
        }
        site.status = 'rebooking';
        site.updatedAt = now;
    }
    plan.status = 'cancelled';
    plan.cancelledAt = now;
    plan.cancelReason = reason;
    return { planId: plan.id, status: plan.status, terminated };
}

/** 计划作用域履约路由使用：解析某承担方当前有效履约单并校验机构归属 */
export function currentPartyLeg(state: State, site: Site, party: PartyKind): referrals.Case {
    const track = trackOf(site, party);
    const leg = track.activeLegId ? state.cases[track.activeLegId] : undefined;
    if (!leg) {
        conflict('party_leg_missing', '该承担方当前没有履约单');
    }
    return leg;
}
