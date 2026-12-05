import { allow, conflict, forbidden, owner } from '../rules.js';
import * as catalog from '../providers/catalog.js';
import * as work from '../delivery/work.js';
import * as referrals from '../referrals/case.js';
import * as referralTransfers from '../referrals/transfers.js';
import * as plans from '../plans/plan.js';
import * as planTransfers from '../plans/transfers.js';
import type { MutationRoute, Context } from './commands.js';
import * as input from './inputs.js';

function resolvePlan(context: Context) {
    return plans.planById(context.state.plans, context.ids[0]!);
}

function resolveSite(context: Context) {
    return plans.siteById(resolvePlan(context), context.ids[1]!);
}

function resolveParty(context: Context): plans.PartyKind {
    return input.choice(context.ids[2], '承担方', plans.partyKinds);
}

/** 计划作用域内当前承担方履约单，并要求调用方是该单成交机构（provider） */
function ownPartyLeg(context: Context) {
    const plan = resolvePlan(context);
    const site = plans.siteById(plan, context.ids[1]!);
    const party = resolveParty(context);
    const leg = planTransfers.currentPartyLeg(context.state, site, party);
    const offer = referrals.signedOffer(leg);
    owner(context.actor, 'provider', offer.providerId);
    return { plan, site, party, leg };
}

export const planMutations: MutationRoute[] = [
    {
        pattern: /^\/plans$/,
        operation: 'open_site_plan',
        run: ({ state, actor, body, now }) => {
            const request = input.planInput(body);
            if (actor.role !== 'desk') {
                owner(actor, 'enterprise', request.enterpriseId);
            }
            return planTransfers.openPlan(state, request, now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/parties\/([^/]+)\/offers$/,
        operation: 'issue_plan_offer',
        run: context => {
            const { state, actor, body, now } = context;
            allow(actor, 'provider');
            const plan = resolvePlan(context);
            const site = resolveSite(context);
            const party = resolveParty(context);
            const provider = catalog.byProvider(state.providers, actor.id);
            return planTransfers.issuePartyOffer(state, plan, site, party, provider, input.offerInput(body), now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/confirm$/,
        operation: 'confirm_site',
        run: context => {
            const { state, actor, body, now } = context;
            const plan = resolvePlan(context);
            const site = resolveSite(context);
            if (actor.role === 'enterprise') {
                owner(actor, 'enterprise', plan.enterpriseId);
            } else {
                allow(actor, 'desk');
            }
            const selections = input.planSelectionInput(body);
            return planTransfers.confirmSite(state, plan, site, selections, now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/parties\/([^/]+)\/absence$/,
        operation: 'report_party_absence',
        run: context => {
            const { state, actor, body, now } = context;
            const plan = resolvePlan(context);
            const site = resolveSite(context);
            const party = resolveParty(context);
            if (actor.role === 'provider') {
                const track = plans.trackOf(site, party);
                const leg = track.activeLegId ? state.cases[track.activeLegId] : undefined;
                const offer = leg ? referrals.signedOffer(leg) : undefined;
                if (!offer || offer.providerId !== actor.id) {
                    forbidden();
                }
            } else {
                allow(actor, 'desk');
            }
            const reason = input.text(body.reason, '缺席理由', 500);
            return planTransfers.reportAbsence(state, plan, site, party, reason, now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/opinion$/,
        operation: 'file_joint_opinion',
        run: context => {
            const { state, actor, body, now } = context;
            const plan = resolvePlan(context);
            const site = resolveSite(context);
            if (actor.role === 'provider') {
                const siteLegs = Object.values(site.tracks).flatMap(track => track.legIds);
                const inSite = siteLegs.some(legId =>
                    state.cases[legId]?.offers.some(offer => offer.providerId === actor.id));
                if (!inSite) {
                    forbidden();
                }
            } else {
                allow(actor, 'desk');
            }
            const opinion = input.opinionInput(body);
            return planTransfers.fileJointOpinion(state, plan, site, opinion.evidence, opinion.note, now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/opinion\/review$/,
        operation: 'review_joint_opinion',
        run: context => {
            const { state, actor, body, now } = context;
            const plan = resolvePlan(context);
            const site = resolveSite(context);
            owner(actor, 'enterprise', plan.enterpriseId);
            const review = input.opinionReviewInput(body);
            return planTransfers.reviewJointOpinion(state, plan, site, review.evidence, review.decision, review.note, now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/cancel$/,
        operation: 'cancel_site_plan',
        run: context => {
            const { state, actor, body, now } = context;
            const plan = resolvePlan(context);
            if (actor.role === 'enterprise') {
                owner(actor, 'enterprise', plan.enterpriseId);
            } else {
                allow(actor, 'desk');
            }
            return planTransfers.cancelPlan(state, plan, input.text(body.reason, '取消理由', 500), now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/parties\/([^/]+)\/attend$/,
        operation: 'plan_register_attendance',
        run: context => {
            const { state, now } = context;
            const { leg } = ownPartyLeg(context);
            return referralTransfers.attend(state, leg, now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/parties\/([^/]+)\/stages\/([^/]+)\/report$/,
        operation: 'plan_report_stage',
        run: context => {
            const { state, body, now, ids } = context;
            const { leg } = ownPartyLeg(context);
            if (leg.status !== 'in_service') {
                conflict('referral_not_in_service', '只有办理中的预约可登记或验收交付');
            }
            const stage = input.choice(ids[3], '阶段', work.stageNames);
            const evidence = input.identifier(body.evidence, '交付凭证');
            const note = input.text(body.note, '交付说明', 500);
            return work.reportStage(work.workById(state.work, leg.id), stage, evidence, note, now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/parties\/([^/]+)\/stages\/([^/]+)\/review$/,
        operation: 'plan_review_stage',
        run: context => {
            const { state, actor, body, now, ids } = context;
            const plan = resolvePlan(context);
            owner(actor, 'enterprise', plan.enterpriseId);
            const site = resolveSite(context);
            const party = resolveParty(context);
            const leg = planTransfers.currentPartyLeg(state, site, party);
            if (leg.status !== 'in_service') {
                conflict('referral_not_in_service', '只有办理中的预约可登记或验收交付');
            }
            const stage = input.choice(ids[3], '阶段', work.stageNames);
            const evidence = input.identifier(body.evidence, '交付凭证');
            const note = input.text(body.note, '交付说明', 500);
            const decision = input.choice(body.decision, '验收结论', ['accepted', 'returned'] as const);
            return work.decideStage(work.workById(state.work, leg.id), stage, evidence, decision, note, now);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/parties\/([^/]+)\/invoices$/,
        operation: 'plan_file_invoice',
        run: context => {
            const { state, body } = context;
            const { leg } = ownPartyLeg(context);
            return work.fileInvoice(
                work.workById(state.work, leg.id),
                input.identifier(body.id, '请款编号'),
                input.money(body.amount, '申请金额'),
                input.list(body.evidence, '已验收事项凭证', 1, 3, item => input.identifier(item, '凭证编号')),
                context.now,
            );
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/sites\/([^/]+)\/parties\/([^/]+)\/invoices\/([^/]+)\/review$/,
        operation: 'plan_review_invoice',
        run: context => {
            const { state, actor, now, ids, body } = context;
            allow(actor, 'finance');
            const site = resolveSite(context);
            const party = resolveParty(context);
            const leg = planTransfers.currentPartyLeg(state, site, party);
            return referralTransfers.finishInvoice(state, leg, ids[3]!,
                input.choice(body.decision, '审核结论', ['approved', 'declined'] as const),
                input.text(body.note, '审核说明', 500),
                input.optional(body.receipt, item => input.identifier(item, '付款回单')), now);
        },
    },
];
