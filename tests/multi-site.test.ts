import assert from 'node:assert/strict';
import test from 'node:test';
import { harness, desk, finance, p1, p2, e1, e2, provider, scope, type Harness } from './support.js';
import type { Actor } from '../src/rules.js';

const p3: Actor = { role: 'provider', id: 'p3' };

const BASE = '2026-12-07T09:00:00.000Z';

const scope4k = [
    { stage: 'intake' as const, amount: 1000, withinHours: 2 },
    { stage: 'assessment' as const, amount: 1000, withinHours: 24 },
    { stage: 'handoff' as const, amount: 2000, withinHours: 48 },
];

const scope3k = [
    { stage: 'intake' as const, amount: 1000, withinHours: 2 },
    { stage: 'assessment' as const, amount: 1000, withinHours: 24 },
    { stage: 'handoff' as const, amount: 1000, withinHours: 48 },
];

function slotBody(id: string, providerId: string, start: string, end: string, capacity = 1) {
    return { id, providerId, start, end, capacity, capabilities: ['diagnostics'] };
}

function offerBody(id: string, slotId: string, minutesHeld = 1440, lines: typeof scope = scope) {
    return { id, slotId, minutesHeld, scope: lines };
}

function windowBody(from: string, to: string) {
    return { from, to };
}

function jointSite(id: string, district: string, windows: { from: string; to: string }[], place?: string) {
    return {
        id, district, place, windows,
        parties: [
            { party: 'equipment', capability: 'diagnostics', title: '设备机构看线' },
            { party: 'process', capability: 'diagnostics', title: '流程机构看线' },
        ],
    };
}

function soloSite(id: string, district: string, windows: { from: string; to: string }[], party = 'equipment') {
    return {
        id, district, windows,
        parties: [{ party, capability: 'diagnostics', title: '独立生产诊断' }],
    };
}

function planBody(id = 'plan1', totalCap = 30000, sites: unknown[] = []) {
    return { id, enterpriseId: e1.id, totalCap, summary: '一家企业多厂区生产诊断统筹', sites };
}

async function registerNorthSouth(h: Harness, southProvider = true) {
    await h.ok('/providers', desk, provider('p1', 'north', ['north']));
    await h.ok('/providers', desk, provider('p2', 'north', ['north']));
    await h.ok('/funds', finance, { id: 'fund-n', district: 'north', year: 2026, budget: 100000, enterpriseLimit: 50000 });
    if (southProvider) {
        await h.ok('/providers', desk, provider('p3', 'south', ['south']));
        await h.ok('/funds', finance, { id: 'fund-s', district: 'south', year: 2026, budget: 100000, enterpriseLimit: 50000 });
    }
}

async function getPlan(h: Harness, id: string, who: Actor = e1) {
    return h.get('/plans/' + id, who);
}

function siteOf(view: any, siteId: string) {
    return view.sites.find((site: any) => site.id === siteId);
}

function partyOf(siteView: any, party: string) {
    return siteView.parties.find((entry: any) => entry.party === party);
}

async function acceptAllStages(h: Harness, pathPrefix: string, actor: Actor, prefix: string) {
    for (const stage of ['intake', 'assessment', 'handoff'] as const) {
        const evidence = `${prefix}-${stage}`;
        await h.ok(`${pathPrefix}/stages/${stage}/report`, actor, { evidence, note: `登记${stage}凭证` });
        await h.ok(`${pathPrefix}/stages/${stage}/review`, e1, { evidence, decision: 'accepted', note: '企业验收通过' });
    }
}

async function rawGet(h: Harness, path: string, who: Actor) {
    const response = await fetch(h.origin + path, {
        headers: { 'x-desk-role': who.role, 'x-desk-actor': who.id },
    });
    return { status: response.status, data: await response.json() as any };
}

test('多厂区计划：独立厂区先行确认，联合厂区双方原子确认，计划视图回查缺岗/时间/额度', async t => {
    const h = await harness(t);
    await registerNorthSouth(h);
    await h.ok('/slots', p1, slotBody('je-slot', 'p1', '2026-12-08T14:00:00.000Z', '2026-12-08T16:00:00.000Z'));
    await h.ok('/slots', p2, slotBody('jp-slot', 'p2', '2026-12-08T15:00:00.000Z', '2026-12-08T17:00:00.000Z'));
    await h.ok('/slots', p3, slotBody('ss-slot', 'p3', '2026-12-09T10:00:00.000Z', '2026-12-09T11:00:00.000Z'));
    await h.ok('/slots', p1, slotBody('legacy-slot', 'p1', '2026-12-10T10:00:00.000Z', '2026-12-10T11:00:00.000Z'));

    const created = await h.ok('/plans', e1, planBody('plan1', 30000, [
        jointSite('joint-east', 'north', [windowBody('2026-12-08T13:00:00.000Z', '2026-12-08T18:00:00.000Z')], '苏州东厂区'),
        soloSite('solo-south', 'south', [windowBody('2026-12-09T09:00:00.000Z', '2026-12-09T18:00:00.000Z')]),
    ]));
    assert.equal(created.result.siteOrder.length, 2);
    assert.ok(created.result.sites['joint-east']);
    assert.equal(created.result.sites['joint-east'].tracks.equipment.legIds[0], 'plan1-joint-east-equipment');

    // 两家机构分别给联合厂区报价，独立厂区由 p3 报价
    await h.ok('/plans/plan1/sites/joint-east/parties/equipment/offers', p1, offerBody('je-o1', 'je-slot'));
    await h.ok('/plans/plan1/sites/joint-east/parties/process/offers', p2, offerBody('jp-o1', 'jp-slot'));
    await h.ok('/plans/plan1/sites/solo-south/parties/equipment/offers', p3, offerBody('ss-o1', 'ss-slot'));

    // 独立厂区不必等待联合厂区协调，先确认
    const soloConfirm = await h.ok('/plans/plan1/sites/solo-south/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'ss-o1' }],
    });
    assert.equal(soloConfirm.result.confirmed[0].appointmentState, 'confirmed');
    assert.equal(soloConfirm.result.usage.committed, 6000);

    let view = await getPlan(h, 'plan1');
    let joint = siteOf(view, 'joint-east');
    let solo = siteOf(view, 'solo-south');
    assert.deepEqual(joint.missingParties, ['equipment', 'process']);
    assert.equal(joint.status, 'coordinating');
    assert.equal(solo.status, 'booked');
    assert.deepEqual(solo.missingParties, []);
    assert.equal(partyOf(solo, 'equipment').slot.start, '2026-12-09T10:00:00.000Z');
    assert.equal(partyOf(solo, 'equipment').funding.committed, 6000);

    // 联合厂区一次性确认双方
    const jointConfirm = await h.ok('/plans/plan1/sites/joint-east/confirm', e1, {
        selections: [
            { party: 'equipment', offerId: 'je-o1' },
            { party: 'process', offerId: 'jp-o1' },
        ],
    });
    assert.equal(jointConfirm.result.confirmed.length, 2);
    assert.deepEqual(jointConfirm.result.meetingWindow, {
        from: '2026-12-08T15:00:00.000Z', to: '2026-12-08T16:00:00.000Z',
    });
    assert.equal(jointConfirm.result.usage.committed, 18000);

    view = await getPlan(h, 'plan1');
    joint = siteOf(view, 'joint-east');
    solo = siteOf(view, 'solo-south');
    assert.equal(joint.status, 'booked');
    assert.deepEqual(joint.missingParties, []);
    assert.deepEqual(joint.meetingWindow, { from: '2026-12-08T15:00:00.000Z', to: '2026-12-08T16:00:00.000Z' });
    assert.equal(partyOf(joint, 'equipment').provider.id, 'p1');
    assert.equal(partyOf(joint, 'equipment').appointment.state, 'confirmed');
    assert.equal(partyOf(joint, 'process').provider.id, 'p2');
    assert.equal(partyOf(joint, 'process').slot.end, '2026-12-08T17:00:00.000Z');
    assert.deepEqual(view.usage, { cap: 30000, committed: 18000, paid: 0, used: 18000, remaining: 12000 });

    // 原有单厂区单机构转介流程在同一日志中继续可用
    await h.ok('/referrals', e1, {
        id: 'legacy-r', enterpriseId: e1.id, district: 'north', capability: 'diagnostics',
        summary: '原流程单厂区转介', openFrom: '2026-12-10T00:00:00.000Z', openUntil: '2026-12-11T00:00:00.000Z', maximumQuote: 7000,
    });
    await h.ok('/referrals/legacy-r/offers', p1, offerBody('legacy-o1', 'legacy-slot'));
    const legacy = await h.ok('/referrals/legacy-r/offers/legacy-o1/accept', e1, {});
    assert.equal(legacy.result.referral.status, 'booked');
    const legacyView = await h.get('/referrals/legacy-r', e1);
    assert.equal(legacyView.status, 'booked');
    assert.equal(legacyView.funding.committed, 6000);

    // 联合厂区履约与联合意见验收
    h.setTime('2026-12-08T15:30:00.000Z');
    await h.ok('/plans/plan1/sites/joint-east/parties/equipment/attend', p1, {});
    await h.ok('/plans/plan1/sites/joint-east/parties/process/attend', p2, {});
    const eqPrefix = '/plans/plan1/sites/joint-east/parties/equipment';
    const prPrefix = '/plans/plan1/sites/joint-east/parties/process';
    await acceptAllStages(h, eqPrefix, p1, 'je');
    await acceptAllStages(h, prPrefix, p2, 'jp');
    view = await getPlan(h, 'plan1');
    joint = siteOf(view, 'joint-east');
    assert.equal(partyOf(joint, 'equipment').delivery.invoiceable.maximum, 6000);
    assert.equal(partyOf(joint, 'process').delivery.invoiceable.delivered, true);

    await h.ok('/plans/plan1/sites/joint-east/opinion', desk, {
        evidence: 'joint-op-1', note: '设备与流程两方同场看线，形成联合诊断意见',
    });
    const opinionReview = await h.ok('/plans/plan1/sites/joint-east/opinion/review', e1, {
        evidence: 'joint-op-1', decision: 'accepted', note: '联合意见完整',
    });
    assert.equal(opinionReview.result.attempts.at(-1).decision, 'accepted');
    view = await getPlan(h, 'plan1');
    joint = siteOf(view, 'joint-east');
    assert.equal(joint.status, 'opinion_accepted');
    assert.equal(joint.opinion.status, 'accepted');

    // 材料按厂区、承担方、事项回查
    const materials = await h.get('/plans/plan1/materials', e1);
    const jointMaterials = materials.sites.find((site: any) => site.siteId === 'joint-east');
    const equipmentMaterials = jointMaterials.parties.find((p: any) => p.party === 'equipment');
    assert.deepEqual(equipmentMaterials.legs[0].stages.map((s: any) => s.attempts[0].evidence),
        ['je-intake', 'je-assessment', 'je-handoff']);
    assert.ok(equipmentMaterials.legs[0].stages.every((s: any) => s.attempts[0].decision === 'accepted'));
});

test('联合确认时任一方名额已被别单订走或报价失效，整体不产生半张预约，重约后可补齐', async t => {
    const h = await harness(t);
    await registerNorthSouth(h, false);
    await h.ok('/slots', p1, slotBody('slot1', 'p1', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    await h.ok('/slots', p2, slotBody('slot2', 'p2', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    await h.ok('/plans', e1, planBody('plan2', 20000, [
        jointSite('j', 'north', [windowBody('2026-12-08T09:00:00.000Z', '2026-12-08T13:00:00.000Z')]),
    ]));
    // 设备方报价保留很短，流程方报价稍长
    await h.ok('/plans/plan2/sites/j/parties/equipment/offers', p1, offerBody('je-o1', 'slot1', 20));
    await h.ok('/plans/plan2/sites/j/parties/process/offers', p2, offerBody('jp-o1', 'slot2', 50));

    // 时间越过设备方报价有效期；另一家企业的别单把同一时段正式订走
    h.setTime('2026-12-07T09:25:00.000Z');
    await h.ok('/referrals', e2, {
        id: 'rx', enterpriseId: e2.id, district: 'north', capability: 'diagnostics',
        summary: '别单订走设备时段', openFrom: '2026-12-08T00:00:00.000Z', openUntil: '2026-12-10T00:00:00.000Z', maximumQuote: 7000,
    });
    await h.ok('/referrals/rx/offers', p1, offerBody('rx-o1', 'slot1', 30));
    await h.ok('/referrals/rx/offers/rx-o1/accept', e2, {});

    // 联合确认必须整体失败
    await h.denied('/plans/plan2/sites/j/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'je-o1' }, { party: 'process', offerId: 'jp-o1' }],
    }, 409, 'offer_not_live');

    // 没有任何一方被确认：计划无额度占用、无履约单，流程方原占位仍在
    const view = await getPlan(h, 'plan2');
    assert.equal(view.usage.committed, 0);
    assert.equal(view.usage.paid, 0);
    const j = siteOf(view, 'j');
    // 设备方报价已失效（state=missing），流程方仍有在途报价（state=quoting），两者都未取得确定时间
    assert.deepEqual(j.missingParties, ['equipment', 'process']);
    assert.equal(partyOf(j, 'equipment').state, 'missing');
    assert.equal(partyOf(j, 'process').state, 'quoting');
    assert.equal(partyOf(j, 'process').offers[0].status, 'held');
    const equipmentLeg = await h.get('/referrals/plan2-j-equipment', e1);
    assert.equal(equipmentLeg.status, 'looking');
    assert.equal(equipmentLeg.delivery, undefined);
    const windowQuery = '?from=2026-12-08T09:00:00Z&to=2026-12-08T18:00:00Z';
    const slots = await h.get('/slots' + windowQuery, desk);
    const remaining = Object.fromEntries(slots.map((s: any) => [s.id, s.remaining]));
    assert.equal(remaining.slot1, 0); // 别单正式确认
    assert.equal(remaining.slot2, 0); // 流程方未确认报价仍占位
    const fund = await h.get('/funds/fund-n', finance);
    assert.equal(fund.reserved, 6000); // 只有 e2 别单占用

    // 过期后双方改约新时段，重新组成相交窗口并一次性确认
    h.setTime('2026-12-07T09:55:00.000Z');
    await h.ok('/slots', p1, slotBody('je2', 'p1', '2026-12-08T11:00:00.000Z', '2026-12-08T12:00:00.000Z'));
    await h.ok('/slots', p2, slotBody('jp2', 'p2', '2026-12-08T11:30:00.000Z', '2026-12-08T12:30:00.000Z'));
    await h.ok('/plans/plan2/sites/j/parties/equipment/offers', p1, offerBody('je-o2', 'je2', 60));
    await h.ok('/plans/plan2/sites/j/parties/process/offers', p2, offerBody('jp-o2', 'jp2', 60));
    const recovered = await h.ok('/plans/plan2/sites/j/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'je-o2' }, { party: 'process', offerId: 'jp-o2' }],
    });
    assert.equal(recovered.result.status, 'booked');
    assert.deepEqual(recovered.result.meetingWindow, {
        from: '2026-12-08T11:30:00.000Z', to: '2026-12-08T12:00:00.000Z',
    });
    assert.equal(recovered.result.usage.committed, 12000);
});

test('企业确认的计划总额上限约束跨厂区确认；同地区企业额度不足时联合确认整体失败', async t => {
    const h = await harness(t);
    await h.ok('/providers', desk, provider('p1', 'north', ['north']));
    await h.ok('/funds', finance, { id: 'fund-n', district: 'north', year: 2026, budget: 100000, enterpriseLimit: 50000 });
    await h.ok('/slots', p1, slotBody('a1', 'p1', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    await h.ok('/slots', p1, slotBody('a2', 'p1', '2026-12-09T10:00:00.000Z', '2026-12-09T11:00:00.000Z'));

    await h.ok('/plans', e1, planBody('plan3', 7000, [
        soloSite('s1', 'north', [windowBody('2026-12-08T09:00:00.000Z', '2026-12-08T12:00:00.000Z')]),
        soloSite('s2', 'north', [windowBody('2026-12-09T09:00:00.000Z', '2026-12-09T12:00:00.000Z')]),
    ]));
    await h.ok('/plans/plan3/sites/s1/parties/equipment/offers', p1, offerBody('o4k', 'a1', 1440, scope4k));
    await h.ok('/plans/plan3/sites/s2/parties/equipment/offers', p1, offerBody('o4k', 'a2', 1440, scope4k));
    await h.ok('/plans/plan3/sites/s1/confirm', e1, { selections: [{ party: 'equipment', offerId: 'o4k' }] });
    await h.denied('/plans/plan3/sites/s2/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'o4k' }],
    }, 409, 'plan_cap_exceeded');
    let view = await getPlan(h, 'plan3');
    assert.equal(view.usage.committed, 4000);
    assert.equal(siteOf(view, 's2').status, 'coordinating');

    // 撤回超额报价，改报 3000 后恰好占满企业确认上限
    await h.ok('/referrals/plan3-s2-equipment/offers/o4k/withdraw', p1, { reason: '调整报价' });
    await h.ok('/plans/plan3/sites/s2/parties/equipment/offers', p1, offerBody('o3k', 'a2', 1440, scope3k));
    await h.ok('/plans/plan3/sites/s2/confirm', e1, { selections: [{ party: 'equipment', offerId: 'o3k' }] });
    view = await getPlan(h, 'plan3');
    assert.deepEqual(view.usage, { cap: 7000, committed: 7000, paid: 0, used: 7000, remaining: 0 });

    // 同一地区资金计划的单企业额度不足以同时承接联合双方时，整单确认不落
    const h2 = await harness(t);
    await h2.ok('/providers', desk, provider('p1', 'north', ['north']));
    await h2.ok('/providers', desk, provider('p2', 'north', ['north']));
    await h2.ok('/funds', finance, { id: 'fund', district: 'north', year: 2026, budget: 50000, enterpriseLimit: 5000 });
    await h2.ok('/slots', p1, slotBody('slot1', 'p1', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    await h2.ok('/slots', p2, slotBody('slot2', 'p2', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    await h2.ok('/plans', e1, planBody('plan4', 100000, [
        jointSite('j', 'north', [windowBody('2026-12-08T09:00:00.000Z', '2026-12-08T12:00:00.000Z')]),
    ]));
    await h2.ok('/plans/plan4/sites/j/parties/equipment/offers', p1, offerBody('je', 'slot1', 1440, scope4k));
    await h2.ok('/plans/plan4/sites/j/parties/process/offers', p2, offerBody('jp', 'slot2', 1440, scope4k));
    await h2.denied('/plans/plan4/sites/j/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'je' }, { party: 'process', offerId: 'jp' }],
    }, 409, 'limit_exceeded');
    const view4 = await h2.get('/plans/plan4', e1);
    assert.equal(view4.usage.committed, 0);
    assert.equal((await h2.get('/funds/fund', finance)).reserved, 0);
});

test('机构临时缺席只重约缺席承担方：幸存方与已完成厂区的证据款项保留，联合意见退回不回滚材料', async t => {
    const h = await harness(t);
    await registerNorthSouth(h);
    // 已办完的独立厂区（12-08）
    await h.ok('/slots', p3, slotBody('solo-slot', 'p3', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    // 联合厂区（12-10），设备时段 10-12，流程原时段 11-13 相交 11-12
    await h.ok('/slots', p1, slotBody('je-slot', 'p1', '2026-12-10T10:00:00.000Z', '2026-12-10T12:00:00.000Z'));
    await h.ok('/slots', p2, slotBody('jp-slot', 'p2', '2026-12-10T11:00:00.000Z', '2026-12-10T13:00:00.000Z'));

    await h.ok('/plans', e1, planBody('plan4', 40000, [
        soloSite('solo', 'south', [windowBody('2026-12-08T09:00:00.000Z', '2026-12-08T18:00:00.000Z')]),
        jointSite('joint', 'north', [windowBody('2026-12-10T09:00:00.000Z', '2026-12-10T14:00:00.000Z')]),
    ]));
    await h.ok('/plans/plan4/sites/solo/parties/equipment/offers', p3, offerBody('ss-o1', 'solo-slot'));
    await h.ok('/plans/plan4/sites/joint/parties/equipment/offers', p1, offerBody('je-o1', 'je-slot'));
    await h.ok('/plans/plan4/sites/joint/parties/process/offers', p2, offerBody('jp-o1', 'jp-slot'));
    await h.ok('/plans/plan4/sites/solo/confirm', e1, { selections: [{ party: 'equipment', offerId: 'ss-o1' }] });
    await h.ok('/plans/plan4/sites/joint/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'je-o1' }, { party: 'process', offerId: 'jp-o1' }],
    });

    // 先把独立厂区办完并付款（时间推进到 12-08）
    h.setTime('2026-12-08T10:30:00.000Z');
    const soloPrefix = '/plans/plan4/sites/solo/parties/equipment';
    await h.ok(`${soloPrefix}/attend`, p3, {});
    await acceptAllStages(h, soloPrefix, p3, 'solo');
    await h.ok(`${soloPrefix}/invoices`, p3, { id: 'inv-solo', amount: 6000, evidence: ['solo-intake', 'solo-assessment', 'solo-handoff'] });
    await h.ok(`${soloPrefix}/invoices/inv-solo/review`, finance, {
        decision: 'approved', note: '独立厂区材料齐全', receipt: 'receipt-solo',
    });
    const soloPayment = await h.get('/payments/receipt-solo', finance);
    assert.equal(soloPayment.paid, 6000);

    // 12-08 中午流程机构临时无法赴约（联合厂区服务在 12-10）
    h.setTime('2026-12-08T12:00:00.000Z');
    const absence = await h.ok('/plans/plan4/sites/joint/parties/process/absence', p2, {
        reason: '流程机构关键人员临时检修无法赴约',
    });
    assert.equal(absence.result.legId, 'plan4-joint-process');

    const viewAfterAbsence = await getPlan(h, 'plan4');
    const jointAfter = siteOf(viewAfterAbsence, 'joint');
    assert.equal(jointAfter.status, 'rebooking');
    assert.deepEqual(jointAfter.missingParties, ['process']);
    assert.equal(jointAfter.meetingWindow, undefined);
    const equipmentParty = partyOf(jointAfter, 'equipment');
    assert.equal(equipmentParty.state, 'booked');
    assert.equal(equipmentParty.appointment.state, 'confirmed');
    assert.equal(equipmentParty.slot.start, '2026-12-10T10:00:00.000Z');
    const processParty = partyOf(jointAfter, 'process');
    assert.equal(processParty.state, 'missing');
    assert.equal(processParty.activeLegId, undefined);
    assert.equal(processParty.legs[0].status, 'cancelled');
    // 额度：幸存设备方 6000 仍占用；流程旧单释放；独立厂区已付 6000
    assert.deepEqual(viewAfterAbsence.usage, { cap: 40000, committed: 6000, paid: 6000, used: 12000, remaining: 28000 });
    const northFund = await h.get('/funds/fund-n', finance);
    assert.equal(northFund.reserved, 6000);
    assert.equal(northFund.paid, 0);
    const southFund = await h.get('/funds/fund-s', finance);
    assert.equal(southFund.paid, 6000);
    assert.equal((await h.get('/payments/receipt-solo', finance)).paid, 6000);
    const southReconcile = await h.get('/funds/fund-s/reconcile', finance);
    assert.equal(southReconcile.balanced, true);

    // 流程方改约新时段：09:00-10:30，与幸存设备时段 10:00-12:00 相交 10:00-10:30，且不与原流程时段重叠
    await h.ok('/slots', p2, slotBody('jp2-slot', 'p2', '2026-12-10T09:00:00.000Z', '2026-12-10T10:30:00.000Z'));
    await h.ok('/plans/plan4/sites/joint/parties/process/offers', p2, offerBody('jp2-o1', 'jp2-slot'));
    const rebookConfirm = await h.ok('/plans/plan4/sites/joint/confirm', e1, {
        selections: [{ party: 'process', offerId: 'jp2-o1' }],
    });
    assert.equal(rebookConfirm.result.confirmed[0].legId, 'plan4-joint-process-r2');
    assert.deepEqual(rebookConfirm.result.meetingWindow, {
        from: '2026-12-10T10:00:00.000Z', to: '2026-12-10T10:30:00.000Z',
    });
    assert.equal(rebookConfirm.result.usage.committed, 12000);

    // 联合厂区履约（时间推进到 12-10 相交窗口内）
    h.setTime('2026-12-10T10:15:00.000Z');
    const jointPrefix = '/plans/plan4/sites/joint/parties';
    await h.ok(`${jointPrefix}/equipment/attend`, p1, {});
    await h.ok(`${jointPrefix}/process/attend`, p2, {});
    await acceptAllStages(h, `${jointPrefix}/equipment`, p1, 'eq');
    await acceptAllStages(h, `${jointPrefix}/process`, p2, 'pr');

    // 联合意见先被退回：材料与款项不受影响
    await h.ok('/plans/plan4/sites/joint/opinion', desk, { evidence: 'joint-op-1', note: '首次联合意见' });
    await h.ok('/plans/plan4/sites/joint/opinion/review', e1, {
        evidence: 'joint-op-1', decision: 'returned', note: '缺少交叉工序附图，请补齐',
    });
    let view = await getPlan(h, 'plan4');
    let joint = siteOf(view, 'joint');
    assert.equal(joint.opinion.status, 'returned');
    assert.equal(joint.opinion.attempts[0].decision, 'returned');
    assert.equal(partyOf(joint, 'equipment').delivery.invoiceable.maximum, 6000);
    assert.equal(partyOf(joint, 'process').delivery.invoiceable.maximum, 6000);
    assert.equal((await h.get('/payments/receipt-solo', finance)).paid, 6000);

    // 补齐新凭证后接受联合意见，退回历史保留
    await h.ok('/plans/plan4/sites/joint/opinion', desk, { evidence: 'joint-op-2', note: '补齐交叉附图后的联合意见' });
    await h.ok('/plans/plan4/sites/joint/opinion/review', e1, {
        evidence: 'joint-op-2', decision: 'accepted', note: '联合意见成立',
    });
    view = await getPlan(h, 'plan4');
    joint = siteOf(view, 'joint');
    assert.equal(joint.status, 'opinion_accepted');
    assert.equal(joint.opinion.status, 'accepted');
    assert.equal(joint.opinion.attempts.length, 2);
    assert.equal(joint.opinion.attempts[0].decision, 'returned');
    assert.equal(joint.opinion.attempts[1].evidence, 'joint-op-2');

    // 各承担方按实际接受材料请款，总额仍在企业确认上限内
    await h.ok(`${jointPrefix}/equipment/invoices`, p1, { id: 'inv-eq', amount: 6000, evidence: ['eq-intake', 'eq-assessment', 'eq-handoff'] });
    await h.ok(`${jointPrefix}/process/invoices`, p2, { id: 'inv-pr', amount: 6000, evidence: ['pr-intake', 'pr-assessment', 'pr-handoff'] });
    await h.ok(`${jointPrefix}/equipment/invoices/inv-eq/review`, finance, { decision: 'approved', note: '核对', receipt: 'receipt-eq' });
    await h.ok(`${jointPrefix}/process/invoices/inv-pr/review`, finance, { decision: 'approved', note: '核对', receipt: 'receipt-pr' });

    assert.equal((await h.get('/payments/receipt-eq', finance)).executingProvider, 'p1');
    assert.equal((await h.get('/payments/receipt-pr', finance)).executingProvider, 'p2');
    view = await getPlan(h, 'plan4');
    assert.deepEqual(view.usage, { cap: 40000, committed: 0, paid: 18000, used: 18000, remaining: 22000 });
    assert.equal((await h.get('/funds/fund-n/reconcile', finance)).balanced, true);
    assert.equal((await h.get('/funds/fund-s/reconcile', finance)).balanced, true);

    // 材料回查覆盖厂区-承担方-事项，含缺席旧单历史
    const materials = await h.get('/plans/plan4/materials', e1);
    const jointMaterials = materials.sites.find((s: any) => s.siteId === 'joint');
    const processMaterials = jointMaterials.parties.find((p: any) => p.party === 'process');
    assert.deepEqual(processMaterials.legs.map((l: any) => l.legId), ['plan4-joint-process', 'plan4-joint-process-r2']);
    assert.equal(processMaterials.legs[0].status, 'cancelled');
    assert.equal(processMaterials.legs[1].stages.length, 3);
    const soloMaterials = materials.sites.find((s: any) => s.siteId === 'solo');
    assert.equal(soloMaterials.parties[0].legs[0].invoices[0].receipt, 'receipt-solo');

    const audit = await h.get('/operations/audit?target=plan4&limit=100', finance);
    const operations = audit.entries.map((entry: any) => entry.operation);
    assert.ok(operations.includes('report_party_absence'));
    assert.ok(operations.includes('confirm_site'));
    assert.ok(operations.includes('review_joint_opinion'));
    assert.ok(operations.includes('plan_review_invoice'));
});

test('计划查询权限、路径与载荷校验、窗口外报价和不相交时段被拒绝', async t => {
    const h = await harness(t);
    await registerNorthSouth(h, false);
    await h.ok('/slots', p1, slotBody('ok-slot', 'p1', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    await h.ok('/slots', p1, slotBody('je5-slot', 'p1', '2026-12-08T11:00:00.000Z', '2026-12-08T12:00:00.000Z'));
    await h.ok('/slots', p1, slotBody('far-slot', 'p1', '2026-12-09T10:00:00.000Z', '2026-12-09T11:00:00.000Z'));
    await h.ok('/slots', p2, slotBody('disjoint-p', 'p2', '2026-12-08T12:00:00.000Z', '2026-12-08T13:00:00.000Z'));

    const plan = planBody('plan5', 20000, [
        soloSite('s', 'north', [windowBody('2026-12-08T09:00:00.000Z', '2026-12-08T12:00:00.000Z')]),
        jointSite('j', 'north', [windowBody('2026-12-08T09:00:00.000Z', '2026-12-08T14:00:00.000Z')]),
    ]);
    await h.ok('/plans', e1, plan);

    // 列表可见性
    const e1List = await h.get('/plans', e1);
    assert.deepEqual(e1List.map((item: any) => item.id), ['plan5']);
    const p4: Actor = { role: 'provider', id: 'p4' };
    const outsiderList = await h.get('/plans', p4);
    assert.deepEqual(outsiderList, []);
    const forbiddenView = await rawGet(h, '/plans/plan5', p4);
    assert.equal(forbiddenView.status, 403);
    assert.equal(forbiddenView.data.error, 'role_forbidden');
    const missing = await rawGet(h, '/plans/nope', e1);
    assert.equal(missing.status, 404);
    assert.equal(missing.data.error, 'plan_missing');

    // 角色与参数校验
    await h.denied('/plans', p1, plan, 403, 'role_forbidden');
    await h.denied('/plans/plan5/sites/missing/confirm', e1, { selections: [] }, 404, 'site_missing');
    await h.denied('/plans/plan5/sites/s/parties/bogus/offers', p1, offerBody('x', 'ok-slot'), 422, 'invalid_option');
    await h.denied('/plans', e1, { id: 'bad-plan', enterpriseId: e1.id, totalCap: 100, summary: 'x', sites: [] }, 422, 'invalid_list');

    // 报价时段不在厂区任一可用窗口内
    await h.denied('/plans/plan5/sites/s/parties/equipment/offers', p1, offerBody('far-o', 'far-slot'), 409, 'candidate_ineligible');
    // 窗口内合法报价后，机构出现在计划列表与详情中
    await h.ok('/plans/plan5/sites/s/parties/equipment/offers', p1, offerBody('ok-o', 'ok-slot'));
    const p1List = await h.get('/plans', p1);
    assert.deepEqual(p1List.map((item: any) => item.id), ['plan5']);
    const providerView = await h.get('/plans/plan5', p1);
    assert.equal(siteOf(providerView, 's').parties[0].offers[0].id, 'ok-o');

    // 联合双方时段不相交：报价可受理但确认被拒，且不产生承诺
    await h.ok('/plans/plan5/sites/j/parties/equipment/offers', p1, offerBody('dis-e', 'je5-slot'));
    await h.ok('/plans/plan5/sites/j/parties/process/offers', p2, offerBody('dis-p-o', 'disjoint-p'));
    await h.denied('/plans/plan5/sites/j/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'dis-e' }, { party: 'process', offerId: 'dis-p-o' }],
    }, 409, 'meeting_not_intersecting');
    const view = await getPlan(h, 'plan5');
    assert.equal(view.usage.committed, 0);
    assert.equal(siteOf(view, 'j').status, 'coordinating');
});

test('多厂区计划快照随日志持久化，同编号重试返回原结果', async t => {
    const h = await harness(t);
    const body = planBody('plan-persist', 12000, [
        jointSite('east', 'north', [windowBody('2026-12-08T09:00:00.000Z', '2026-12-08T18:00:00.000Z')]),
        soloSite('west', 'south', [windowBody('2026-12-09T09:00:00.000Z', '2026-12-09T18:00:00.000Z')]),
    ]);
    const first = await h.ok('/plans', e1, body, 'create-plan-once');
    await h.close();
    const restored = await harness(t, { directory: h.directory, now: BASE });
    const view = await restored.get('/plans/plan-persist', e1);
    assert.equal(view.id, 'plan-persist');
    assert.equal(view.sites.length, 2);
    assert.deepEqual(view.sites.map((site: any) => site.id), ['east', 'west']);
    const replay = await restored.ok('/plans', e1, body, 'create-plan-once');
    assert.equal(replay.revision, first.revision);
    assert.equal(replay.replayed, true);
});

test('取消计划逐单收尾并保留已验收材料；机构材料回查只含自己承担的轨道', async t => {
    const h = await harness(t);
    await registerNorthSouth(h, false);
    await h.ok('/slots', p1, slotBody('je-slot', 'p1', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    await h.ok('/slots', p2, slotBody('jp-slot', 'p2', '2026-12-08T10:00:00.000Z', '2026-12-08T11:00:00.000Z'));
    await h.ok('/plans', e1, planBody('plan-cancel', 20000, [
        jointSite('j', 'north', [windowBody('2026-12-08T09:00:00.000Z', '2026-12-08T12:00:00.000Z')]),
    ]));
    await h.ok('/plans/plan-cancel/sites/j/parties/equipment/offers', p1, offerBody('je-o', 'je-slot'));
    await h.ok('/plans/plan-cancel/sites/j/parties/process/offers', p2, offerBody('jp-o', 'jp-slot'));
    await h.ok('/plans/plan-cancel/sites/j/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'je-o' }, { party: 'process', offerId: 'jp-o' }],
    });

    // 设备方完成并验收启动事项，随后整份计划取消
    h.setTime('2026-12-08T10:00:00.000Z');
    const eqPrefix = '/plans/plan-cancel/sites/j/parties/equipment';
    const prPrefix = '/plans/plan-cancel/sites/j/parties/process';
    await h.ok(`${eqPrefix}/attend`, p1, {});
    await h.ok(`${prPrefix}/attend`, p2, {});
    await h.ok(`${eqPrefix}/stages/intake/report`, p1, { evidence: 'eq-intake', note: '启动凭证' });
    await h.ok(`${eqPrefix}/stages/intake/review`, e1, { evidence: 'eq-intake', decision: 'accepted', note: '验收' });

    const cancelled = await h.ok('/plans/plan-cancel/cancel', e1, { reason: '企业终止多厂区安排' });
    assert.deepEqual(cancelled.result.terminated.sort(), ['plan-cancel-j-equipment', 'plan-cancel-j-process']);
    const planView = await getPlan(h, 'plan-cancel');
    assert.equal(planView.status, 'cancelled');

    const eqLeg = await h.get('/referrals/plan-cancel-j-equipment', e1);
    assert.equal(eqLeg.status, 'ended');
    assert.equal(eqLeg.delivery.status, 'closed');
    assert.equal(eqLeg.delivery.invoiceable.maximum, 1000);
    assert.equal(eqLeg.funding.outcome, 'reserved');
    assert.equal(eqLeg.funding.committed, 6000); // 已验收部分对应的承诺保留，仍可请款
    const prLeg = await h.get('/referrals/plan-cancel-j-process', e1);
    assert.equal(prLeg.status, 'ended');
    assert.equal(prLeg.funding.outcome, 'released');
    assert.equal(prLeg.funding.committed, 0);

    // 取消后不能再确认或重复取消
    await h.denied('/plans/plan-cancel/sites/j/confirm', e1, {
        selections: [{ party: 'equipment', offerId: 'je-o' }, { party: 'process', offerId: 'jp-o' }],
    }, 409, 'plan_cancelled');
    await h.denied('/plans/plan-cancel/cancel', e1, { reason: '再次取消' }, 409, 'plan_cancelled');

    // 机构视角的材料回查只包含自己承担的轨道
    const materialsP1 = await h.get('/plans/plan-cancel/materials', p1);
    const jointMaterials = materialsP1.sites.find((site: any) => site.siteId === 'j');
    const eqMaterials = jointMaterials.parties.find((p: any) => p.party === 'equipment');
    const prMaterials = jointMaterials.parties.find((p: any) => p.party === 'process');
    assert.equal(eqMaterials.legs.length, 1);
    assert.equal(eqMaterials.legs[0].providerId, 'p1');
    assert.equal(eqMaterials.legs[0].stages[0].attempts[0].decision, 'accepted');
    assert.deepEqual(prMaterials.legs, []);
    const materialsP2 = await h.get('/plans/plan-cancel/materials', p2);
    const p2Joint = materialsP2.sites.find((site: any) => site.siteId === 'j');
    assert.equal(p2Joint.parties.find((p: any) => p.party === 'process').legs.length, 1);
    await rawGet(h, '/plans/plan-cancel/materials', { role: 'provider', id: 'p4' }).then(response => {
        assert.equal(response.status, 403);
    });
});
