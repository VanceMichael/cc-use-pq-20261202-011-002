import { forbidden, keyFor, type Actor, type Instant } from '../rules.js';
import * as calendar from '../appointments/calendar.js';
import * as funding from '../delivery/funding.js';
import * as work from '../delivery/work.js';
import * as referrals from '../referrals/case.js';
import type { State } from '../storage/journal.js';
import {
    partyLabels, planLegIds, planUsage, requiredParties, trackOf,
    type PartyKind, type PartyTrack, type Site, type SitePlan,
} from './plan.js';

export type PartyStateKind =
    | 'missing'
    | 'quoting'
    | 'booked'
    | 'in_service'
    | 'completed'
    | 'settled'
    | 'ended'
    | 'cancelled';

export function planHasProvider(state: State, plan: SitePlan, providerId: string): boolean {
    return planLegIds(plan).some(legId =>
        state.cases[legId]?.offers.some(offer => offer.providerId === providerId));
}

export function assertPlanReadable(state: State, plan: SitePlan, actor: Actor): void {
    if (actor.role === 'desk' || actor.role === 'finance') {
        return;
    }
    if (actor.role === 'enterprise') {
        if (actor.id !== plan.enterpriseId) {
            forbidden();
        }
        return;
    }
    if (actor.role === 'provider') {
        if (!planHasProvider(state, plan, actor.id)) {
            forbidden();
        }
        return;
    }
    forbidden();
}

export function activeLeg(state: State, track: PartyTrack): referrals.Case | undefined {
    return track.activeLegId ? state.cases[track.activeLegId] : undefined;
}

export function derivePartyState(state: State, track: PartyTrack, now: Instant): PartyStateKind {
    const leg = activeLeg(state, track);
    if (!leg) {
        return 'missing';
    }
    switch (leg.status) {
        case 'looking':
            return leg.offers.some(offer => referrals.offerIsLive(offer, now)) ? 'quoting' : 'missing';
        case 'booked':
            return 'booked';
        case 'in_service': {
            const delivery = state.work[leg.id];
            return delivery && work.invoiceable(delivery).delivered ? 'completed' : 'in_service';
        }
        case 'settled':
            return 'settled';
        case 'ended': {
            const delivery = state.work[leg.id];
            return delivery && work.invoiceable(delivery).delivered ? 'completed' : 'ended';
        }
        case 'cancelled':
            return 'cancelled';
    }
}

export interface PartyCompletion {
    party: PartyKind;
    label: string;
    legId?: string;
    status: PartyStateKind;
    attended: boolean;
    stagesAccepted: number;
    stagesTotal: number;
    complete: boolean;
}

/** 联合意见闸门：所有必到承担方的全部事项均已交付并被企业接受 */
export function siteCompletion(state: State, site: Site): { allComplete: boolean; parties: PartyCompletion[] } {
    const parties = requiredParties(site).map(party => {
        const track = trackOf(site, party);
        const leg = activeLeg(state, track);
        const status = derivePartyState(state, track, '9999-12-31T23:59:59.999Z');
        const delivery = leg ? state.work[leg.id] : undefined;
        let stagesAccepted = 0;
        let stagesTotal = 0;
        let attended = false;
        if (delivery) {
            stagesTotal = delivery.stages.length;
            stagesAccepted = delivery.stages.filter(stage => work.latestAttempt(stage)?.decision === 'accepted').length;
        }
        attended = Boolean(leg && (leg.status === 'in_service' || leg.status === 'ended' || leg.status === 'settled'));
        const complete = Boolean(delivery && work.invoiceable(delivery).delivered);
        return { party, label: partyLabels[party], legId: leg?.id, status, attended, stagesAccepted, stagesTotal, complete };
    });
    return { allComplete: parties.every(item => item.complete), parties };
}

export function deriveSiteStatus(state: State, site: Site, now: Instant) {
    const latest = site.opinion?.attempts.at(-1);
    if (latest?.decision === 'accepted') {
        return 'opinion_accepted' as const;
    }
    const states = requiredParties(site).map(party => derivePartyState(state, trackOf(site, party), now));
    if (states.every(item => item === 'completed' || item === 'settled')) {
        return 'completed' as const;
    }
    if (states.some(item => item === 'missing' || item === 'cancelled')) {
        return site.confirmedAt ? 'rebooking' as const : 'coordinating' as const;
    }
    if (states.some(item => item === 'in_service')) {
        return 'in_service' as const;
    }
    if (states.every(item => item === 'booked' || item === 'in_service' || item === 'completed' || item === 'settled')) {
        return 'booked' as const;
    }
    return 'coordinating' as const;
}

function opinionView(site: Site) {
    if (!site.opinion) {
        return undefined;
    }
    const latest = site.opinion.attempts.at(-1);
    return {
        attempts: site.opinion.attempts.map(attempt => ({ ...attempt })),
        status: latest?.decision ?? 'pending',
        evidence: latest?.evidence,
        decidedAt: latest?.decidedAt,
        decisionNote: latest?.decisionNote,
    };
}

function partyView(state: State, site: Site, party: PartyKind, actor: Actor, now: Instant) {
    const track = trackOf(site, party);
    const leg = activeLeg(state, track);
    const stateKind = derivePartyState(state, track, now);
    const providerActor = actor.role === 'provider';
    const participates = track.legIds.some(legId =>
        state.cases[legId]?.offers.some(offer => offer.providerId === actor.id));
    const visibleDetail = !providerActor || participates;
    const statusView = leg ? referrals.caseStatus(leg, now) : undefined;
    const acceptedOffer = leg && leg.acceptedOffer
        ? leg.offers.find(offer => offer.id === leg.acceptedOffer)
        : undefined;
    const ownAccepted = acceptedOffer && (!providerActor || acceptedOffer.providerId === actor.id);
    const delivery = leg && ownAccepted ? state.work[leg.id] : undefined;
    const appointment = leg && acceptedOffer && ownAccepted
        ? calendar.holdById(state.calendar, keyFor(leg.id, acceptedOffer.id))
        : undefined;
    const fundingRecord = leg && acceptedOffer && ownAccepted && !providerActor
        ? funding.reservedById(state.ledger, leg.id)
        : undefined;

    return {
        party,
        label: partyLabels[party],
        capability: track.capability,
        title: track.title,
        state: stateKind,
        // 尚无已确定时间（无报价、报价中或已失效/取消）的承担方都属于厂区仍待补齐的一方
        missing: stateKind === 'missing' || stateKind === 'quoting' || stateKind === 'cancelled',
        activeLegId: track.activeLegId,
        legSequence: track.legIds.length,
        legs: track.legIds.map(legId => {
            const historical = state.cases[legId];
            return {
                legId,
                status: historical?.status ?? 'missing',
                finalReason: historical?.finalReason,
                providerIds: [...new Set((historical?.offers ?? []).map(offer => offer.providerId))],
            };
        }),
        offers: statusView
            ? (providerActor
                ? statusView.offers.filter(offer => offer.providerId === actor.id)
                : statusView.offers).map(offer => ({ ...offer }))
            : [],
        appointment: appointment ? { ...appointment } : undefined,
        provider: acceptedOffer && ownAccepted
            ? { id: acceptedOffer.providerId, label: state.providers[acceptedOffer.providerId]?.label ?? acceptedOffer.providerId }
            : undefined,
        slot: acceptedOffer && ownAccepted
            ? (() => {
                const slot = calendar.slotById(state.calendar, acceptedOffer.slotId);
                return { id: slot.id, start: slot.start, end: slot.end };
            })()
            : undefined,
        quote: acceptedOffer && ownAccepted ? acceptedOffer.quote : undefined,
        scope: acceptedOffer && ownAccepted ? acceptedOffer.scope : undefined,
        funding: fundingRecord ? {
            programId: fundingRecord.programId,
            quote: fundingRecord.quote,
            committed: fundingRecord.committed,
            paid: fundingRecord.paid,
            outcome: fundingRecord.outcome,
        } : undefined,
        delivery: delivery ? work.workStatus(delivery, now) : undefined,
        /** 提供方角色只能看到自己参与轨道的明细；结构与缺岗状态仍可见 */
        detailVisible: visibleDetail,
    };
}

export function planView(state: State, plan: SitePlan, actor: Actor, now: Instant) {
    assertPlanReadable(state, plan, actor);
    const usage = planUsage(state.ledger.encumbrances, plan);
    return {
        id: plan.id,
        enterpriseId: plan.enterpriseId,
        summary: plan.summary,
        openedAt: plan.openedAt,
        status: plan.status,
        cancelledAt: plan.cancelledAt,
        cancelReason: plan.cancelReason,
        totalCap: plan.totalCap,
        usage,
        sites: plan.siteOrder.map(siteId => {
            const site = plan.sites[siteId]!;
            const parties = requiredParties(site).map(party => partyView(state, site, party, actor, now));
            return {
                id: site.id,
                district: site.district,
                place: site.place,
                windows: site.windows.map(window => ({ ...window })),
                joint: site.joint,
                status: deriveSiteStatus(state, site, now),
                meetingWindow: site.meetingWindow ? { ...site.meetingWindow } : undefined,
                confirmedAt: site.confirmedAt,
                opinion: opinionView(site),
                missingParties: parties.filter(party => party.missing).map(party => party.party),
                parties,
            };
        }),
    };
}

export function materialsView(state: State, plan: SitePlan, actor: Actor) {
    assertPlanReadable(state, plan, actor);
    const providerActor = actor.role === 'provider';
    return {
        planId: plan.id,
        enterpriseId: plan.enterpriseId,
        totalCap: plan.totalCap,
        usage: planUsage(state.ledger.encumbrances, plan),
        sites: plan.siteOrder.map(siteId => {
            const site = plan.sites[siteId]!;
            return {
                siteId: site.id,
                district: site.district,
                place: site.place,
                joint: site.joint,
                meetingWindow: site.meetingWindow ? { ...site.meetingWindow } : undefined,
                opinion: opinionView(site),
                parties: requiredParties(site).map(party => {
                    const track = trackOf(site, party);
                    const legs = track.legIds
                        .filter(legId => !providerActor
                            || state.cases[legId]?.offers.some(offer => offer.providerId === actor.id))
                        .map(legId => {
                            const record = state.cases[legId];
                            const delivery = state.work[legId];
                            const encumbrance = state.ledger.encumbrances[legId];
                            const acceptedOffer = record?.acceptedOffer
                                ? record.offers.find(offer => offer.id === record.acceptedOffer)
                                : undefined;
                            return {
                                legId,
                                status: record?.status ?? 'missing',
                                providerId: acceptedOffer?.providerId,
                                providerLabel: acceptedOffer
                                    ? state.providers[acceptedOffer.providerId]?.label ?? acceptedOffer.providerId
                                    : undefined,
                                quote: acceptedOffer?.quote,
                                funding: encumbrance ? {
                                    programId: encumbrance.programId,
                                    quote: encumbrance.quote,
                                    committed: encumbrance.committed,
                                    paid: encumbrance.paid,
                                    outcome: encumbrance.outcome,
                                } : undefined,
                                stages: delivery ? delivery.stages.map(stage => ({
                                    stage: stage.stage,
                                    amount: stage.amount,
                                    withinHours: stage.withinHours,
                                    dueAt: stage.dueAt,
                                    attempts: stage.attempts.map(attempt => ({ ...attempt })),
                                })) : [],
                                invoices: delivery ? delivery.invoices.map(invoice => ({ ...invoice })) : [],
                            };
                        });
                    return { party, label: partyLabels[party], capability: track.capability, title: track.title, legs };
                }),
            };
        }),
    };
}
